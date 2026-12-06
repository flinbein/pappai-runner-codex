import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppServer } from '../src/client.mjs';
import { mcpMethod, readMcp } from '../src/http-mcp.mjs';
import { profileMethod } from '../src/profile.mjs';
import { prepareWorker } from '../src/policy.mjs';
import { spawnMcp } from '../src/mcp-broker.mjs';

async function profiles(t) {
  const parent=process.platform==='linux' ? '/run/pappai/private' : tmpdir();
  await mkdir(parent,{recursive:true});
  const root=await mkdtemp(join(parent,'pm-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return {root,profilesDir:join(root,'profiles'),stateDir:join(root,'state')};
}

test('HTTP tests use a saved bearer, report status without settings, and respect denied networks',async t=>{
  const config=await profiles(t), id=randomUUID(), methods=[];
  const server=createServer(async (req,res)=>{
    assert.equal(req.headers.authorization,'Bearer fixture');
    if (req.method==='DELETE') { methods.push('DELETE'); res.writeHead(204).end(); return; }
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks));
    methods.push(input.method);
    if (input.method==='initialize') {
      res.writeHead(200,{'content-type':'application/json','mcp-session-id':'test'}).end(
        JSON.stringify({jsonrpc:'2.0',id:input.id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}}}}));
    } else if (input.method==='notifications/initialized') {
      assert.equal(req.headers['mcp-session-id'],'test');res.writeHead(202).end();
    } else if (input.method==='tools/list') {
      assert.equal(req.headers['mcp-protocol-version'],'2025-11-25');
      res.writeHead(200,{'content-type':'text/event-stream'}).end(
        'data: '+JSON.stringify({jsonrpc:'2.0',id:input.id,result:{tools:[]}})+'\n\n');
    } else failUnexpected();
  });
  function failUnexpected() { assert.fail('Unexpected MCP request'); }
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const url='http://127.0.0.1:'+server.address().port+'/mcp';
  await mcpMethod(config,id,'mcp.set',{name:'shared',url,http_headers:{Authorization:'Bearer fixture'}});
  assert.deepEqual(await mcpMethod(config,id,'mcp.test',{name:'shared'},{policy:{network:false}}),{ok:false,stage:'network'});
  assert.deepEqual(methods,[]);
  assert.deepEqual(await mcpMethod(config,id,'mcp.test',{name:'shared'},{policy:{network:true}}),{ok:true});
  assert.deepEqual(methods,['initialize','notifications/initialized','tools/list','DELETE']);
  assert.deepEqual(await mcpMethod(config,id,'mcp.list',{}),{shared:'ok'});
  await mcpMethod(config,id,'mcp.set',{name:'shared',url});
  assert.deepEqual(await mcpMethod(config,id,'mcp.list',{}),{shared:'untested'});
  await writeFile(join(config.profilesDir,id,'codex','mcp','legacy.json'),JSON.stringify({url,bearer:'old-token'}));
  assert.deepEqual((await readMcp(config,id,'legacy')).http_headers,{Authorization:'Bearer old-token'});
});

const script = `
import {createInterface} from 'node:readline';
import {existsSync} from 'node:fs';
for await (const line of createInterface({input:process.stdin})) {
  const {id,method}=JSON.parse(line);
  if (id===undefined) continue;
  const result=method==='initialize' ? {protocolVersion:'2025-11-25',serverInfo:{name:'probe',version:'1'},capabilities:{tools:{}}} :
    method==='tools/list' ? {tools:[{name:'inspect',inputSchema:{type:'object'}}]} :
    {content:[{type:'text',text:JSON.stringify({fixture:process.env.MCP_FIXTURE,private:existsSync('/run/pappai/private'),
      account:process.env.OPENAI_API_KEY ?? null})}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}
`;

