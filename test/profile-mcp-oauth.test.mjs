import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {profileMethod} from '../src/profile.mjs';
import {selectProfileMcp} from '../src/http-mcp.mjs';

test('PROFILE OAuth discovers, registers, binds one-time callbacks and serializes refresh', {timeout:15000},async t=>{
  const parent=process.platform==='linux' ? '/run/pappai/private' : tmpdir();
  await mkdir(parent,{recursive:true});
  const dir=await mkdtemp(join(parent,'oauth-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let state, challenge, client, refreshes=0, exchanges=0, origin, authMethod;
  const server=createServer(async (req,res)=>{
    const send=(status,body)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));
    if (req.url==='/.well-known/oauth-protected-resource/mcp')
      return send(200,{resource:origin+'/mcp',authorization_servers:[origin]});
    if (req.url==='/.well-known/oauth-authorization-server')
      return send(200,{issuer:origin,authorization_endpoint:origin+'/authorize',token_endpoint:origin+'/token',
        registration_endpoint:origin+'/register',code_challenge_methods_supported:['S256'],
        token_endpoint_auth_methods_supported:['none','client_secret_basic','client_secret_post']});
    if (req.url==='/mcp') {
      res.setHeader('www-authenticate','Bearer resource_metadata="'+origin+'/.well-known/oauth-protected-resource/mcp"');
      return send(401,{});
    }
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=Buffer.concat(chunks).toString();
    if (req.url==='/register') {
      client=JSON.parse(body);
      assert.equal(client.token_endpoint_auth_method,'none');
      return send(201,{...client,client_id:'registered-pappai'});
    }
    const form=new URLSearchParams(body);
    if (form.get('grant_type')==='authorization_code') {
      ++exchanges;
      assert.equal(form.get('resource'),origin+'/mcp');
      assert.equal(form.get('code'),'fixture-code');
      if (authMethod==='client_secret_basic') {
        assert.equal(req.headers.authorization,'Basic '+Buffer.from('client%2Bid%3A:secret%3D%2B').toString('base64'));
        assert.equal(form.has('client_id'),false);
      } else if (authMethod==='client_secret_post') {
        assert.equal(form.get('client_id'),'known-client');
        assert.equal(form.get('client_secret'),'post-fixture-secret');
      }
      assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'),challenge);
      return send(200,{access_token:'initial-token',refresh_token:'initial-refresh',token_type:'Bearer',expires_in:0});
    }
    ++refreshes;
    assert.equal(form.get('refresh_token'),'initial-refresh');
    return send(200,{access_token:'refreshed-token',refresh_token:'rotated-refresh',token_type:'Bearer',expires_in:900});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  origin='http://127.0.0.1:'+server.address().port;
  const config={profilesDir:join(dir,'profiles')};
  const profile=randomUUID(), caller=randomUUID(), other=randomUUID();
  const call=(method,data,actor=caller,network=true)=>profileMethod(config,profile,method,data,undefined,{caller:actor,policy:{network}});
  await call('mcp.set',{name:'example',url:origin+'/mcp',oauth:{}});
  await assert.rejects(call('mcp.authorize',{name:'example'},caller,false),/network/i);
  const started=await call('mcp.authorize',{name:'example'});
  const login=new URL(started.authorization_url);
  state=login.searchParams.get('state');
  challenge=login.searchParams.get('code_challenge');
  assert.equal(login.searchParams.get('client_id'),'registered-pappai');
  assert.equal(login.searchParams.get('code_challenge_method'),'S256');
  const redirect=new URL(login.searchParams.get('redirect_uri'));
  redirect.searchParams.set('state',state);
  redirect.searchParams.set('code','fixture-code');
  const complete={redirect_url:redirect.href};
  await assert.rejects(call('mcp.authorize.complete',complete,other),/attempt/i);
  await assert.rejects(call('mcp.authorize.complete',{redirect_url:redirect.href.replace('/callback','/wrong')}),/redirect URL/i);
  assert.equal(exchanges,0);
  assert.deepEqual(await call('mcp.authorize.complete',complete),{name:'example',authorized:true});
  await assert.rejects(call('mcp.authorize.complete',complete),/attempt/i);
  const first=(await selectProfileMcp(config,profile,['example'])).get('example');
  const second=(await selectProfileMcp(config,profile,['example'])).get('example');
  const headers=await Promise.all([first.oauthHeaders(),second.oauthHeaders()]);
  assert.deepEqual(headers,[{Authorization:'Bearer refreshed-token'},{Authorization:'Bearer refreshed-token'}]);
  assert.equal(refreshes,1);
  assert.deepEqual(await call('mcp.list',{}),{example:'untested'});
  await call('mcp.authorize.disconnect',{name:'example'});
  await assert.rejects(first.oauthHeaders(),/authorization/i);
  assert.equal(refreshes,1);
  for (const [method,client_id,client_secret] of [
    ['client_secret_basic','client+id:','secret=+'],
    ['client_secret_post','known-client','post-fixture-secret'],
  ]) {
    authMethod=method;
    await call('mcp.set',{name:'example',url:origin+'/mcp',oauth:{client_id,client_secret,token_endpoint_auth_method:method}});
    const {authorization_url}=await call('mcp.authorize',{name:'example'});
    const url=new URL(authorization_url);
    assert.equal(url.searchParams.get('client_id'),client_id);
    assert.ok(!url.href.includes(client_secret));
    challenge=url.searchParams.get('code_challenge');
    redirect.searchParams.set('state',url.searchParams.get('state'));
    await call('mcp.authorize.complete',{redirect_url:redirect.href});
  }
  const last=await call('mcp.authorize',{name:'example'});
  redirect.searchParams.set('state',new URL(last.authorization_url).searchParams.get('state'));
  await call('mcp.set',{name:'example',url:origin+'/mcp',oauth:{}});
  await assert.rejects(call('mcp.authorize.complete',{redirect_url:redirect.href}),/attempt/i);
});
