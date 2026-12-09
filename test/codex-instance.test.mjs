import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once, EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { RunnerHost } from '../src/host.mjs'
import { InstanceQueue } from '../src/instance-queue.mjs'
import { instanceFeatures } from '../src/instance-features.mjs'
import { ModelControls } from '../src/model.mjs'
import { deleteSessionStorage, openInstanceQueue } from '../src/instance-storage.mjs'
import { appStorageKey, sessionStorageDirectory } from '../src/storage-keys.mjs'

const fixture=fileURLToPath(new URL('./fixtures/app-server.mjs',import.meta.url))

async function setup(t,settings,{measure=false,savedHistory,prepareIssue,reserveIssue,beforeReserve,holdHistory}={}) {
  const dir=await mkdtemp(join(tmpdir(),'codex-named-'))
  const log=join(dir,'native.jsonl')
  const historyGate=holdHistory ? join(dir,'history-gate') : undefined
  const events=new EventEmitter()
  const published=[]
  const diagnostics=[]
  const exits=[]
  const selectors=new Map()
  const models=new ModelControls(async()=>dir,async()=>['original','updated'].map(model=>({
    model,supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'medium'}],
  })),event=>published.push(event))
  const host=new RunnerHost({},async (_config,job)=>{
    if (prepareIssue) throw Error(prepareIssue)
    const cwd=job.sessionKey ? join(dir,job.sessionKey) : dir
    await mkdir(cwd,{recursive:true})
    const env={...(measure && {PAPPAI_TEST_SESSION_FILES:'1'}),...(historyGate && {PAPPAI_TEST_HISTORY_GATE:historyGate})}
    return {executable:process.execPath,args:[fixture,log],cwd,env,
      threadParams:{cwd},stateFile:join(cwd,'thread.json'),cleanup:async()=>{}}
  },(type,payload)=>{
    if (type==='appEvent') { published.push(payload); events.emit('published') }
    if (type==='instanceStderr') diagnostics.push(payload)
    if (type==='exit') exits.push(payload)
  },undefined,models,{
    openQueue:async()=>new InstanceQueue(join(dir,'queue.sqlite'),settings),
    readSavedHistory:savedHistory && ((appId,session,data,settings)=>savedHistory(join(dir,session),data,settings)),
    reserve:async()=>{if(reserveIssue) throw Error(reserveIssue); await beforeReserve?.(); return {}},
    replaceSelectors:async(session,change)=>{ if (change) selectors.set(session,change); else selectors.delete(session) },
    deleteSession:async name=>rm(join(dir,name),{recursive:true,force:true}),
    cwd:(_dir,path)=>path ?? '/workspace',
    pattern:({parameters})=>pattern=>typeof pattern==='string' ? pattern :
      pattern.select.slice(1).split('/').reduce((value,key)=>value[key],parameters),
  })
  t.after(async()=>{ await host.close(); await rm(dir,{recursive:true,force:true}) })
  const request=(operation,data={})=>host.instanceRequest(operation,{appId:'app',...data})
  const call=(method,data)=>request('call',{input:{id:randomUUID(),from:'caller',method,data,
    outputSchema:settings.features?.[method]?.schema?.output},deadline:Date.now()+5000})
  await request('configure',{instanceId:'binding',profileId:'profile',configuration:{settings,options:{}}})
  await request('resume')
  const wait=async(event,predicate)=>{
    const signal=AbortSignal.timeout(6000)
    for (;;) {
      const found=published.find(item=>item.event===event && predicate(item.data))
      if (found) return found.data
      await once(events,'published',{signal})
    }
  }
  const waitUntilSettled=async active=>{
    const deadline=Date.now()+6000
    for (;;) {
      const state=await request('state')
      if (state.active===active && state.slots.busy===active) return
      if (Date.now()>=deadline) throw Error('Agent workers did not settle')
      await new Promise(resolve=>setTimeout(resolve,10))
    }
  }
  return {call,request,wait,waitUntilSettled,selectors,diagnostics,exits,historyGate,
    log:async()=> (await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line))}
}

