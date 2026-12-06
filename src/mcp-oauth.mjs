import {createHash,randomBytes} from 'node:crypto';

const loopback = new Set(['127.0.0.1','[::1]','localhost']);
const authMethods = new Set(['none','client_secret_basic','client_secret_post']);
const maxDocumentBytes = 256 * 1024;
const defaultRedirect = 'http://127.0.0.1:65459/callback';
const pending = new Map();
const attemptDuration = 10 * 60_000;
const random = () => randomBytes(32).toString('base64url');

function urlOf(value) {
  let url;
  try { if (typeof value === 'string' && value.length <= 2048) url = new URL(value); } catch {}
  if (!url || url.username || url.password || url.hash ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && loopback.has(url.hostname)))
    throw Error('Invalid OAuth URL');
  return url;
}

function text(value, limit=2048) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\x00-\x20\x7f]/.test(value);
}

export function oauthConfig(value) {
  const keys = ['client_id','client_secret','token_endpoint_auth_method','issuer','redirect_uri','scope'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key=>!keys.includes(key)))
    throw Error('Invalid OAuth settings');
  for (const key of ['client_id','client_secret']) {
    if (value[key] !== undefined && !text(value[key],4096)) throw Error('Invalid OAuth client credentials');
  }
  const method = value.token_endpoint_auth_method ?? (value.client_secret ? 'client_secret_basic' : 'none');
  if (!authMethods.has(method) || (method !== 'none') !== !!value.client_secret || value.client_secret && !value.client_id)
    throw Error('Invalid OAuth client authentication method');
  const redirect = urlOf(value.redirect_uri ?? defaultRedirect);
  if (!loopback.has(redirect.hostname) || redirect.protocol !== 'http:' || redirect.search)
    throw Error('Expected an HTTP loopback OAuth redirect URI');
  if (value.scope !== undefined && (typeof value.scope !== 'string' || value.scope.length > 2048 ||
      !/^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(value.scope)))
    throw Error('Invalid OAuth scope');
  const issuer = value.issuer === undefined ? undefined : urlOf(value.issuer);
  if (issuer?.search) throw Error('Invalid OAuth issuer');
  return {...value,redirect_uri:redirect.href,token_endpoint_auth_method:method,
    ...(issuer && {issuer:issuer.href})};
}

async function send(url,signal,options) {
  try {
    return await fetch(url,{...options,signal,redirect:'error'});
  } catch {
    signal.throwIfAborted();
    throw Error('OAuth endpoint unavailable');
  }
}

async function document(reply) {
  if (!reply.body) throw Error('Missing OAuth response');
  let size = 0;
  const chunks = [];
  for await (const chunk of reply.body) {
    size += chunk.length;
    if (size > maxDocumentBytes) throw Error('OAuth response too large');
    chunks.push(chunk);
  }
  let value;
  try { value=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid OAuth response');
  return value;
}

async function firstDocument(urls,signal) {
  for (const url of new Set(urls)) {
    const reply = await send(url,signal,{headers:{accept:'application/json'}});
    if (reply.ok) return document(reply);
    await reply.body?.cancel();
    if (reply.status !== 404) break;
  }
  throw Error('OAuth discovery metadata unavailable');
}

function requireOrigin(value,origin) {
  const url = urlOf(value);
  if (url.origin !== origin) throw Error('Unexpected OAuth endpoint origin');
  return url.href;
}

async function discover(entry,signal) {
  const resource = new URL(entry.url);
  const challenge = await send(resource,signal,{method:'POST',
    headers:{accept:'application/json, text/event-stream','content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',
      params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'pappai',version:'1'}}})});
  const header = challenge.headers.get('www-authenticate') ?? '';
  await challenge.body?.cancel();
  const link = header.match(/\bresource_metadata\s*=\s*(?:"([^"]+)"|([^,\s]+))/i);
  const prefix = resource.origin+'/.well-known/oauth-protected-resource';
  const hints = link ? [requireOrigin(link[1] ?? link[2],resource.origin)] : [prefix+resource.pathname,prefix];
  const metadata = await firstDocument(hints,signal);
  if (urlOf(metadata.resource).href !== resource.href || !Array.isArray(metadata.authorization_servers))
    throw Error('OAuth resource metadata does not match the MCP URL');
  const issuers = metadata.authorization_servers.slice(0,16).filter(value=>typeof value==='string').map(urlOf);
  const configured = entry.oauth.issuer;
  const issuer = configured ? issuers.find(value=>value.href===configured) : issuers.find(value=>value.origin===resource.origin);
  if (!issuer || issuer.search) throw Error('Set oauth.issuer to a trusted authorization server from the resource metadata');
  const suffix = issuer.pathname.replace(/\/$/,'');
  const server = await firstDocument([
    issuer.origin+'/.well-known/oauth-authorization-server'+suffix,
    issuer.origin+'/.well-known/openid-configuration'+suffix,
    issuer.origin+suffix+'/.well-known/openid-configuration',
  ],signal);
  if (urlOf(server.issuer).href !== issuer.href || !Array.isArray(server.code_challenge_methods_supported) ||
      !server.code_challenge_methods_supported.includes('S256'))
    throw Error('OAuth issuer mismatch or S256 PKCE not supported');
  const method = entry.oauth.token_endpoint_auth_method;
  if (Array.isArray(server.token_endpoint_auth_methods_supported) &&
      !server.token_endpoint_auth_methods_supported.includes(method)) throw Error('OAuth client authentication method not supported');
  return {issuer:issuer.href,authorization:requireOrigin(server.authorization_endpoint,issuer.origin),
    token:requireOrigin(server.token_endpoint,issuer.origin),
    ...(server.registration_endpoint && !entry.oauth.client_id &&
      {registration:requireOrigin(server.registration_endpoint,issuer.origin)})};
}

