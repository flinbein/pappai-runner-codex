import { createServer, request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { request as secureRequest } from 'node:https';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const mcpClient = fileURLToPath(new URL('./mcp-client.mjs',import.meta.url));
export async function spawnMcp(entry,policy,signal) {
  signal?.throwIfAborted();
  const module = process.env.PAPPAI_MCP_SANDBOX_MODULE;
  if (!module || !policy || typeof policy.network !== 'boolean') throw Error('MCP sandbox unavailable');
  const {spawnProfileMcp} = await import(module);
  signal?.throwIfAborted();
  return spawnProfileMcp(policy,{command:entry.command,args:entry.args,env:entry.env,cwd:entry.cwd ?? policy.cwd ?? '/tmp'});
}
const transportHeaders = ['accept','content-type','mcp-session-id','mcp-protocol-version','last-event-id'];
const responseHeaders = ['content-type','mcp-session-id','mcp-protocol-version','retry-after'];
function pick(headers,fields) {
  return Object.fromEntries(fields.filter(key=>headers[key] !== undefined).map(key=>[key,headers[key]]));
}

function forwardHttp(incoming,outgoing,destination,headers,signal) {
  const url = new URL(destination);
  const send = url.protocol === 'https:' ? secureRequest : request;
  const upstream = send(url,{method:incoming.method,headers:{
    ...headers,...pick(incoming.headers,transportHeaders),
  },signal},reply=>{
    // The client must never reuse configured headers at a redirect destination.
    if (reply.statusCode >= 300 && reply.statusCode < 400) {
      reply.destroy(); outgoing.writeHead(502).end(); return;
    }
    outgoing.writeHead(reply.statusCode,pick(reply.headers,responseHeaders)).flushHeaders();
    reply.on('error',()=>outgoing.destroy());
    outgoing.on('close',()=>reply.destroy());
    reply.pipe(outgoing);
  });
  outgoing.on('close',()=>upstream.destroy());
  upstream.on('error',()=>{
    if (!outgoing.headersSent) outgoing.writeHead(502).end();
    else outgoing.destroy();
  });
  incoming.on('error',()=>upstream.destroy());
  incoming.pipe(upstream);
}

export async function openMcpBroker(path,entries,policy,signal) {
  const life = new AbortController();
  const sockets = new Set(), children = new Set(), exchanges = new Set();
  const server = createServer((incoming,outgoing)=>{
    const name = incoming.url?.match(/^\/http\/([a-z][a-z0-9_-]*)$/)?.[1];
    const entry = entries.get(name);
    if (!entry || entry.transport !== 'http' || (entry.brokerPolicy ?? policy).network !== true ||
        !['GET','POST','DELETE'].includes(incoming.method)) { outgoing.writeHead(404).end(); return; }
    if (!entry.oauthHeaders) {
      forwardHttp(incoming,outgoing,entry.url,entry.http_headers,life.signal);
      return;
    }
    const closing = new AbortController();
    const active = AbortSignal.any([life.signal,closing.signal]);
    outgoing.once('close',()=>closing.abort());
    void entry.oauthHeaders(active).then(headers=>{
      if (!active.aborted) forwardHttp(incoming,outgoing,entry.url,headers,active);
    }).catch(error=>{
      if (!active.aborted) outgoing.writeHead(error.auth ? 401 : 502).end();
    });
  });
  server.on('connection',socket=>{
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket));
  });
  server.on('connect',(incoming,socket,head)=>{
    const name = incoming.url?.match(/^\/stdio\/([a-z][a-z0-9_-]*)$/)?.[1];
    const entry = entries.get(name);
    if (!entry || entry.transport !== 'stdio' || children.size+exchanges.size >= 64) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return;
    }
    const pending = new AbortController();
    const active = AbortSignal.any([pending.signal,life.signal]);
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>pending.abort());
    // EOF can be the client's normal end-of-input. The child may still write replies.
    const launch = async ()=>{
      const child = await spawnMcp(entry,entry.brokerPolicy ?? policy,active);
      children.add(child);
      child.on('error',()=>socket.destroy());
      child.stdout.on('error',()=>socket.destroy());
      child.stdin.on('error',()=>socket.destroy());
      child.stderr.resume();
      child.once('close',()=>{children.delete(child);socket.end();});
      socket.on('close',()=>child.kill('SIGKILL'));
      if (active.aborted) { child.kill('SIGKILL'); return; }
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) child.stdin.write(head);
      socket.pipe(child.stdin);
      child.stdout.pipe(socket,{end:false});
    };
    const work = launch().catch(()=>socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')).finally(()=>exchanges.delete(work));
    exchanges.add(work);
  });
  let closing;
  const close = ()=>{
    closing ??= (async()=>{
      signal?.removeEventListener('abort',cancel);
      life.abort();
      for (const socket of sockets) socket.destroy();
      await Promise.allSettled(exchanges);
      const exits = [...children].map(child=>{
        const exited=once(child,'close').catch(()=>{});
        child.kill('SIGKILL');
        return exited;
      });
      if (server.listening) await new Promise(resolve=>server.close(resolve));
      await Promise.all(exits);
      await rm(path,{force:true});
    })();
    return closing;
  };
  const cancel = ()=>{void close().catch(()=>{});};
  try {
    signal?.throwIfAborted();
    server.listen(path);
    await once(server,'listening');
    signal?.throwIfAborted();
    signal?.addEventListener('abort',cancel,{once:true});
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}

