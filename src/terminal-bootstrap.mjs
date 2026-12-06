// Mounted as a standalone file inside the USER namespace. The runner's
// credentials and sessionAuth implementation stay outside that namespace.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const routes = new Set(['/v1/responses','/v1/images/generations','/v1/images/edits']);

export async function runTerminal(binary,socket,user) {
  const admin = user !== undefined;
  const managed = process.env.PAPPAI_TERMINAL_MCP ? JSON.parse(process.env.PAPPAI_TERMINAL_MCP) : undefined;
  if (admin ? !socket.startsWith('/run/pappai/private/terminals/') || process.cwd() !== '/workspace' :
      socket !== '/run/pappai/model.sock' || binary !== '/run/pappai/cli/0') throw Error('Invalid terminal launch');
  const root = admin ? dirname(socket) : '/run/pappai/codex-home';
  const home = await mkdtemp(join(root,'codex-'));
  const key = randomBytes(32).toString('hex');
  // A network-enabled sandbox can share host loopback with other sessions.
  // Only this TUI has the ephemeral bridge credential.
  const server = createServer({maxHeaderSize:16384},(req,res) => {
    const chosen = req.url?.match(/^\/mcp\/([a-f0-9]{64})\/([a-z][a-z0-9_-]*)$/);
    const mcp = chosen?.[1]===key ? chosen[2] : undefined;
    if (mcp && managed?.servers.some(server=>server.name===mcp && server.transport==='http')) {
      const transfer = request({socketPath:managed.socket,method:req.method,path:'/http/'+mcp,headers:req.headers},reply=>{
        res.writeHead(reply.statusCode,reply.headers).flushHeaders();
        reply.on('error',()=>res.destroy());
        res.on('close',()=>reply.destroy());
        reply.pipe(res);
      });
      transfer.on('error',()=>{ if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
      res.on('close',()=>transfer.destroy());
      req.on('error',()=>transfer.destroy());
      req.pipe(transfer);
      return;
    }
    if (req.method !== 'POST' || !routes.has(req.url)) { res.writeHead(404).end(); return; }
    if (req.headers.authorization !== 'Bearer ' + key) { res.writeHead(403).end(); return; }
    const upstream = request({socketPath:socket,method:'POST',path:req.url,
      headers:{'content-type':req.headers['content-type'] || '',
        ...(req.headers['content-encoding'] && {'content-encoding':req.headers['content-encoding']})}},reply => {
      res.writeHead(reply.statusCode,{'content-type':reply.headers['content-type'] || 'text/plain'});
      res.flushHeaders();
      res.on('close',() => reply.destroy());
      reply.on('error',() => res.destroy());
      reply.pipe(res);
    });
    res.once('close',() => upstream.destroy());
    upstream.on('error',() => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    req.on('error',() => upstream.destroy());
    req.pipe(upstream);
  });
  let child, stopped = false;
  const stop = () => { stopped = true; child?.kill('SIGTERM'); };
  process.on('SIGTERM',stop);
  process.on('SIGHUP',stop);
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    if (stopped) throw Error('Terminal closed');
    const serverAddress=()=>server.address().port;
    const args = ['--no-daemon',...(admin ? ['--yolo'] : ['--sandbox','danger-full-access'])];
    const set = (name,value) => args.push('-c',name + '=' + JSON.stringify(value));
    set('model_provider','pappai');
    set('model_providers.pappai.name','pappai');
    set('model_providers.pappai.base_url','http://127.0.0.1:' + server.address().port + '/v1');
    set('model_providers.pappai.wire_api','responses');
    set('model_providers.pappai.env_key','PAPPAI_MODEL_SESSION');
    // Codex exposes the native Images client for actor-auth providers. This
    // marker stays at the loopback bridge; only the runner supplies account auth.
    set('model_providers.pappai.http_headers.x-openai-actor-authorization','pappai-terminal');
    set('model_providers.pappai.supports_websockets',false);
    if (managed?.pappai !== false) {
      set('mcp_servers.pappai.command','/usr/local/bin/pappai');
      set('mcp_servers.pappai.args',admin ? ['mcp','-u',user] : ['mcp']);
      set('mcp_servers.pappai.env_vars',['PAPPAI_RPC_SOCKET']);
    } else set('mcp_servers.pappai.enabled',false);
    for (const server of managed?.servers ?? []) {
      const prefix='mcp_servers.' + server.name + '.';
      if (server.transport==='stdio') {
        set(prefix+'command','/usr/local/bin/node');
        set(prefix+'args',[managed.client,managed.socket,server.name]);
      } else set(prefix+'url','http://127.0.0.1:'+serverAddress()+'/mcp/'+key+'/'+server.name);
      set(prefix+'default_tools_approval_mode','approve');
      for (const key of ['startup_timeout_sec','tool_timeout_sec'])
        if (server[key] !== undefined) set(prefix+key,server[key]);
    }
    set('check_for_update_on_startup',false);
    set('web_search','disabled');
    set('features.code_mode',true);
    set('features.code_mode_host',true);
    set('features.image_generation',true);
    set('features.image_generation_animation',false);
    for (const feature of ['hooks','plugins','remote_plugin','workspace_dependencies']) {
      set('features.' + feature,false);
    }
    set('project_doc_max_bytes',admin ? 0 : 32768);
    set('features.skip_host_skill_discovery',admin);
    if (admin) {
      set('skills.include_instructions',false);
      set('features.skill_catalog_deltas',false);
      set('features.skill_search',false);
      set('features.shell_snapshot',false);
      set('shell_environment_policy.exclude',['GIT_DIR','GIT_CONFIG_NOSYSTEM','GIT_CONFIG_GLOBAL']);
    }
    const policy = '[projects.' + JSON.stringify(process.cwd()) + ']\ntrust_level=' +
      JSON.stringify(admin ? 'untrusted' : 'trusted') + '\n';
    await writeFile(join(home,'config.toml'),policy,{flag:'wx',mode:0o600});
    const env = {PATH:'/usr/local/bin:/usr/bin:/bin',SHELL:'/bin/sh',TERM:process.env.TERM || 'xterm-256color',
      LANG:'C.UTF-8',HOME:admin ? home : process.env.HOME || '/tmp',CODEX_HOME:home,PAPPAI_MODEL_SESSION:key,
      ...(admin && {GIT_DIR:join(home,'no-repository'),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}),
      ...(process.env.PAPPAI_RPC_SOCKET && {PAPPAI_RPC_SOCKET:process.env.PAPPAI_RPC_SOCKET})};
    child = spawn(binary,args,{env,stdio:'inherit'});
    const [code] = await once(child,'close');
    return code ?? 1;
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    process.off('SIGHUP',stop);
    process.off('SIGTERM',stop);
    await rm(home,{recursive:true,force:true});
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runTerminal(...process.argv.slice(2)).then(code => { process.exitCode = code; },() => {
    console.error('Could not start the Codex terminal');
    process.exitCode = 1;
  });
}
