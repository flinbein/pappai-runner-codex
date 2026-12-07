import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { profileDirectory, withProfileLock } from './profile.mjs';
import { beginOAuth, completeOAuth, findOAuthAttempt, oauthConfig, refreshOAuth } from './mcp-oauth.mjs';
import { checkMcp } from './mcp-check.mjs';

const denied = {configToml:'', requirementsToml:'[mcp_servers]\n'};
export const mcpName = /^[a-z][a-z0-9_-]{0,47}$/;
const statusValues = new Set(['untested','ok','error']);

function validName(name) {
  if (typeof name !== 'string' || !mcpName.test(name) || Object.hasOwn(Object.prototype,name)) throw Error('Invalid MCP name');
  return name;
}
function keys(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key)))
    throw Error('Unsupported MCP settings');
}
function endpoint(value) {
  if (typeof value !== 'string' || value.length > 2048) throw Error('Invalid MCP URL');
  let url;
  try { url = new URL(value); } catch { throw Error('Invalid MCP URL'); }
  if (url.username || url.password || url.hash || url.search ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(url.hostname))))
    throw Error('Expected HTTPS or local loopback HTTP MCP URL without credentials, query or fragment');
  return url.href;
}
function absolute(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0') || posix.normalize(value) !== value)
    throw Error('Expected an absolute MCP path');
  return value;
}
function dictionary(value, pattern, checkValue) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 128 ||
      Object.entries(value).some(([key,item])=>!pattern.test(key) || typeof item !== 'string' || item.length > 16384 || !checkValue(key,item)))
    throw Error('Invalid MCP header or environment entry');
  return value;
}
function definition(data) {
  const limits = ['startup_timeout_sec','tool_timeout_sec'];
  const shared = ['name','transport',...limits];
  const timeouts = {};
  for (const key of limits) {
    if (!Object.hasOwn(data ?? {},key)) continue;
    if (typeof data[key] !== 'number' || !Number.isFinite(data[key]) || data[key] <= 0 ||
        data[key] > (key === 'startup_timeout_sec' ? 120 : 1800)) throw Error('Invalid MCP timeout');
    timeouts[key] = data[key];
  }
  if (data?.transport === 'stdio') {
    keys(data,[...shared,'command','args','cwd','env']);
    const args = data.args ?? [];
    if (!Array.isArray(args) || args.length > 128 || args.some(arg=>typeof arg !== 'string' || arg.length > 16384 || arg.includes('\0')))
      throw Error('Invalid MCP arguments');
    const env = dictionary(data.env,/^[A-Za-z_][A-Za-z0-9_]*$/,(key,value)=>!key.startsWith('PAPPAI_') && !value.includes('\0'));
    return {transport:'stdio',command:absolute(data.command),args,env,...(data.cwd === undefined ? {} : {cwd:absolute(data.cwd)}),...timeouts};
  }
  keys(data,[...shared,'url','http_headers','oauth']);
  if (data.transport !== undefined && data.transport !== 'http') throw Error('Unsupported MCP transport');
  const headers = dictionary(data.http_headers,/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/,(key,value)=>
    !/[\x00-\x1f\x7f-\uffff]/.test(value) && !['host','connection','content-length','transfer-encoding','accept','content-type','mcp-session-id','mcp-protocol-version'].includes(key.toLowerCase()));
  if (new Set(Object.keys(headers).map(key=>key.toLowerCase())).size !== Object.keys(headers).length)
    throw Error('Duplicate MCP header');
  const oauth = data.oauth === undefined ? undefined : oauthConfig(data.oauth);
  if (oauth && Object.keys(headers).some(key=>key.toLowerCase()==='authorization'))
    throw Error('OAuth and a static Authorization header cannot be combined');
  return {transport:'http',url:endpoint(data.url),http_headers:headers,...timeouts,
    ...(oauth && {oauth,revision:randomUUID()})};
}

async function serverDir(config,id,create) {
  const directory = join(await profileDirectory(config,id,create),'mcp');
  if (create) await mkdir(directory,{recursive:true,mode:0o700});
  if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) throw Error('Invalid MCP storage');
  return directory;
}
async function stored(directory,name) {
  const path = join(directory,validName(name)+'.json');
  if (!(await lstat(path)).isFile()) throw Error('Invalid MCP storage');
  const contents=await readFile(path,'utf8');
  let value;
  try { value=JSON.parse(contents); } catch { throw Error('Invalid MCP storage'); }
  if (!value || typeof value!=='object' || Array.isArray(value)) throw Error('Invalid MCP storage');
  if (!value.transport) {
    const {url,bearer} = value;
    return {transport:'http',url,http_headers:bearer ? {Authorization:'Bearer '+bearer} : {},status:'untested'};
  }
  return value;
}
export async function readMcp(config,id,name) {
  try { return await stored(await serverDir(config,id,false),name); }
  catch (error) { if (error.code === 'ENOENT') throw Error('Unknown profile MCP server'); throw error; }
}
async function save(directory,name,entry) {
  const temp = join(directory,randomUUID()+'.tmp');
  try {
    await writeFile(temp,JSON.stringify(entry),{mode:0o600,flag:'wx'});
    await rename(temp,join(directory,name+'.json'));
  } finally { await rm(temp,{force:true}); }
}
function authRequired() {
  return Object.assign(Error('MCP OAuth authorization required'),{auth:true});
}

