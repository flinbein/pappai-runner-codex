import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { resolveHttpMcp, mcpMethod } from '../src/http-mcp.mjs';

test('layers select only explicit servers. Network revocation removes HTTP and its credentials', async t=>{
  const root=process.platform==='linux'?'/run/pappai/private':tmpdir();
  await mkdir(root,{recursive:true,mode:0o700});
  const profilesDir=await mkdtemp(join(root,'mcp-fixture-'));
  t.after(()=>rm(profilesDir,{recursive:true,force:true}));
  const config={profilesDir};
  const profileId=randomUUID();
  const job={profileId,sandbox:{network:true},profileMcpNetwork:true,settings:{mcp:{profile:['tasks'],servers:{calendar:{url:'https://calendar.example.test/mcp'}}}}};
  let result=await mcpMethod(config,profileId,'mcp.set',{name:'tasks',url:'https://tasks.example.test/api',http_headers:{Authorization:'Bearer fixture-bearer'},startup_timeout_sec:15});
  assert.deepEqual(result,{});
  const listed=await mcpMethod(config,profileId,'mcp.list',{});
  assert.deepEqual(listed,{tasks:'untested'});
  await mcpMethod(config,profileId,'mcp.set',{name:'browser',transport:'stdio',command:'/usr/bin/node',args:['/workspace/cli.js'],env:{TOKEN:'fixture-only'}});
  assert.deepEqual(await mcpMethod(config,profileId,'mcp.list',{}),{browser:'untested',tasks:'untested'});
  await assert.rejects(mcpMethod(config,profileId,'mcp.get',{}),/unknown/i);
  await assert.rejects(mcpMethod(config,profileId,'mcp.set',{name:'tasks',url:'https://tasks.example.test',bearerFile:'/tmp/token'}),/settings/i);
  const resolved=await resolveHttpMcp(config,job);
  assert.match(resolved.configToml,/fixture-bearer/);
  assert.match(resolved.configToml,/startup_timeout_sec=15/);
  assert.match(resolved.requirementsToml,/calendar.example.test/);
  assert.ok(!resolved.requirementsToml.includes('fixture-bearer'));
  assert.deepEqual(await resolveHttpMcp(config,{...job,sandbox:{network:false}}),{configToml:'',requirementsToml:'[mcp_servers]\n'});
  assert.deepEqual(await resolveHttpMcp(config,{...job,sandbox:undefined}),{configToml:'',requirementsToml:'[mcp_servers]\n'});
  await assert.rejects(resolveHttpMcp(config,{...job,settings:{mcp:{profile:['tasks'],servers:{tasks:{url:'https://other.example.test'}}}}}),/duplicate/i);
  for (const profileMcpNetwork of [false, undefined, 'true']) {
    const localOnly = await resolveHttpMcp(config, {...job, sandbox:null, profileMcpNetwork});
    assert.match(localOnly.configToml,/calendar\.example\.test/);
    assert.doesNotMatch(JSON.stringify(localOnly),/tasks|fixture-bearer|Authorization/);
    const collision = await resolveHttpMcp(config, {...job, profileMcpNetwork,
      settings:{mcp:{profile:['tasks','unknown'], servers:{tasks:{url:'https://local.example.test'}}}}});
    assert.match(collision.configToml,/local\.example\.test/);
    assert.doesNotMatch(JSON.stringify(collision),/tasks\.example|fixture-bearer|Authorization/);
  }
  await mcpMethod(config,profileId,'mcp.set',{name:'tasks',url:'https://new.example.test/mcp'});
  assert.ok(!(await resolveHttpMcp(config,job)).configToml.includes('fixture-bearer'));
  await mcpMethod(config,profileId,'mcp.delete',{name:'tasks'});
  await assert.rejects(resolveHttpMcp(config,job),/unknown/i);
});

test('APP cannot pass stdio, http helper commands, credentials in urls, or unscoped local token sources', async ()=>{
  for (const settings of [{command:'tool'},{url:'https://user:pass@host/mcp'},{url:'http://example.test'},
    {url:'https://example.test',bearerFile:'/tmp/test'},{url:'https://example.test',http_headers_helper:'tool'}]) {
    await assert.rejects(resolveHttpMcp({}, {profileId:randomUUID(),sandbox:null,settings:{mcp:{servers:{fixture:settings}}}}));
  }
});

test('a nearer MCP hides the inherited name even when its owner denies network access', async t => {
  const root = process.platform === 'linux' ? '/run/pappai/private' : tmpdir();
  await mkdir(root,{recursive:true,mode:0o700});
  const profilesDir = await mkdtemp(join(root,'mcp-inheritance-'));
  t.after(() => rm(profilesDir,{recursive:true,force:true}));
  const config = {profilesDir};
  const child = randomUUID(), team = randomUUID(), parent = randomUUID();
  await mcpMethod(config,parent,'mcp.set',{name:'tasks',url:'https://public.example.test/mcp'});
  await mcpMethod(config,child,'mcp.set',{name:'tasks',url:'https://personal.example.test/mcp'});
  await mcpMethod(config,parent,'mcp.set',{name:'shared',url:'https://shared.example.test/mcp'});
  const job = {
    profileId:child,sandbox:{network:true},profileMcpNetwork:false,
    profileMcpChain:[{id:child,policy:{network:false}},{id:team,policy:{network:true}},{id:parent,policy:{network:true}}],
    settings:{mcp:{profile:['tasks','shared']}},
  };
  const resolved = await resolveHttpMcp(config,job);
  assert.match(resolved.configToml,/shared\.example\.test/);
  assert.doesNotMatch(resolved.configToml,/public\.example\.test|personal\.example\.test/);
  job.profileMcpChain[0].policy.network = true;
  assert.match((await resolveHttpMcp(config,job)).configToml,/personal\.example\.test/);
});
