import { lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rotateProfile, trustedDistribution } from './policy.mjs';
import { sessionAuth } from './session-auth.mjs';
import { openModelGateway } from './terminal-gateway.mjs';
import { selectProfileMcp, selectProfileMcpChain } from './http-mcp.mjs';
import { mcpClient, openMcpBroker, stdioConfig } from './mcp-broker.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const root = '/run/pappai/private/terminals';
const bootstrap = fileURLToPath(new URL('./terminal-bootstrap.mjs',import.meta.url));

export class ProfileTerminals {
  #sessions = new Map();
  #closing = false;

  constructor(config,installation) {
    this.config = config;
    this.installation = installation;
  }

  async prepare(data) {
    if (this.#closing || !data || Object.keys(data).some(key=>!['node','user','session','admin','mcp','mcpPolicy','profileAuthId','profileMcpChain'].includes(key)) ||
        ![data.node,data.user,data.session].every(id => typeof id === 'string' && uuid.test(id)) ||
        typeof data.admin !== 'boolean' || this.#sessions.has(data.session)) throw Error('Invalid PROFILE terminal session');
    const stop = new AbortController();
    const entry = {stop};
    this.#sessions.set(data.session,entry);
    const dir = join(root,data.session), socket = join(dir,'model.sock');
    let ownsDirectory = false, closeGateway, closeMcp;
    entry.cleanup = async () => {
      try { await Promise.all([closeGateway?.(),closeMcp?.()]); }
      finally { if (ownsDirectory) await rm(dir,{recursive:true,force:true}); }
    };
    entry.ready = (async () => {
      const binary = await this.installation.executable();
      const config = {...this.config,codexExecutablePath:binary};
      const {codeModeHost} = await trustedDistribution(binary);
      const auth = await sessionAuth(config,data.profileAuthId ?? data.node,rotateProfile);
      await mkdir(root,{recursive:true,mode:0o700});
      const info = await lstat(root);
      if (!info.isDirectory() || await realpath(root) !== root || (info.mode & 0o077) || info.uid !== process.geteuid()) {
        throw Error('Invalid terminal socket directory');
      }
      stop.signal.throwIfAborted();
      await mkdir(dir,{mode:0o700});
      ownsDirectory = true;
      closeGateway = await openModelGateway(socket,auth,config.modelBaseUrl,stop.signal);
      stop.signal.throwIfAborted();
      if (!data.mcpPolicy) return {binary,bootstrap,socket,codeModeHost};
      const {pappai=true,...choices}=data.mcp ?? {};
      const names=Object.keys(choices).filter(name=>choices[name]===true);
      const selected=data.profileMcpChain ? await selectProfileMcpChain(config,data.profileMcpChain,names)
        : await selectProfileMcp(config,data.node,names);
      if ([...selected.values()].some(entry=>entry.transport==='http' && (entry.brokerPolicy ?? data.mcpPolicy).network!==true))
        throw Error('Profile MCP network access denied');
      const servers=[...selected].map(([name,value])=>({name,transport:value.transport,
        startup_timeout_sec:value.startup_timeout_sec,tool_timeout_sec:value.tool_timeout_sec}));
      const mcpSocket=join(dir,'mcp.sock');
      const mcpRequirements=join(dir,'requirements.toml');
      if (selected.size) closeMcp=await openMcpBroker(mcpSocket,selected,data.mcpPolicy,stop.signal);
      if (!data.admin) {
        const stdio=new Map([...selected].filter(([,entry])=>entry.transport==='stdio'));
        const rules=['[mcp_servers]',stdioConfig(stdio,'/run/pappai/cli/3','/run/pappai/mcp.sock').requirementsToml];
        if (pappai) rules.push('[mcp_servers.pappai.identity.command]','executable="/usr/local/bin/pappai"',
          'args=[{match="exact",value="mcp"}]');
        for (const [name,value] of selected) if (value.transport==='http') rules.push(
          '[mcp_servers.'+name+'.identity]',
          'url={match="regex",expression='+JSON.stringify('http://127\\.0\\.0\\.1:[0-9]+/mcp/[a-f0-9]{64}/'+name)+'}');
        await writeFile(mcpRequirements,rules.join('\n')+'\n',{mode:0o600,flag:'wx'});
      }
      stop.signal.throwIfAborted();
      return {binary,bootstrap,socket,codeModeHost,mcp:{pappai,servers,
        ...(selected.size ? {socket:mcpSocket} : {}),client:mcpClient,
        ...(!data.admin ? {requirements:mcpRequirements} : {})}};
    })();
    try { return await entry.ready; }
    catch (error) {
      await this.closeSession(data.session);
      throw Error(error.code ? 'PROFILE terminal resources unavailable' : error.message);
    }
  }

  async closeSession(id) {
    const entry = this.#sessions.get(id);
    if (!entry) return {};
    entry.stop.abort();
    entry.done ??= entry.ready.catch(() => {}).then(entry.cleanup).finally(() => this.#sessions.delete(id));
    await entry.done;
    return {};
  }

  async close() {
    this.#closing = true;
    await Promise.all([...this.#sessions.keys()].map(id => this.closeSession(id)));
  }
}