test('instance state reports concurrent turn slots and pending work without executor IDs',async t=>{
  const {call,request,wait}=await setup(t,{maxConcurrentTurns:1})
  assert.deepEqual(await request('state'),{
    active:0,slots:{busy:0,limit:1},queue:{pending:0,limit:100},restarting:false,
  })
  await call('agent.session.sendMessage',{session:'first',input:'hold'})
  await wait('agent.session.status.updated',data=>data.status==='working' && data.session==='first')
  await call('agent.session.sendMessage',{session:'second',input:'hello'})
  assert.deepEqual(await request('state'),{
    active:1,slots:{busy:1,limit:1},queue:{pending:1,limit:100},restarting:false,
  })
})

test('a reserved turn occupies a slot before its executor is ready',async t=>{
  const reserve=Promise.withResolvers(),release=Promise.withResolvers()
  const {call,request,wait}=await setup(t,{maxConcurrentTurns:1},{
    beforeReserve:()=>{ reserve.resolve(); return release.promise },
  })
  await call('agent.session.sendMessage',{session:'first',input:'hold'})
  try {
    await reserve.promise
    const snapshot=await request('state')
    assert.equal(snapshot.active,0)
    assert.deepEqual(snapshot.slots,{busy:1,limit:1})
  } finally { release.resolve() }
  await wait('agent.session.status.updated',data=>data.status==='working')
  assert.equal((await request('state')).active,1)
})

test('a live history worker counts as an executor without using a turn slot',async t=>{
  const {call,request,wait,waitUntilSettled,historyGate}=await setup(t,{}, {holdHistory:true})
  await call('agent.session.sendMessage',{session:'history',input:'hello'})
  await wait('agent.session.status.updated',data=>data.status==='idle')
  await waitUntilSettled(0)
  const pending=call('agent.session.getHistory',{session:'history'})
  pending.catch(()=>{})
  try {
    const deadline=Date.now()+3_000
    for (;;) {
      try { await readFile(historyGate+'.entered'); break }
      catch (error) { if (error.code!=='ENOENT' || Date.now()>deadline) throw error }
      await new Promise(resolve=>setTimeout(resolve,10))
    }
    const snapshot=await request('state')
    assert.equal(snapshot.active,1)
    assert.equal(snapshot.slots.busy,0)
  } finally { await writeFile(historyGate,'continue') }
  const {messages}=await pending
  assert.equal(messages.at(-1).text,'world')
  assert.equal((await request('state')).active,0)
})

test('executor setup failures reach the controller once, through the executor exit',async t=>{
  const settings={features:{build:{type:'method',version:'1'}},triggers:[{method:'build',run:{}}]}
  const {call,diagnostics,exits,waitUntilSettled}=await setup(t,settings,{prepareIssue:'Fixture could not start'})
  await assert.rejects(call('build','draft'),/Fixture could not start/)
  await waitUntilSettled(0)
  assert.deepEqual(exits.map(({appId,issue})=>({appId,issue})),[{appId:'app',issue:'Fixture could not start'}])
  assert.deepEqual(diagnostics,[])
})

test('executor reservation failures reach the instance diagnostic stream',async t=>{
  const settings={features:{build:{type:'method',version:'1'}},triggers:[{method:'build',run:{}}]}
  const {call,diagnostics,exits,waitUntilSettled}=await setup(t,settings,{reserveIssue:'Fixture could not reserve an executor'})
  await assert.rejects(call('build','draft'),/Fixture could not reserve an executor/)
  await waitUntilSettled(0)
  assert.deepEqual(exits,[])
  assert.deepEqual(diagnostics,[{appId:'app',instanceId:'binding',data:'Fixture could not reserve an executor\n'}])
})

test('default uses the same storage layout as other session names',()=>{
  const root=tmpdir()
  assert.equal(sessionStorageDirectory(root,'app','default'),join(root,appStorageKey('app'),'named',appStorageKey('default')))
})

test('the runner host ignores standalone dispatch from obsolete controllers',async t=>{
  let prepared=false
  const host=new RunnerHost({},async()=>{ prepared=true },()=>{})
  t.after(()=>host.close())
  host.receive({type:'dispatch',job:{id:'old',appId:'app',profileId:'profile',mode:'oneShot',settings:{}}})
  assert.equal(prepared,false)
})

