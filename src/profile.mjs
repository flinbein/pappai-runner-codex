import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { mcpMethod } from './http-mcp.mjs';
import { spawnMcp } from './mcp-broker.mjs';
import { nodeIdPattern } from './storage-keys.mjs';
import { profileMethodDocs } from './profile-contract.mjs';
const methods = Object.keys(profileMethodDocs);
const mcpNetworkMethods = new Set(['mcp.test','mcp.authorize','mcp.authorize.complete']);
const maxBytes = 1024 * 1024;
const profileOperations = new Map();

// The controller gives one runner host ownership of its profile storage. Configure,
// remove, and native token rotation share the same queue, including errors.
export function withProfileLock(config, id, work) {
  const key = JSON.stringify([config.profilesDir ?? process.env.PAPPAI_PROFILES_DIR, id, config.runnerName ?? 'codex']);
  const previous = profileOperations.get(key) ?? Promise.resolve();
  const operation = previous.then(work);
  const settled = operation.catch(() => {});
  profileOperations.set(key, settled);
  settled.then(() => { if (profileOperations.get(key) === settled) profileOperations.delete(key); });
  return operation;
}

export async function profilesRoot(config, create) {
  const root = config.profilesDir ?? process.env.PAPPAI_PROFILES_DIR ?? '/run/pappai/private/profiles';
  if (typeof root !== 'string' || !isAbsolute(root) || root !== resolve(root)) throw Error('Invalid profiles directory');
  if (process.platform === 'linux' && !root.startsWith('/run/pappai/private/')) throw Error('Profiles must use the private mount');
  if (create) await mkdir(root,{recursive:true,mode:0o700});
  if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) throw Error('Invalid profiles directory');
  return root;
}

async function directory(config, id, create) {
  if (typeof id !== 'string' || !nodeIdPattern.test(id)) throw Error('Invalid profile ID');
  let dir = await profilesRoot(config,create);
  const name = config.runnerName ?? 'codex';
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name)) throw Error('Invalid runner name');
  for (const part of [id,name]) {
    dir = join(dir,part);
    if (create) {
      try { await mkdir(dir,{mode:0o700}); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) throw Error('Invalid profile directory');
  }
  return dir;
}
export { directory as profileDirectory };

export async function profileAuthPath(config, id) {
  const path = join(await directory(config,id,false), 'auth.json');
  const s = await lstat(path);
  if (!s.isFile() || s.size > maxBytes || await realpath(path) !== path) throw Error('Invalid profile credentials');
  return path;
}

function validateCredentials(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > maxBytes) throw Error('Invalid Codex credentials');
  let auth;
  try { auth=JSON.parse(bytes.toString('utf8')); } catch { throw Error('Invalid Codex credentials'); }
  const nonempty = value => typeof value==='string' && value.length>0;
  if (!auth || !(nonempty(auth.OPENAI_API_KEY) || (nonempty(auth.tokens?.access_token) &&
      nonempty(auth.tokens?.refresh_token)))) throw Error('Invalid Codex credentials');
}

export function profileMethod(config, id, method, data, reader, context) {
  return withProfileLock(config, id, () => runProfileMethod(config,id,method,data,reader,context));
}

async function runProfileMethod(config, id, method, data, reader, context) {
  context?.signal?.throwIfAborted();
  if (method.startsWith('mcp.')) return mcpMethod(config,id,method,data,context);
  if (method==='status') {
    try { await profileAuthPath(config,id); return {configured:true}; }
    catch (e) { if (e.code==='ENOENT') return {configured:false}; throw e; }
  }
  if (method==='remove') {
    try {
      const dir=await directory(config,id,false);
      const retired=join(dir,'..','.removed-'+randomUUID());
      await rename(dir,retired);
      await rm(retired,{recursive:true,force:true});
    }
    catch (e) { if (e.code!=='ENOENT') throw e; }
    return {configured:false};
  }
  if (method!=='setup') throw Error('Unknown profile method');
  if (typeof data?.authFile!=='string' || !data.authFile.startsWith('/') || Object.keys(data).length!==1)
    throw Error('Expected an absolute authFile in the caller file view');
  const bytes=await reader(data.authFile);
  validateCredentials(bytes);
  const dir=await directory(config,id,true);
  const temp=join(dir,randomUUID()+'.tmp');
  const file=await open(temp,constants.O_EXCL|constants.O_CREAT|constants.O_WRONLY,0o600);
  try {
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await rename(temp,join(dir,'auth.json'));
  } finally { await rm(temp,{force:true}); }
  return {configured:true};
}

export function attachProfileMethods(config,profiles) {
  const requests=new Map(), checks=new Map();
  const send=(type,payload)=>{ if (process.connected) process.send({type,payload},()=>{}); };
  async function publish(id) {
    const list=await profileMethod(config,id,'mcp.list',{});
    send('profileMcpCatalog',{node:id,names:Object.keys(list).filter(name=>name!=='pappai')});
  }
  function read(id,path) {
    const requestId=randomUUID();
    return new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>{requests.delete(requestId);reject(Error('Profile read timed out'));},25_000);
      timeout.unref();
      requests.set(requestId,{id,resolve,reject,timeout});
      send('profileRead',{id,requestId,path});
    });
  }
  process.on('message',msg=>{
    if (msg?.type==='profileFile') {
      const req=requests.get(msg.requestId);
      if (!req || req.id!==msg.id) return;
      clearTimeout(req.timeout);
      requests.delete(msg.requestId);
      if (msg.error) req.reject(Error('Access denied or file unavailable'));
      else req.resolve(Buffer.from(msg.content,'base64'));
    }
    if (msg?.type==='profileCancel') { checks.get(msg.id)?.abort(); return; }
    if (msg?.type!=='profileCall' || !methods.includes(msg.method)) return;
    const check=mcpNetworkMethods.has(msg.method) ? new AbortController() : undefined;
    if (check) checks.set(msg.id,check);
    const operation=profileMethod(config,msg.profileId,msg.method,msg.data,path=>read(msg.id,path),
      {caller:msg.caller,signal:check?.signal,policy:msg.policy,launch:spawnMcp});
    operation.then(async result=>{
      if (['mcp.set','mcp.delete','remove'].includes(msg.method)) await publish(msg.profileId);
      send('profileReply',{id:msg.id,result});
    }).catch(err=>{
      const message = err.code ? 'Profile storage unavailable' : err.message;
      send('profileReply',{id:msg.id,error:message});
    }).finally(()=>checks.delete(msg.id));
  });
  send('profileMethods',{methods});
  const inventory = profiles ? Promise.resolve(profiles) : profilesRoot(config,false)
    .then(root=>readdir(root,{withFileTypes:true}))
    .then(entries=>entries.filter(entry=>entry.isDirectory() && nodeIdPattern.test(entry.name)).map(entry=>entry.name));
  void inventory.then(ids=>Promise.allSettled(ids.map(publish))).catch(()=>{});
}