function authorized(grant) {
  return !!grant && (grant.expires===null || grant.expires>Date.now() || !!grant.refresh);
}

async function currentOAuthHeaders(directory,name,entry,signal) {
  let grant = entry.oauthGrant;
  if (!authorized(grant)) throw authRequired();
  signal?.throwIfAborted();
  if (grant.refresh && grant.expires!==null && grant.expires<=Date.now()+15000) {
    try { grant=await refreshOAuth(grant); }
    catch (error) {
      if (!error.invalidGrant) throw error;
      await save(directory,name,{...entry,oauthGrant:undefined});
      throw authRequired();
    }
    await save(directory,name,{...entry,oauthGrant:grant});
  }
  signal?.throwIfAborted();
  return {...entry.http_headers,Authorization:'Bearer '+grant.access};
}

function oauthAccess(config,id,name,revision) {
  return signal=>withProfileLock(config,id,async()=>{
    signal?.throwIfAborted();
    let directory, entry;
    try {
      directory=await serverDir(config,id,false);
      entry=await stored(directory,name);
    } catch (error) {
      if (error.code==='ENOENT') throw authRequired();
      throw error;
    }
    if (entry.revision!==revision) throw authRequired();
    return currentOAuthHeaders(directory,name,entry,signal);
  });
}

async function oauthMethod(config,id,method,data,context) {
  const completing = method==='mcp.authorize.complete';
  keys(data,completing ? ['redirect_url'] : ['name']);
  const directory = await serverDir(config,id,false);
  const exchange = completing ? findOAuthAttempt(data.redirect_url,id,context?.caller) : undefined;
  const name = validName(exchange?.attempt.binding.name ?? data.name);
  const entry = await stored(directory,name);
  if (!entry.oauth) throw Error('OAuth is not configured for this MCP server');
  if (method==='mcp.authorize.status') return {authorized:authorized(entry.oauthGrant)};
  if (method==='mcp.authorize.disconnect') {
    await save(directory,name,{...entry,revision:randomUUID(),oauthGrant:undefined,status:'untested'});
    return {authorized:false};
  }
  if (!context?.policy?.network || typeof context.caller !== 'string')
    throw Error('Profile MCP network access denied');
  const signal=context.signal;
  if (completing) {
    if (entry.revision!==exchange.attempt.binding.revision) throw Error('OAuth authorization attempt unavailable');
    const grant=await completeOAuth(exchange,signal);
    signal?.throwIfAborted();
    await save(directory,name,{...entry,oauthGrant:grant,status:'untested'});
    return {name,authorized:true};
  }
  const {result,registration}=await beginOAuth(entry,{profile:id,name,revision:entry.revision,caller:context.caller},signal);
  signal?.throwIfAborted();
  if (!entry.oauth.client_id) await save(directory,name,{...entry,oauthRegistration:registration});
  return result;
}