test('named storage does not import an old APP thread',{skip:process.platform==='win32'},async t=>{
  const stateDir=await mkdtemp(join(tmpdir(),'codex-instance-storage-'))
  t.after(()=>rm(stateDir,{recursive:true,force:true}))
  const appId='app'
  const app=join(stateDir,appStorageKey(appId))
  await mkdir(app,{mode:0o700})
  const formerThread=join(app,'thread.json')
  await writeFile(formerThread,'former thread')
  const queue=await openInstanceQueue({stateDir},appId,{})
  try {
    assert.deepEqual(queue.sessions(),[])
    queue.ensure('default')
    assert.deepEqual(queue.sessions(),['default'])
    const named=sessionStorageDirectory(stateDir,appId,'default')
    assert.equal(named,join(app,'named',appStorageKey('default')))
    await mkdir(named,{recursive:true,mode:0o700})
    const currentThread=join(named,'thread.json')
    await writeFile(currentThread,'new thread')
    await deleteSessionStorage({stateDir},appId,'default')
    await assert.rejects(readFile(currentThread),{code:'ENOENT'})
    assert.equal(await readFile(formerThread,'utf8'),'former thread')
  } finally { queue.close() }
})

test('named chats expose model controls and return measured metadata after the worker exits',async t=>{
  const {call,wait,waitUntilSettled,log}=await setup(t,{model:'original',effort:'high'},{measure:true})
  for (const name of ['agent.model.get','agent.model.list','agent.model.set','agent.model.updated'])
    assert.ok(instanceFeatures[name])
  assert.deepEqual(await call('agent.model.get',{}),{model:'original',effort:'high'})
  assert.equal((await call('agent.model.list',{})).models.length,2)
  await call('agent.model.set',{model:'updated',effort:'medium'})
  await wait('agent.model.updated',data=>data.current.model==='updated')
  await call('agent.session.sendMessage',{session:'daily',input:'hello'})
  await wait('agent.session.status.updated',data=>data.status==='idle' && data.session==='daily')
  await waitUntilSettled(0)
  const measurement=await call('agent.session.get',{session:'daily'})
  assert.equal(measurement.startedAt,'2023-11-14T22:13:20.000Z')
  assert.equal(measurement.sizeBytes,100)
  const started=(await log()).find(entry=>entry.method==='turn/start')
  assert.equal(started.params.model,'updated')
  assert.equal(started.params.effort,'medium')
})

test('named chats run independently, accept event triggers, resume history and delete a session',async t=>{
  const {call,request,wait,waitUntilSettled,log}=await setup(t,{
    cwd:'/workspace',maxConcurrentTurns:2,
    triggers:[{events:'incoming',session:{from:'parameters',select:'/data/chat'}}],
  })
  assert.equal((await call('agent.session.sendMessage',{session:'alice',input:'hold'})).accepted,true)
  await wait('agent.session.status.updated',data=>data.status==='working' && data.session==='alice')
  await request('event',{input:{id:'event',from:'app',event:'incoming',data:{chat:'bob'}}})
  await wait('agent.session.status.updated',data=>data.status==='idle' && data.session==='bob')
  await waitUntilSettled(1)
  assert.deepEqual(await call('agent.session.list',{}),{sessions:['alice','bob']})
  assert.equal((await call('agent.session.status.get',{session:'alice'})).status,'working')
  const {messages}=await call('agent.session.getHistory',{session:'bob'})
  assert.equal(messages.at(-1).text,'world')
  assert.equal((await log()).filter(entry=>entry.method==='thread/start').length,2)
  assert.equal((await log()).filter(entry=>entry.method==='thread/resume').length,1)
  assert.deepEqual(await call('agent.session.delete',{session:'alice'}),{accepted:true})
  assert.deepEqual(await call('agent.session.list',{}),{sessions:['bob']})
})

