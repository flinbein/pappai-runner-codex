import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const maxBody = 32 * 1024 * 1024;
const routes = new Map([
  ['/v1/responses','/responses'],
  ['/v1/images/generations','/images/generations'],
  ['/v1/images/edits','/images/edits'],
]);

const imageFields = new Set(['model','prompt','background','quality','size','n']);
const inlineImage = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const completedImageEvents = new Set(['image_generation.completed','image_edit.completed']);
let activeImageRequests = 0;

function endpoint(baseUrl, subscription, route) {
  const url = new URL(baseUrl ?? (subscription ? 'https://chatgpt.com/backend-api/codex' : 'https://api.openai.com/v1'));
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname))) {
    throw Error('Invalid administrator model endpoint');
  }
  url.pathname = url.pathname.replace(/\/$/,'') + route;
  return url;
}

class RequestError extends Error {
  constructor(status) { super(); this.status = status; }
}

async function jsonInput(request) {
  if (request.headers['content-encoding'] || request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new RequestError(415);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    if ((bytes += chunk.length) > maxBody) throw new RequestError(413);
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new RequestError(400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400);
  return body;
}

function modelInput(body) {
  // A shared PROFILE may pay for turns, but must never become a way to look
  // up another user's saved responses, conversations, files or tool resources.
  if (body.previous_response_id || body.conversation || body.prompt || body.background ||
      (body.tools !== undefined && !Array.isArray(body.tools))) {
    throw new RequestError(400);
  }
  const tools = [...(body.tools ?? [])];
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (item?.type === 'additional_tools') {
      if (!Array.isArray(item.tools)) throw new RequestError(400);
      for (const tool of item.tools) tools.push(tool);
    }
  }
  while (tools.length) {
    const tool = tools.pop();
    if (!['function','custom','namespace','tool_search'].includes(tool?.type) ||
        tool.type === 'tool_search' && tool.execution !== 'client') throw new RequestError(400);
    if (tool.type === 'namespace') {
      if (!Array.isArray(tool.tools)) throw new RequestError(400);
      for (const child of tool.tools) tools.push(child);
    }
  }
  const pending = [body.input];
  while (pending.length) {
    const part = pending.pop();
    if (part && typeof part === 'object') {
      // Tool schemas can legitimately use parameter names such as file_id.
      if (part.type === 'additional_tools') continue;
      if (part.file_id || part.file_url || part.type === 'item_reference' ||
          part.image_url && (typeof part.image_url !== 'string' || !part.image_url.startsWith('data:'))) {
        throw new RequestError(400);
      }
      for (const value of Object.values(part)) pending.push(value);
    }
  }
  body.store = false;
}

function imageInput(body, edit) {
  if (Object.keys(body).some(key => !imageFields.has(key) && !(edit && key === 'images')) ||
      body.model !== 'gpt-image-2' || typeof body.prompt !== 'string' || !body.prompt.trim() ||
      body.prompt.length > 32_000 || (body.n !== undefined && body.n !== 1) ||
      (body.background !== undefined && !['auto','opaque','transparent'].includes(body.background)) ||
      (body.quality !== undefined && !['auto','low','medium','high'].includes(body.quality)) ||
      (body.size !== undefined && body.size !== 'auto')) throw new RequestError(400);
  if (!edit) return;
  if (!Array.isArray(body.images) || !body.images.length || body.images.length > 5 ||
      body.images.some(image => !image || typeof image !== 'object' || Object.keys(image).length !== 1 ||
        typeof image.image_url !== 'string' || !inlineImage.test(image.image_url))) throw new RequestError(400);
}

