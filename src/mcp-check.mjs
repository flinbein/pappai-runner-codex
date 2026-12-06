import { once } from 'node:events';

const protocol = '2025-11-25';
const limit = 1024 * 1024;
const request = (id,method,params={})=>({jsonrpc:'2.0',id,method,params});

function response(value,id) {
  if (value?.jsonrpc !== '2.0' || value.id !== id || !value.result || value.error)
    throw Error('Invalid MCP response');
  return value.result;
}

async function* lines(stream) {
  let pending = '';
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    pending += decoder.decode(chunk,{stream:true});
    let newline;
    while ((newline=pending.indexOf('\n')) >= 0) {
      if (newline > limit) throw Error('MCP response too large');
      const line = pending.slice(0,newline).replace(/\r$/,'');
      pending = pending.slice(newline+1);
      yield line;
    }
    if (pending.length > limit) throw Error('MCP response too large');
  }
  pending += decoder.decode();
  if (pending) yield pending;
}

async function httpResult(reply,id) {
  if (/^application\/json\b/i.test(reply.headers.get('content-type') ?? '')) {
    let body = '';
    for await (const line of lines(reply.body)) {
      body += line + '\n';
      if (body.length > limit) throw Error('MCP response too large');
    }
    return response(JSON.parse(body),id);
  }
  if (!/^text\/event-stream\b/i.test(reply.headers.get('content-type') ?? '')) throw Error('Invalid MCP response type');
  let parts = [];
  let size = 0;
  for await (const line of lines(reply.body)) {
    if (line.startsWith('data:')) {
      const part = line.slice(5).replace(/^ /,'');
      size += part.length;
      if (size > limit) throw Error('MCP response too large');
      parts.push(part);
    } else if (line === '' && parts.length) {
      const value = JSON.parse(parts.join('\n'));
      parts = [];
      size = 0;
      if (value.id === id) return response(value,id);
    }
  }
  throw Error('Missing MCP response');
}
function httpTransport(entry,signal,caller) {
  let session, version, authorizedHeaders;
  async function send(message) {
    authorizedHeaders ??= entry.oauthHeaders ? await entry.oauthHeaders(signal) : entry.http_headers;
    const headers = new Headers(authorizedHeaders);
    headers.set('content-type','application/json');
    headers.set('accept','application/json, text/event-stream');
    if (session) headers.set('mcp-session-id',session);
    if (version) headers.set('mcp-protocol-version',version);
    const reply = await fetch(entry.url,{method:'POST',headers,body:JSON.stringify(message),signal,redirect:'error'});
    if (!reply.ok) {
      await reply.body?.cancel();
      if (reply.status === 401 || reply.status === 403) throw Object.assign(Error('MCP authentication failed'),{auth:true});
      throw Error('MCP HTTP request failed');
    }
    if (message.method === 'initialize') session = reply.headers.get('mcp-session-id');
    if (!Object.hasOwn(message,'id')) {
      await reply.body?.cancel();
      return;
    }
    const result = await httpResult(reply,message.id);
    if (message.method === 'initialize') version = result.protocolVersion;
    return result;
  }
  async function close() {
    if (!session || caller?.aborted) return;
    const headers = new Headers(authorizedHeaders);
    headers.set('mcp-session-id',session);
    if (version) headers.set('mcp-protocol-version',version);
    try {
      const reply = await fetch(entry.url,{method:'DELETE',headers,redirect:'error',signal:caller ? AbortSignal.any([AbortSignal.timeout(1500),caller]) : AbortSignal.timeout(1500)});
      await reply.body?.cancel();
    } catch { /* The remote server may not support session deletion. */ }
  }
  return {send,close};
}

async function stdioTransport(entry,context,signal) {
  if (!context.launch) throw Error('MCP sandbox unavailable');
  const child = await context.launch(entry,context.policy,signal);
  const output = lines(child.stdout);
  child.stderr.resume();
  child.on('error',()=>child.stdout.destroy());
  child.stdin.on('error',()=>{});
  const stop = ()=>child.kill('SIGKILL');
  if (signal.aborted) stop();
  else signal.addEventListener('abort',stop,{once:true});
  async function send(message) {
    signal.throwIfAborted();
    child.stdin.write(JSON.stringify(message)+'\n');
    if (!Object.hasOwn(message,'id')) return;
    for (;;) {
      const {done,value} = await output.next();
      if (done) throw Error('MCP process closed');
      const result = JSON.parse(value);
      if (result?.id === message.id) return response(result,message.id);
    }
  }
  async function close() {
    signal.removeEventListener('abort',stop);
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child,'close').catch(()=>{});
      stop();
      await closed;
    }
  }
  return {send,close};
}

export async function checkMcp(entry,context) {
  const timeout = AbortSignal.timeout(Math.ceil((entry.startup_timeout_sec ?? 10)*1000));
  const signal = context.signal ? AbortSignal.any([timeout,context.signal]) : timeout;
  let stage = 'connect', transport;
  try {
    signal.throwIfAborted();
    if (entry.transport === 'http') {
      if (!context.policy.network) return {ok:false,stage:'network'};
      transport = httpTransport(entry,signal,context.signal);
    } else transport = await stdioTransport(entry,context,signal);
    stage = 'initialize';
    const initialized = await transport.send(request(1,'initialize',{
      protocolVersion:protocol,capabilities:{},clientInfo:{name:'pappai-profile-mcp-test',version:'1'},
    }));
    if (!['2025-11-25','2025-06-18','2025-03-26','2024-11-05'].includes(initialized.protocolVersion) ||
        !initialized.capabilities || typeof initialized.capabilities !== 'object') throw Error('Unsupported MCP protocol');
    await transport.send({jsonrpc:'2.0',method:'notifications/initialized'});
    stage = 'tools';
    const result = await transport.send(request(2,'tools/list'));
    if (!Array.isArray(result.tools)) throw Error('Invalid MCP tool list');
    return {ok:true};
  } catch (error) {
    if (context.signal?.aborted) throw Error('MCP test cancelled');
    return {ok:false,stage:timeout.aborted ? 'timeout' : error.auth ? 'authentication' : stage};
  } finally { await transport?.close(); }
}