async function obtainClient(entry,endpoints,signal) {
  const {client_id:id,client_secret:secret,token_endpoint_auth_method:method,redirect_uri:redirect} = entry.oauth;
  if (id) return {id,secret,method};
  if (entry.oauthRegistration?.issuer === endpoints.issuer) return entry.oauthRegistration.client;
  if (!endpoints.registration) throw Error('OAuth provider requires a pre-registered client_id');
  const reply = await send(endpoints.registration,signal,{method:'POST',headers:{'content-type':'application/json',accept:'application/json'},
    body:JSON.stringify({client_name:'pappai PROFILE MCP',redirect_uris:[redirect],grant_types:['authorization_code','refresh_token'],
      response_types:['code'],token_endpoint_auth_method:'none'})});
  if (!reply.ok) {
    await reply.body?.cancel();
    throw Error('OAuth client registration failed');
  }
  const value = await document(reply);
  if (!text(value.client_id,4096) || value.token_endpoint_auth_method && value.token_endpoint_auth_method !== 'none')
    throw Error('Invalid OAuth client registration');
  return {id:value.client_id,method:'none'};
}

export async function beginOAuth(entry,binding,signal) {
  const limited = signal ? AbortSignal.any([signal,AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000);
  const endpoints = await discover(entry,limited);
  const client = await obtainClient(entry,endpoints,limited);
  limited.throwIfAborted();
  const state = random(), verifier = random();
  const expires = Date.now()+attemptDuration;
  for (const [key,item] of pending)
    if (item.expires <= Date.now() || item.binding.profile === binding.profile &&
        item.binding.name === binding.name && item.binding.caller === binding.caller) pending.delete(key);
  if (pending.size >= 512) throw Error('Too many pending OAuth authorizations');
  const address = new URL(endpoints.authorization);
  const redirect = entry.oauth.redirect_uri;
  const query = {response_type:'code',client_id:client.id,redirect_uri:redirect,resource:entry.url,state,
    code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'};
  if (entry.oauth.scope) query.scope = entry.oauth.scope;
  for (const [key,value] of Object.entries(query)) address.searchParams.set(key,value);
  pending.set(state,{binding,expires,redirect,verifier,token:endpoints.token,client,resource:entry.url});
  return {result:{authorization_url:address.href,expires_in:attemptDuration/1000},registration:{issuer:endpoints.issuer,client}};
}

export function findOAuthAttempt(value,profile,caller) {
  if (typeof value !== 'string' || value.length > 16384) throw Error('Invalid OAuth redirect URL');
  let url;
  try { url = new URL(value); } catch { throw Error('Invalid OAuth redirect URL'); }
  const states=url.searchParams.getAll('state'), codes=url.searchParams.getAll('code');
  const state=states[0], attempt=pending.get(state);
  if (states.length !== 1 || !attempt || attempt.expires <= Date.now() ||
      attempt.binding.profile !== profile || attempt.binding.caller !== caller)
    throw Error('OAuth authorization attempt unavailable');
  if (url.username || url.password || url.hash) throw Error('Unexpected OAuth redirect URL');
  const base=new URL(url);
  base.search='';
  if (base.href !== attempt.redirect) throw Error('Unexpected OAuth redirect URL');
  if (url.searchParams.has('error')) {
    pending.delete(state);
    throw Error('OAuth authorization was denied');
  }
  if (codes.length !== 1 || !text(codes[0],8192)) throw Error('Missing or invalid OAuth authorization code');
  return {state,attempt,code:codes[0]};
}

function formValue(value) {
  return new URLSearchParams({v:value}).toString().slice(2);
}

async function requestTokens(grant,values,signal) {
  const {client,token,resource} = grant;
  const headers = {'content-type':'application/x-www-form-urlencoded',accept:'application/json'};
  const body = new URLSearchParams({...values,resource});
  if (client.method==='client_secret_basic')
    headers.authorization = 'Basic '+Buffer.from(formValue(client.id)+':'+formValue(client.secret)).toString('base64');
  else {
    body.set('client_id',client.id);
    if (client.method==='client_secret_post') body.set('client_secret',client.secret);
  }
  const reply = await send(token,signal,{method:'POST',headers,body});
  const response = await document(reply);
  if (!reply.ok || response.error) throw Object.assign(Error('OAuth token request rejected'),
    {invalidGrant:response.error==='invalid_grant'});
  if (!text(response.access_token,16384) || (typeof response.token_type !== 'string' || response.token_type.toLowerCase() !== 'bearer') ||
      response.refresh_token !== undefined && !text(response.refresh_token,16384))
    throw Error('Invalid OAuth token response');
  const lifetime = response.expires_in;
  if (lifetime !== undefined && (!Number.isFinite(lifetime) || lifetime < 0 || !Number.isSafeInteger(lifetime)))
    throw Error('Invalid OAuth token lifetime');
  return {access:response.access_token,refresh:response.refresh_token ?? grant.refresh,
    expires:lifetime === undefined ? null : Date.now()+lifetime*1000};
}

export async function completeOAuth({state,attempt,code},signal) {
  if (pending.get(state) !== attempt) throw Error('OAuth authorization attempt unavailable');
  pending.delete(state);
  const limited = signal ? AbortSignal.any([signal,AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000);
  const issued = await requestTokens(attempt,{grant_type:'authorization_code',code,
    redirect_uri:attempt.redirect,code_verifier:attempt.verifier},limited);
  return {...issued,client:attempt.client,token:attempt.token,resource:attempt.resource};
}

export async function refreshOAuth(grant) {
  return {...grant,...await requestTokens(grant,{grant_type:'refresh_token',refresh_token:grant.refresh},AbortSignal.timeout(15000))};
}