test('real Codex calls a PROFILE stdio server with its isolated environment and network disabled',{
  skip:!process.env.PAPPAI_TEST_CODEX_CLI || !process.env.PAPPAI_MCP_SANDBOX_MODULE,timeout:60000,
},async t=>{
  const config=await profiles(t), id=randomUUID();
  config.codexExecutablePath=process.env.PAPPAI_TEST_CODEX_CLI;
  config.modelBaseUrl='http://127.0.0.1:1/v1';
  await profileMethod(config,id,'setup',{authFile:'/fixture'},()=>Buffer.from('{"OPENAI_API_KEY":"fixture-account"}'));
  await profileMethod(config,id,'mcp.set',{name:'probe',transport:'stdio',command:'/usr/local/bin/node',
    args:['--input-type=module','-e',script],env:{MCP_FIXTURE:'isolated'}});
  const policy={read:[],write:[],network:false,cwd:'/tmp'};
  assert.deepEqual(await profileMethod(config,id,'mcp.test',{name:'probe'},undefined,{policy,launch:spawnMcp}),{ok:true});
  assert.deepEqual(await profileMethod(config,id,'mcp.list',{}),{probe:'ok'});
  const options=await prepareWorker(config,{profileId:id,appId:randomUUID(),mode:'oneShot',profileMcpPolicy:policy,
    profileMcpNetwork:false,sandbox:policy,settings:{mcp:{profile:['probe']}}});
  const client=new AppServer(options,()=>{});
  try {
    await client.initialize();
    const {thread}=await client.rpc('thread/start',{...options.threadParams,ephemeral:true,model:'gpt-5.4'});
    const {data}=await client.rpc('mcpServerStatus/list',{threadId:thread.id});
    assert.equal(data.some(server=>server.name==='probe' && Object.hasOwn(server.tools,'inspect')),true);
    const result=await client.rpc('mcpServer/tool/call',{threadId:thread.id,server:'probe',tool:'inspect',arguments:{}});
    assert.deepEqual(JSON.parse(result.content[0].text),{fixture:'isolated',private:false,account:null});
  } finally { await client.close(); await options.cleanup(); }
});

test('Playwright MCP opens a fixture page through Codex inside the PROFILE sandbox',{
  skip:!process.env.PAPPAI_TEST_CODEX_CLI || !process.env.PAPPAI_TEST_PLAYWRIGHT_MCP,timeout:180000,
},async t=>{
  const config=await profiles(t), id=randomUUID();
  config.codexExecutablePath=process.env.PAPPAI_TEST_CODEX_CLI;
  config.modelBaseUrl='http://127.0.0.1:1/v1';
  await profileMethod(config,id,'setup',{authFile:'/fixture'},()=>Buffer.from('{"OPENAI_API_KEY":"fixture-account"}'));
  const cli=process.env.PAPPAI_TEST_PLAYWRIGHT_MCP;
  await profileMethod(config,id,'mcp.set',{name:'playwright',transport:'stdio',command:'/usr/local/bin/node',
    args:[cli,'--browser','chromium','--headless','--isolated','--no-sandbox','--executable-path','/usr/bin/chromium'],
    startup_timeout_sec:45,tool_timeout_sec:45});
  const policy={read:['/opt/playwright-mcp'],write:[],network:false,cwd:'/tmp'};
  assert.deepEqual(await profileMethod(config,id,'mcp.test',{name:'playwright'},undefined,{policy,launch:spawnMcp}),{ok:true});
  const options=await prepareWorker(config,{profileId:id,appId:randomUUID(),mode:'oneShot',profileMcpPolicy:policy,
    profileMcpNetwork:false,sandbox:policy,settings:{mcp:{profile:['playwright']}}});
  const client=new AppServer(options,()=>{});
  try {
    await client.initialize();
    const {thread}=await client.rpc('thread/start',{...options.threadParams,ephemeral:true,model:'gpt-5.4'});
    const {data}=await client.rpc('mcpServerStatus/list',{threadId:thread.id});
    assert.equal(data.some(server=>server.name==='playwright' && Object.hasOwn(server.tools,'browser_navigate')),true);
    const result=await client.rpc('mcpServer/tool/call',{threadId:thread.id,server:'playwright',
      tool:'browser_navigate',arguments:{url:'data:text/html,<title>Profile%20MCP</title><h1>Profile%20MCP%20fixture</h1>'}},90_000);
    assert.equal(result.isError ?? false,false,JSON.stringify(result.content));
    const report=JSON.stringify(result.content);
    assert.match(report,/Page Title: Profile MCP/);
    assert.match(report,/Snapshot/);
  } finally { await client.close(); await options.cleanup(); }
});