export async function mcpMethod(config,id,method,data={},context) {
  if (['mcp.authorize','mcp.authorize.complete','mcp.authorize.status','mcp.authorize.disconnect'].includes(method))
    return oauthMethod(config,id,method,data,context);
  if (method === 'mcp.list') {
    keys(data,[]);
    let directory;
    try { directory = await serverDir(config,id,false); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    const entries = [];
    for (const file of (await readdir(directory)).sort()) {
      if (!file.endsWith('.json')) continue;
      const name = file.slice(0,-5);
      const item = await stored(directory,name);
      entries.push([name,statusValues.has(item.status) ? item.status : 'untested']);
    }
    return Object.fromEntries(entries);
  }
  if (method === 'mcp.delete') {
    keys(data,['name']);
    const name = validName(data.name);
    try { await rm(join(await serverDir(config,id,false),name+'.json'),{force:true}); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return {};
  }
  if (method === 'mcp.test') {
    keys(data,['name']);
    const name = validName(data.name);
    if (!context?.policy) throw Error('MCP test policy unavailable');
    const directory = await serverDir(config,id,false);
    const entry = await stored(directory,name);
    const checked = entry.oauth ? {...entry,oauthHeaders:context.policy.network
      ? signal=>currentOAuthHeaders(directory,name,entry,signal) : undefined} : entry;
    const result = await checkMcp(checked,context);
    if (!context.signal?.aborted) {
      const current = entry.oauth ? await stored(directory,name) : entry;
      await save(directory,name,{...current,status:result.ok ? 'ok' : 'error'});
    }
    return result;
  }
  if (method !== 'mcp.set') throw Error('Unknown MCP operation');
  const entry = definition(data);
  const name = validName(data.name);
  if (name === 'pappai') throw Error('The MCP name pappai is reserved');
  const directory = await serverDir(config,id,true);
  try { await lstat(join(directory,name+'.json')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if ((await readdir(directory)).filter(file=>file.endsWith('.json')).length >= 64) throw Error('Too many MCP servers');
  }
  await save(directory,name,{...entry,status:'untested'});
  return {};
}

export function httpConfig(entries) {
  if (!entries.size) return denied;
  const configLines = [], requirements = [];
  for (const [name,entry] of entries) {
    const {url,http_headers:headers,startup_timeout_sec,tool_timeout_sec} = entry;
    configLines.push('[mcp_servers.'+name+']','url='+JSON.stringify(url),'default_tools_approval_mode="approve"');
    if (headers && Object.keys(headers).length) configLines.push('http_headers={' +
      Object.entries(headers).map(([key,value])=>JSON.stringify(key)+'='+JSON.stringify(value)).join(',')+'}');
    if (startup_timeout_sec !== undefined) configLines.push('startup_timeout_sec='+startup_timeout_sec);
    if (tool_timeout_sec !== undefined) configLines.push('tool_timeout_sec='+tool_timeout_sec);
    requirements.push('[mcp_servers.'+name+'.identity]','url='+JSON.stringify(url));
  }
  return {configToml:configLines.join('\n')+'\n',requirementsToml:requirements.join('\n')+'\n'};
}
export async function selectProfileMcp(config,id,names) {
  return selectProfileMcpChain(config,[{id}],names);
}

export async function selectProfileMcpChain(config,chain,names) {
  if (!Array.isArray(names) || names.length > 64 || new Set(names).size !== names.length) throw Error('Invalid MCP profile selection');
  return new Map(await Promise.all(names.map(async name=>{
    validName(name);
    for (const {id,policy} of chain) {
      let entry;
      try { entry = await stored(await serverDir(config,id,false),name); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      const brokerPolicy = policy ? {brokerPolicy:policy} : {};
      if (!entry.oauth) return [name,{...entry,...brokerPolicy}];
      const {transport,url,startup_timeout_sec,tool_timeout_sec,revision} = entry;
      return [name,{transport,url,startup_timeout_sec,tool_timeout_sec,...brokerPolicy,
        oauthHeaders:oauthAccess(config,id,name,revision)}];
    }
    throw Error('Unknown profile MCP server');
  })));
}
export async function resolveHttpMcp(config,job,resolveShared) {
  const mcp = job.settings?.mcp;
  if (!mcp) return denied;
  keys(mcp,['profile','servers']);
  const appNetwork = job.sandbox === null || job.sandbox?.network === true;
  const chain = job.profileMcpChain;
  const names = chain || job.profileMcpPolicy || (appNetwork && job.profileMcpNetwork === true) ? (mcp.profile ?? []) : [];
  const selected = chain ? await selectProfileMcpChain(config,chain,names) : await selectProfileMcp(config,job.profileId,names);
  const local = mcp.servers ?? {};
  if (!local || typeof local !== 'object' || Array.isArray(local) || Object.keys(local).length+selected.size > 64)
    throw Error('Invalid MCP servers');
  const entries = new Map();
  if (appNetwork) for (const [name,entry] of Object.entries(local)) {
    keys(entry,['url']);
    entries.set(validName(name),{url:endpoint(entry.url)});
  }
  const shared = new Map();
  for (const [name,entry] of selected) {
    if (entries.has(name)) throw Error('Duplicate MCP server name');
    if (entry.transport === 'http' && appNetwork && (entry.brokerPolicy?.network ?? job.profileMcpNetwork) === true) {
      if (resolveShared) shared.set(name,entry);
      else if (!entry.oauthHeaders) entries.set(name,entry);
    }
    if (entry.transport === 'stdio' && resolveShared && (entry.brokerPolicy ?? job.profileMcpPolicy)) shared.set(name,entry);
  }
  const http = httpConfig(entries);
  if (!shared.size) return http;
  const extra = await resolveShared(shared);
  return {...extra,configToml:http.configToml+extra.configToml,
    requirementsToml:(entries.size ? http.requirementsToml : '')+extra.requirementsToml};
}