async function imageStreamOutput(body) {
  const chunks = [];
  let length = 0;
  for await (const chunk of body) {
    length += chunk.byteLength;
    if (length > maxBody) throw new RequestError(502);
    chunks.push(chunk);
  }
  const frames = Buffer.concat(chunks).toString().split(/\r?\n\r?\n/);
  for (const frame of frames) {
    const lines = frame.split(/\r?\n/);
    const type = lines.find(line=>line.startsWith('event:'))?.slice(6).trim();
    if (!completedImageEvents.has(type)) continue;
    const payload = lines.filter(line=>line.startsWith('data:')).map(line=>line.slice(5)).join('\n');
    const event = JSON.parse(payload);
    const {created_at, b64_json, generation_id, background, output_format, quality, size, usage} = event;
    if (event.type !== type || !Number.isSafeInteger(created_at) || created_at < 0 ||
        typeof b64_json !== 'string' || !b64_json) throw new RequestError(502);
    return {created:created_at,data:[{b64_json,generation_id}],background,output_format,quality,size,usage};
  }
  throw new RequestError(502);
}

export async function openModelGateway(socket, auth, baseUrl, lifetime) {
  // Validate before listening. No per-request input selects the destination.
  const upstreams = new Map([...routes].map(([path,route]) =>
    [path,{api:endpoint(baseUrl,false,route),chatgpt:endpoint(baseUrl,true,route)}]));
  let inflight = 0;
  const server = createServer({maxHeaderSize:16384},async (req,res) => {
    const upstreamUrls = upstreams.get(req.url);
    if (req.method !== 'POST' || !upstreamUrls) { res.writeHead(404).end(); return; }
    if (req.headers.authorization || req.headers['chatgpt-account-id'] || req.headers['proxy-authorization']) {
      res.writeHead(400).end(); return;
    }
    const images = req.url !== '/v1/responses';
    if (inflight >= 4 || (images && activeImageRequests >= 2)) { res.writeHead(429).end(); return; }
    ++inflight;
    if (images) ++activeImageRequests;
    const closed = new AbortController();
    const signal = AbortSignal.any([lifetime,closed.signal]);
    const cancel = () => closed.abort();
    res.once('close',cancel);
    try {
      const input = await jsonInput(req);
      if (images) imageInput(input,req.url === '/v1/images/edits');
      else modelInput(input);
      const body = JSON.stringify(input);
      const login = await auth.getTokens();
      const subscription = login.type === 'chatgptAuthTokens';
      function post(tokens) {
        signal.throwIfAborted();
        const headers = {'content-type':'application/json',accept:'text/event-stream',
          authorization:'Bearer ' + (subscription ? tokens.accessToken : tokens.apiKey)};
        if (subscription) {
          headers['chatgpt-account-id'] = tokens.chatgptAccountId;
          headers.originator = 'codex_cli_rs';
          headers['OpenAI-Beta'] = 'responses=experimental';
        }
        return fetch(subscription ? upstreamUrls.chatgpt : upstreamUrls.api,{method:'POST',headers,body,signal,redirect:'manual'});
      }
      let upstream = await post(login);
      if (upstream.status === 401 && subscription) {
        await upstream.body?.cancel();
        signal.throwIfAborted();
        const tokens = await auth.refreshTokens({reason:'unauthorized',previousAccountId:login.chatgptAccountId},login.accessToken);
        upstream = await post(tokens);
      }
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel();
        throw new RequestError(upstream.status >= 400 ? upstream.status : 502);
      }
      const contentType = upstream.headers.get('content-type') || 'text/event-stream';
      // The subscription service streams Images results. The native CLI decodes a JSON response.
      if (images && /^text\/event-stream(?:;|$)/i.test(contentType)) {
        const output = await imageStreamOutput(upstream.body);
        res.writeHead(upstream.status,{'content-type':'application/json'}).end(JSON.stringify(output));
        return;
      }
      res.writeHead(upstream.status,{'content-type':contentType});
      res.flushHeaders();
      await pipeline(Readable.fromWeb(upstream.body),res,{signal});
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.writeHead(error.status ?? 502).end();
      else res.destroy();
    } finally {
      res.off('close',cancel);
      --inflight;
      if (images) --activeImageRequests;
    }
  });
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(socket,resolve);
  });
  return () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}