export async function openAppHttpProxy(socketPath,entries) {
  const key=randomBytes(32).toString('hex');
  const prefix='/mcp/'+key+'/';
  const server=createServer((incoming,outgoing)=>{
    const name=incoming.url?.startsWith(prefix) ? incoming.url.slice(prefix.length) : undefined;
    if (!entries.has(name)) {outgoing.writeHead(404).end();return;}
    const upstream=request({socketPath,path:'/http/'+name,method:incoming.method,headers:pick(incoming.headers,transportHeaders)},reply=>{
      outgoing.writeHead(reply.statusCode,pick(reply.headers,responseHeaders)).flushHeaders();
      reply.on('error',()=>outgoing.destroy());
      outgoing.on('close',()=>reply.destroy());
      reply.pipe(outgoing);
    });
    outgoing.on('close',()=>upstream.destroy());
    upstream.on('error',()=>{if (outgoing.headersSent) outgoing.destroy();else outgoing.writeHead(502).end();});
    incoming.on('error',()=>upstream.destroy());
    incoming.pipe(upstream);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  const forwarded=new Map([...entries].map(([name,value])=>[name,{
    url:'http://127.0.0.1:'+port+prefix+name,
    startup_timeout_sec:value.startup_timeout_sec,tool_timeout_sec:value.tool_timeout_sec,
  }]));
  return {entries:forwarded,close:()=>new Promise(resolve=>{
    server.close(resolve);
    server.closeAllConnections();
  })};
}

export function stdioConfig(entries,clientPath,socketPath) {
  const configLines = [], requirements = [];
  for (const [name,entry] of entries) {
    const command = '/usr/local/bin/node';
    const args = [clientPath,socketPath,name];
    configLines.push('[mcp_servers.'+name+']','command='+JSON.stringify(command),
      'args='+JSON.stringify(args),'default_tools_approval_mode="approve"');
    for (const key of ['startup_timeout_sec','tool_timeout_sec'])
      if (entry[key] !== undefined) configLines.push(key+'='+entry[key]);
    requirements.push('[mcp_servers.'+name+'.identity.command]','executable='+JSON.stringify(command),
      'args=['+args.map(value=>'{match="exact",value='+JSON.stringify(value)+'}').join(',')+']');
  }
  return {configToml:configLines.join('\n')+'\n',requirementsToml:requirements.join('\n')+'\n'};
}
