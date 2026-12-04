import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openModelGateway } from '../src/terminal-gateway.mjs';

async function fixture(t,handler,auth) {
  const dir = await mkdtemp(join(tmpdir(),'model-gateway-'));
  const upstream = createServer(handler);
  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  const socketPath = process.platform==='win32' ? '\\\\.\\pipe\\pappai-test-'+randomUUID() : join(dir,'model.sock');
  const life = new AbortController();
  const close = await openModelGateway(socketPath,auth ?? {getTokens:async () => ({type:'apiKey',apiKey:'fixture-key'})},
    'http://127.0.0.1:' + upstream.address().port + '/fixed',life.signal);
  t.after(async () => {
    life.abort();
    await close();
    const closed = once(upstream,'close');
    upstream.close();
    upstream.closeAllConnections();
    await closed;
    await rm(dir,{recursive:true,force:true});
  });
  function send({path='/v1/responses',method='POST',headers={},body={input:'hi'}} = {}) {
    const req = request({socketPath,path,method,headers:{'content-type':'application/json',...headers}});
    const ready = once(req,'response').then(([res]) => res);
    req.end(JSON.stringify(body));
    return ready;
  }
  return {send,life};
}

const options = {timeout:10000};
test('only model turns reach the fixed upstream and client headers stay local',options,async t => {
  let calls = 0;
  const {send} = await fixture(t,async (req,res) => {
    calls++;
    assert.equal(req.url,'/fixed/responses');
    assert.equal(req.headers.authorization,'Bearer fixture-key');
    assert.equal(req.headers['x-override'],undefined);
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    assert.equal(JSON.parse(Buffer.concat(parts)).store,false);
    res.writeHead(307,{location:'http://127.0.0.1:1/other','set-cookie':'sensitive'}).end();
  });
  for (const bad of [{method:'GET'},{path:'http://other/v1/responses'},{path:'/v1/responses?q=x'},
    {headers:{authorization:'Bearer other'}},{headers:{'chatgpt-account-id':'another'}},
    {body:{previous_response_id:'other'}},{body:{input:[{type:'item_reference',id:'other'}]}},
    {body:{tools:[{type:'web_search'}]}},{body:{tools:[{type:'namespace',tools:[{type:'mcp'}]}]}},
    {body:{input:[{type:'additional_tools',tools:[{type:'web_search'}]}]}},
    {body:{input:[{type:'input_image',image_url:'http://other/fixture'}]}}]) {
    const res = await send(bad);
    assert.ok(res.statusCode >= 400);
    res.resume();
  }
  assert.equal(calls,0);
  const res = await send({headers:{'x-override':'client'}});
  assert.equal(res.statusCode,502);
  assert.equal(res.headers.location,undefined);
  assert.equal(res.headers['set-cookie'],undefined);
  res.resume();
  assert.equal(calls,1);
});

test('subscription retries once with the refreshed account token',options,async t => {
  let calls = 0, refreshes = 0;
  const login = {type:'chatgptAuthTokens',accessToken:'old',chatgptAccountId:'fixture-account'};
  const {send} = await fixture(t,(req,res) => {
    calls++;
    assert.equal(req.headers['chatgpt-account-id'],login.chatgptAccountId);
    assert.equal(req.headers.authorization,'Bearer ' + (calls === 1 ? 'old' : 'renewed'));
    res.writeHead(calls === 1 ? 401 : 200).end();
  },{getTokens:async () => login,refreshTokens:async (reason,token) => {
    refreshes++;
    assert.deepEqual(reason,{reason:'unauthorized',previousAccountId:login.chatgptAccountId});
    assert.equal(token,'old');
    return {...login,accessToken:'renewed'};
  }});
  const res = await send();
  assert.equal(res.statusCode,200);
  res.resume();
  assert.equal(calls,2);
  assert.equal(refreshes,1);
});

for (const disconnect of ['client','session']) {
  test('streams the first SSE event and cancels upstream on ' + disconnect + ' close',options,async t => {
    const closed = Promise.withResolvers();
    const {send,life} = await fixture(t,(_req,res) => {
      res.once('close',closed.resolve);
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write('data: first\n\n');
    });
    const res = await send();
    const [part] = await once(res,'data');
    assert.equal(part.toString(),'data: first\n\n');
    if (disconnect === 'client') res.destroy();
    else life.abort();
    await closed.promise;
  });
}

test('image requests use fixed routes and accept only inline images without account resources',options,async t => {
  const received = [];
  const {send} = await fixture(t,async (req,res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    received.push([req.url,JSON.parse(Buffer.concat(parts)),req.headers.authorization,req.headers['x-openai-actor-authorization']]);
    res.writeHead(200,{'content-type':'application/json'}).end('{"data":[]}');
  });
  const generation = {model:'gpt-image-2',prompt:'A green cube',quality:'auto',size:'auto',background:'auto'};
  const image = {image_url:'data:image/png;base64,Zm9v'};
  const edit = {...generation,images:[image]};
  for (const [path,body] of [
    ['/v1/images/generations',generation],['/v1/images/edits',edit],
  ]) {
    const response = await send({path,body});
    assert.equal(response.statusCode,200);
    response.resume();
  }
  for (const [path,body] of [
    ['/v1/images/edits',{...edit,images:[{file_id:'another-account-image'}]}],
    ['/v1/images/edits',{...edit,images:[{image_url:'https://example.test/image.png'}]}],
    ['/v1/images/edits',{...edit,mask:{file_id:'another-account-mask'}}],
    ['/v1/images/generations',{...generation,n:2}],
    ['/v1/images/generations',{...generation,images:[image]}],
    ['/v1/images/generations?other=true',generation],
    ['/v1/files',generation],
  ]) {
    const response = await send({path,body});
    assert.ok(response.statusCode>=400);
    response.resume();
  }
  assert.deepEqual(received,[
    ['/fixed/images/generations',generation,'Bearer fixture-key',undefined],
    ['/fixed/images/edits',edit,'Bearer fixture-key',undefined],
  ]);
});