test('named chat history uses the saved page without resuming an idle session',async t=>{
  const savedPage={messages:[{id:'saved',role:'assistant',text:'From the saved session'}],
    hasMoreBefore:false,hasMoreAfter:false}
  const {call,wait,waitUntilSettled,log}=await setup(t,{}, {savedHistory:async()=>savedPage})
  await call('agent.session.sendMessage',{session:'daily',input:'hello'})
  await wait('agent.session.status.updated',data=>data.status==='idle' && data.session==='daily')
  await waitUntilSettled(0)
  assert.deepEqual(await call('agent.session.getHistory',{session:'daily'}),savedPage)
  assert.equal((await log()).filter(entry=>entry.method==='thread/resume').length,0)
})

test('one-shot and session methods use different response paths',async t=>{
  const feature={type:'method',version:'1',schema:{output:{type:'integer'}}}
  const {call,log}=await setup(t,{features:{build:feature,send:feature},
    triggers:[{method:'build',run:{}},{method:'send',session:'work'}],
  })
  assert.equal(await call('build','draft'),7)
  assert.equal(await call('send',{tool:'respondToMethod',params:{result:11}}),11)
  await assert.rejects(call('send','forgot the tool'),/did not respond/)
  const starts=(await log()).filter(entry=>entry.method==='turn/start')
  assert.ok(starts[0].params.outputSchema)
  assert.equal(starts[1].params.outputSchema,undefined)
})

test('a session can replace its own subscriptions and keep them through restart',async t=>{
  const settings={subscriptions:{baseline:{events:'updated'}}}
  const {request,call,wait,waitUntilSettled,selectors,log}=await setup(t,settings)
  await call('agent.session.sendMessage',{session:'alice',input:'install-filters'})
  await wait('agent.session.status.updated',data=>data.status==='idle' && data.session==='alice')
  await waitUntilSettled(0)
  assert.deepEqual(selectors.get('alice'),{mine:'~'})
  await call('agent.session.sendMessage',{session:'bob',input:'hello'})
  await wait('agent.session.status.updated',data=>data.status==='idle' && data.session==='bob')
  await waitUntilSettled(0)
  await request('restart',{configuration:{settings,options:{}}})
  const event={id:'event',from:'~',event:'updated',data:123,
    subscriptionMatches:[JSON.stringify(['session','alice','mine'])]}
  await request('event',{input:event})
  await waitUntilSettled(0)
  const records=(await log()).filter(entry=>entry.method==='turn/start')
    .map(entry=>JSON.parse(entry.params.input[0].text)).filter(entry=>entry.event==='updated')
  assert.deepEqual(records.map(record=>record.subscriptionIds[0]).sort(),['baseline','mine'])
})

test('one-shot CLI methods wait for EOF and preserve final output on error',async t=>{
  const {request,log}=await setup(t,{
    features:{shell:{type:'method',version:'1',pipe:true}},
    triggers:[{method:'shell',run:{}}],
  })
  for (const [data,code] of [['success',0],['fail',1]]) {
    const id=randomUUID()
    await request('openPipe',{input:{id,from:'caller',method:'shell',streamMode:'pipe',data},deadline:Date.now()+5000})
    assert.deepEqual(await request('readPipe',{id}),{started:true,frames:[]})
    const bytes=Buffer.from('Привет')
    for (const part of [bytes.subarray(0,1),bytes.subarray(1)])
      await request('writePipe',{id,chunk:part.toString('base64')})
    await request('writePipe',{id})
    const frames=[]
    for (;;) {
      const batch=await request('readPipe',{id})
      frames.push(...batch.frames)
      if (batch.code!==undefined) { assert.equal(batch.code,code); break }
    }
    const asText=kind=>Buffer.concat(frames.filter(frame=>frame.kind===kind).map(frame=>Buffer.from(frame.data,'base64'))).toString()
    assert.equal(asText(1),JSON.stringify([data,'Привет'])+(code ? '' : '!'))
    assert.equal(Boolean(asText(2)),Boolean(code))
    await request('closePipe',{id})
  }
  assert.ok((await log()).filter(entry=>entry.method==='turn/start').every(entry=>!entry.params.outputSchema))
})
