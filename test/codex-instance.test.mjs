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

async function setup(t,settings,{measure=false,savedHistory,prepareIssue,reserveIssue,beforeReserve,holdHistory,existingSession}={}) {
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
  if (existingSession) {
    const queue=new InstanceQueue(join(dir,'queue.sqlite'),settings)
    queue.ensure(existingSession)
    queue.close()
  }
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
    pattern:({parameters})=>pattern=>{
      if (typeof pattern==='string') return pattern
      const value=pattern.select.slice(1).split('/').reduce((entry,key)=>entry?.[key],parameters)
      if (value===undefined) throw Error('Pattern selection unavailable')
      return value
    },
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
  const settings={features:{build:{type:'method',version:'1',schema:{output:true}}},triggers:[{method:'build',run:{}}]}
  const {call,diagnostics,exits,waitUntilSettled}=await setup(t,settings,{prepareIssue:'Fixture could not start'})
  await assert.rejects(call('build','draft'),/Fixture could not start/)
  await waitUntilSettled(0)
  assert.deepEqual(exits.map(({appId,issue})=>({appId,issue})),[{appId:'app',issue:'Fixture could not start'}])
  assert.deepEqual(diagnostics,[])
})

test('executor reservation failures reach the instance diagnostic stream',async t=>{
  const settings={features:{build:{type:'method',version:'1',schema:{output:true}}},triggers:[{method:'build',run:{}}]}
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

test('named sessions keep their own model settings through restart and take APP defaults at creation',async t=>{
  const settings={model:'original',effort:'high',triggers:[{events:'incoming',session:'events'}]}
  const {call,request,wait,waitUntilSettled,log}=await setup(t,settings,{existingSession:'legacy'})
  const get=session=>call('agent.session.model.get',{session})
  const set=(session,pair)=>call('agent.session.model.set',{session,...pair})
  const original={model:'original',effort:'high'}
  const updated={model:'updated',effort:'medium'}
  assert.deepEqual(await get('legacy'),{model:null,effort:null})
  await assert.rejects(get('missing'),/does not exist/)
  await call('agent.session.sendMessage',{session:'chat',input:'first'})
  assert.deepEqual(await get('chat'),original)
  await call('agent.model.set',updated)
  await request('event',{input:{id:'event',from:'app',event:'incoming',data:{}}})
  assert.deepEqual(await get('events'),updated)
  assert.deepEqual(await get('chat'),original)
  assert.deepEqual(await get('legacy'),{model:null,effort:null})
  await wait('agent.session.status.updated',data=>data.status==='idle' && data.session==='chat')
  await wait('agent.session.status.updated',data=>data.status==='idle' && data.session==='events')
  await waitUntilSettled(0)
  await assert.rejects(set('chat',{effort:'unsupported'}),/unavailable/)
  assert.deepEqual(await get('chat'),original)
  assert.deepEqual(await set('legacy',updated),updated)
  assert.deepEqual(await set('chat',{effort:'medium'}),{...original,effort:'medium'})
  const change=await wait('agent.session.model.updated',data=>data.session==='chat')
  assert.deepEqual(change,{session:'chat',previous:original,current:{...original,effort:'medium'},changed:['effort']})
  await request('stop')
  await request('configure',{instanceId:'binding',profileId:'profile',configuration:{settings,options:{}}})
  await request('resume')
  assert.deepEqual(await get('chat'),{...original,effort:'medium'})
  assert.deepEqual(await get('legacy'),updated)
  await call('agent.session.sendMessage',{session:'chat',input:'next'})
  await waitUntilSettled(0)
  const turns=(await log()).filter(entry=>entry.method==='turn/start')
  assert.equal(turns.length,3)
  assert.deepEqual(turns.map(({params})=>[params.model,params.effort]).sort(),
    [['original','high'],['original','medium'],['updated','medium']])
  await call('agent.session.clear',{session:'chat'})
  assert.deepEqual(await get('chat'),{...original,effort:'medium'})
  await call('agent.session.delete',{session:'chat'})
  await call('agent.session.sendMessage',{session:'chat',input:'recreated'})
  assert.deepEqual(await get('chat'),updated)
})

test('model Patterns use the first work item unless an APP default overrides the field',async t=>{
  const {call,request}=await setup(t,{
    model:{from:'parameters',select:'/data/model'},
    effort:'high',
    triggers:[{events:'incoming',session:'events'}],
  })
  assert.deepEqual(await call('agent.model.get',{}),{model:null,effort:'high'})
  await request('event',{input:{id:'event',from:'app',event:'incoming',data:{model:'original'}}})
  const get=session=>call('agent.session.model.get',{session})
  assert.deepEqual(await get('events'),{model:'original',effort:'high'})
  await call('agent.model.set',{model:'updated',effort:'medium'})
  await call('agent.session.sendMessage',{session:'chat',input:'first'})
  assert.deepEqual(await get('chat'),{model:'updated',effort:'medium'})
  assert.deepEqual(await get('events'),{model:'original',effort:'high'})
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

test('one-shot methods receive the raw input and use the schema without opening a named session',async t=>{
  const feature={type:'method',version:'1',schema:{output:{type:'integer'}}}
  const {call,log}=await setup(t,{features:{build:feature},triggers:[{method:'build',run:{}}],
  })
  assert.equal(await call('build',{draft:true}),7)
  await assert.rejects(call('build','invalid'),/does not match the output schema/)
  assert.deepEqual(await call('agent.session.list',{}),{sessions:[]})
  const entries=await log()
  const starts=entries.filter(entry=>entry.method==='turn/start')
  assert.ok(starts[0].params.outputSchema)
  assert.deepEqual(JSON.parse(starts[0].params.input[0].text),{draft:true})
  const tools=entries.find(entry=>entry.method==='thread/start').params.dynamicTools.map(tool=>tool.name)
  assert.ok(tools.includes('pappai_call'))
  assert.ok(!tools.includes('sessionSubscriptions'))
  assert.ok(!tools.includes('respondToMethod'))
})

test('a session can read its own saved subscriptions and receives only their instructions on events',async t=>{
  const settings={subscriptions:{baseline:{events:'updated'}}}
  const {request,call,wait,waitUntilSettled,selectors,log}=await setup(t,settings)
  const tool=async (session,subscriptionRequest)=>{
    await call('agent.session.sendMessage',{session,input:'subscription-tool:'+JSON.stringify(subscriptionRequest)})
    await waitUntilSettled(0)
    const result=(await log()).filter(entry=>Object.hasOwn(entry,'toolResult')).at(-1)?.toolResult
    return result?.success ? JSON.parse(result.contentItems[0].text) : undefined
  }
  const subscription={node:'~',events:'updated',description:'D'.repeat(4096),instruction:'🚀'.repeat(128)}
  assert.deepEqual(await tool('alice',{operation:'create',name:'mine',subscription}),{created:true})
  assert.deepEqual(selectors.get('alice'),{mine:'~'})
  assert.equal(await tool('alice',{operation:'create',name:'mine',subscription:{events:'other'}}),undefined)
  assert.equal(await tool('alice',{operation:'create',name:'long',subscription:{...subscription,instruction:subscription.instruction+'x'}}),undefined)
  assert.equal(await tool('alice',{operation:'create',name:'long',subscription:{...subscription,description:subscription.description+'x'}}),undefined)
  await call('agent.session.sendMessage',{session:'bob',input:'hello'})
  await wait('agent.session.status.updated',data=>data.status==='idle' && data.session==='bob')
  await waitUntilSettled(0)
  await request('restart',{configuration:{settings,options:{}}})
  await call('agent.session.clear',{session:'alice'})
  await wait('agent.session.cleared',data=>data.session==='alice')
  assert.deepEqual(await tool('alice',{operation:'get',name:'mine'}),subscription)
  assert.deepEqual(await tool('alice',{operation:'list'}),{names:['mine']})
  assert.equal(await tool('bob',{operation:'get',name:'mine'}),null)
  const event={id:'event',from:'~',event:'updated',data:{reasons:{mine:'sender-controlled text'}},
    subscriptionMatches:[JSON.stringify(['session','alice','mine'])]}
  await request('event',{input:event})
  await waitUntilSettled(0)
  const records=(await log()).filter(entry=>entry.method==='turn/start')
    .map(entry=>JSON.parse(entry.params.input[0].text)).filter(entry=>entry.events?.[0]?.event==='updated')
  assert.equal(records.length,2)
  assert.ok(records.every(record=>record.events[0].data.reasons.mine==='sender-controlled text'))
  assert.ok(records.some(record=>record.subscriptionReasons.mine===subscription.instruction && record.events[0].subscriptionIds[0]==='mine'))
  assert.ok(records.some(record=>Object.keys(record.subscriptionReasons).length===0 && record.events[0].subscriptionIds.length===0))
  assert.ok(records.every(record=>!JSON.stringify(record).includes(subscription.description)))
  assert.deepEqual(await tool('alice',{operation:'remove',name:'mine'}),{removed:true})
  assert.deepEqual(await tool('alice',{operation:'create',name:'mine',subscription:{events:'updated',instruction:''}}),{created:true})
})

test('removing a subscription prunes pending reasons and retains independent manifest and active work',()=>{
  const queue=new InstanceQueue(':memory:',{})
  try {
    const enqueue=(id,reasons,manifestRoute=false)=>queue.enqueue({id,session:'main',
      item:{event:'updated',reasons,manifestRoute}})
    enqueue('active',{first:'keep'})
    assert.equal(queue.next().id,'active')
    enqueue('multiple',{first:'remove',second:''})
    enqueue('only-first',{first:null})
    enqueue('trigger',{first:'remove'},true)
    enqueue('both',{first:null,second:null})
    queue.setSubscriptions('main',{second:{events:'updated'}},'first')
    assert.deepEqual(queue.subscriptions(),[['main',{second:{events:'updated'}}]])
    assert.deepEqual(queue.state(),{active:1,ids:['active'],queued:3,restarting:false})
    queue.finish('active')
    assert.deepEqual(queue.next().item.reasons,{second:''})
    queue.finish('multiple')
    queue.setSubscriptions('main',{},'second')
    assert.equal(queue.state().queued,1)
    assert.deepEqual(queue.next().item.reasons,{})
  } finally { queue.close() }
})

test('queued Telegram messages batch while edits and deletes target individual messages',async t=>{
  const key={from:'parameters',select:'/data/messageId'}
  const {request,call,wait,waitUntilSettled,log}=await setup(t,{maxConcurrentTurns:1,triggers:[
    {events:'created',session:'topic',batch:{key:'telegram'},track:{key,absent:'enqueue'}},
    {events:'edited',track:{key,processing:'steer'}},
    {events:'deleted',track:{key,pending:'remove',processing:'steer'}},
  ]})
  const event=(name,messageId)=>request('event',{input:{id:randomUUID(),from:'telegram',event:name,data:{messageId,hold:true}}})
  const payloads=async method=>(await log()).filter(entry=>entry.method===method).map(entry=>JSON.parse(entry.params.input[0].text))
  await call('agent.session.sendMessage',{session:'blocker',input:'hold'})
  await wait('agent.session.status.updated',data=>data.status==='working' && data.session==='blocker')
  for (const messageId of [1,2,3]) await event('created',messageId)
  await event('edited',1)
  await event('deleted',3)
  assert.equal((await request('state')).queue.pending,2)
  await call('agent.session.interrupt',{session:'blocker'})
  await wait('agent.session.status.updated',data=>data.status==='working' && data.session==='topic')
  await event('edited',2)
  await event('deleted',1)
  await event('edited',3)
  const deadline=AbortSignal.timeout(4000)
  while ((await payloads('turn/steer')).length<2) {
    deadline.throwIfAborted()
    await new Promise(resolve=>setTimeout(resolve,10))
  }
  const batch=(await payloads('turn/start')).find(payload=>payload.events)
  assert.deepEqual(batch.events.map(event=>[event.event,event.data.messageId]),[['created',1],['created',2]])
  assert.deepEqual(batch.subscriptionReasons,{})
  assert.deepEqual((await payloads('turn/steer')).map(payload=>[payload.events[0].event,payload.events[0].data.messageId]),
    [['edited',2],['deleted',1]])
  await call('agent.session.interrupt',{session:'topic'})
  await waitUntilSettled(0)
  await event('edited',2)
  await event('deleted',1)
  assert.equal((await request('state')).queue.pending,0)
  assert.equal((await payloads('turn/steer')).length,2)
})
