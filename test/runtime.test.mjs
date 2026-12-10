import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import Ajv from 'ajv'

const fixture = fileURLToPath(new URL('./fixtures/app-server.mjs',import.meta.url))
const profileId = '48b1e80b-4187-43f1-8c86-ab6fe46bed82'
const makeJob = (id,fields={}) => ({id,appId:'app',profileId,from:'caller',method:'agent.execute',
  data:'hello',settings:{},mode:'oneShot',...fields})

async function harness(t,prepareSpec,makeModelControls) {
  const { Worker } = await import('../src/host.mjs')
  const dir = await mkdtemp(join(tmpdir(),'codex-runner-'))
  const stateFile = join(dir,'thread.json'), log = join(dir,'log.jsonl')
  const prepare = prepareSpec ? () => prepareSpec(dir,stateFile) : async () => ({
    executable:process.execPath, args:[fixture,log], cwd:dir, env:{}, threadParams:{cwd:dir},
    stateFile, async cleanup() {},
  })
  const hosts = []
  const start = () => {
    const messages = [], events = new EventEmitter()
    const models=makeModelControls?.(dir,data=>messages.push({type:'appEvent',payload:data}))
    const workers=new Map()
    const emit=(type,payload)=>{messages.push({type,payload}); events.emit('update')}
    const host={
      receive({type,job,id,item,requestId,response,notification}) {
        if(type==='dispatch'){
          const worker=new Worker(job,emit,undefined,models)
          workers.set(job.id,worker)
          worker.done=worker.run({},prepare).finally(()=>workers.delete(job.id))
          return
        }
        const worker=workers.get(id)
        if(!worker)return
        if(type==='stop') worker.stop()
        if(type==='deliver') worker.deliver(item)
        if(type==='response') worker.respond(requestId,response)
        if(notification?.cancelled) worker.cancel(notification.cancelled)
        if(notification?.interrupt) void worker.interrupt(notification.interrupt)
        if(notification?.chat) void worker.query(notification.chat)
        if(notification?.steer) void worker.steer(notification.steer,notification.expectedWorkId)
      },
      async close(){
        const active=[...workers.values()]
        for(const worker of active)worker.stop()
        await Promise.all(active.map(worker=>worker.done))
      },
    }
    hosts.push(host)
    const wait = async (type,id,matches=payload=>payload.id===id) => {
      const signal = AbortSignal.timeout(prepareSpec ? 30_000 : 5000)
      for (;;) {
        const found = messages.find(message => message.type === type && matches(message.payload))
        if (found) return found.payload
        const exit = messages.find(message => message.type === 'exit' && message.payload.id === id)
        if (exit) throw Error('Worker exited while waiting for ' + type + ': ' + JSON.stringify(exit.payload))
        await once(events,'update',{signal})
      }
    }
    return {host,wait,messages,models}
  }
  t.after(async () => {
    await Promise.all(hosts.map(host => host.close()))
    await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100})
  })
  return {start, stateFile, log:async () => (await readFile(log,'utf8')).trim().split('\n').map(line => JSON.parse(line))}
}

test('oneShot sends a single ephemeral typed turn and returns the validated value',async t => {
  const h = await harness(t), {host,wait} = h.start()
  host.receive({type:'dispatch', job:makeJob('x',{outputSchema:{type:'integer'}})})
  assert.equal((await wait('reply','x')).result,7)
  await wait('exit','x')
  const log = await h.log()
  assert.equal(log.find(entry => entry.method === 'thread/start').params.ephemeral,true)
  const turn = log.find(entry => entry.method === 'turn/start').params
  assert.deepEqual(turn.outputSchema.properties.result,{type:'integer'})
  assert.deepEqual(JSON.parse(turn.input[0].text),{from:'caller',method:'agent.execute',data:'hello'})
  await assert.rejects(readFile(h.stateFile),{code:'ENOENT'})
})

test('persistent delivery honours holdFirst and resumes the APP thread across hosts',async t => {
  const h=await harness(t), first=h.start()
  first.host.receive({type:'dispatch',job:makeJob('a',{mode:'persistent',holdFirst:true,settings:{cwd:'/workspace'}})})
  await first.wait('started','a')
  assert.equal((await h.log()).some(e => e.method === 'turn/start'),false)
  first.host.receive({type:'deliver',id:'a',item:{id:'a',from:'source',event:'changed',subscription:'mine',data:1}})
  await first.wait('written','a')
  assert.equal(first.messages.some(e => e.type === 'reply'),false)
  first.host.receive({type:'deliver',id:'a',item:{id:'b',method:'chat',from:'user',data:2}})
  assert.equal((await first.wait('reply','b')).result,'reply-2')
  await first.host.close()
  const next=h.start()
  next.host.receive({type:'dispatch',job:makeJob('c',{mode:'persistent',settings:{cwd:'/workspace'}})})
  assert.equal((await next.wait('reply','c')).result,'reply-hello')
  const log=await h.log()
  assert.equal(log.filter(e => e.method === 'thread/start').length,1)
  for (const method of ['thread/start','thread/resume']) {
    const instructions = log.find(e => e.method === method).params.developerInstructions
    assert.ok(instructions.includes('$.session.message'))
    assert.ok(instructions.includes('data.sender'))
    assert.match(instructions,/exec_command/)
    assert.match(instructions,/initial working directory is "\/workspace"/)
  }
  assert.equal(log.find(e => e.method === 'thread/resume').params.threadId,log.find(e => e.accepted).accepted)
  assert.deepEqual(JSON.parse(log.find(e => e.method === 'turn/start').params.input[0].text),
    {from:'source',event:'changed',subscription:'mine',data:1,messageId:'a'})
})

test('model failures, missing final content and malformed or mismatched JSON never succeed',async t => {
  const h=await harness(t), {host,wait}=h.start()
  for (const data of ['failed','empty','invalid','malformed']) {
    host.receive({type:'dispatch',job:makeJob(data,{data,outputSchema:{type:'integer'}})})
    assert.ok((await wait('reply',data)).error)
    await wait('exit',data)
  }
})

test('unexpected subprocess loss and a lifetime exceeded release the assigned worker',async t => {
  const h=await harness(t), {host,wait}=h.start()
  host.receive({type:'dispatch',job:makeJob('exit',{data:'exit'})})
  assert.ok((await wait('exit','exit')).issue)
  host.receive({type:'dispatch',job:makeJob('timeout',{data:'hold',maxLifetimeMs:250})})
  assert.match((await wait('exit','timeout')).issue,/lifetime/i)
})

test('an open persistent turn can be cancelled without replying or losing subsequent work',async t => {
  const h=await harness(t), {host,wait,messages}=h.start()
  host.receive({type:'dispatch',job:makeJob('cancel',{mode:'persistent',data:'hold'})})
  await wait('started','cancel')
  host.receive({type:'notify',id:'cancel',notification:{cancelled:'cancel'}})
  await wait('written','cancel')
  assert.equal(messages.some(e => e.type === 'reply'),false)
  host.receive({type:'deliver',id:'cancel',item:{id:'next',from:'caller',method:'chat',data:'continued'}})
  assert.equal((await wait('reply','next')).result,'reply-continued')
})

test('pappai tool calls use the assigned worker identity and expose the controller response',async t => {
  const h=await harness(t), {host,wait,messages}=h.start()
  host.receive({type:'dispatch',job:makeJob('tools',{data:'tool'})})
  await wait('started','tools')
  const signal=AbortSignal.timeout(3000)
  while (!messages.some(e => e.type === 'request')) {
    signal.throwIfAborted()
    await new Promise(resolve => setTimeout(resolve,10))
  }
  const {payload}=messages.find(e => e.type === 'request')
  assert.deepEqual({appId:payload.appId,workerId:payload.workerId,method:payload.method,params:payload.params},
    {appId:'app',workerId:'tools',method:'call',params:{node:'target',method:'read',data:1}})
  host.receive({type:'response',id:'tools',requestId:payload.id,response:{result:'permitted'}})
  assert.equal((await wait('reply','tools')).result,'"permitted"')
})

test('imagegen exposes the save tool only for the selected executor',async t => {
  const h=await harness(t), {host,wait}=h.start()
  for (const [id,fields,enabled] of [
    ['persistent',{mode:'persistent',settings:{imagegen:true}},true],
    ['method',{settings:{methods:{'agent.execute':{imagegen:true},other:{imagegen:false}}}},true],
    ['event',{method:undefined,event:'test',settings:{events:{imagegen:true}}},true],
    ['sibling',{settings:{methods:{'agent.execute':{},other:{imagegen:true}},events:{imagegen:true}}},false],
    ['default',{},false],
  ]) {
    host.receive({type:'dispatch',job:makeJob(id,{holdFirst:true,...fields})})
    await wait('started',id)
    const launch=(await h.log()).filter(entry=>entry.method==='thread/start').at(-1).params
    assert.equal(launch.dynamicTools.some(tool=>tool.name==='save_generated_image'),enabled,id)
    assert.equal(launch.developerInstructions?.includes('one JavaScript block') ?? false,enabled,id)
    host.receive({type:'stop',id})
    await wait('exit',id)
  }
})

test('save_generated_image accepts only a successful native generation from its executor',async t => {
  const h=await harness(t), {host,wait,messages}=h.start()
  const savedPath='/state/codex/generated_images/thread/image.png'
  const destination='/workspace/image.png'
  const params={savedPath,destination}
  const tool='save_generated_image'
  for (const [id,generated,enabled,requestParams=params] of [
    ['unregistered',undefined,true],
    ['foreign-thread',{savedPath,foreignThread:true},true],
    ['foreign-turn',{savedPath,foreignTurn:true},true],
    ['failed-image',{savedPath,failure:{message:'failure'}},true],
    ['model-source',{savedPath},true,{...params,sourceDirectory:'/override'}],
    ['disabled',{savedPath},false],
  ]) {
    host.receive({type:'dispatch',job:makeJob(id,{settings:{methods:{'agent.execute':{imagegen:enabled}}},
      data:{tool,params:requestParams,generated}})})
    assert.equal((await wait('reply',id)).result,'tool rejected',id)
    await wait('exit',id)
    assert.equal(messages.some(message=>message.type==='request' && message.payload.workerId===id),false,id)
  }
  host.receive({type:'dispatch',job:makeJob('owned',{settings:{methods:{'agent.execute':{imagegen:true}}},
    data:{tool,params,generated:{savedPath}}})})
  const request=await wait('request','owned',payload=>payload.workerId==='owned')
  assert.equal(request.method,'files.saveGeneratedImage')
  assert.deepEqual(request.params,{...params,sourceDirectory:join(dirname(h.stateFile),'generated_images')})
  host.receive({type:'response',id:'owned',requestId:request.id,
    response:{result:{path:destination,ignored:'PRIVATE_IMAGE_BASE64'}}})
  assert.deepEqual(JSON.parse((await wait('reply','owned')).result),{path:destination})
})

test('external ChatGPT tokens are installed and refreshed through the assigned profile',async t => {
  let refreshed
  const h=await harness(t,async (dir,stateFile) => ({
    executable:process.execPath,args:[fixture,join(dir,'log.jsonl')],env:{},cwd:dir,stateFile,threadParams:{},
    sessionAuth:{
      async getTokens() { return {type:'chatgptAuthTokens',accessToken:'initial',chatgptAccountId:'work'} },
      async refreshTokens(params) { refreshed=params; return {accessToken:'refreshed',chatgptAccountId:'work'} },
    },async cleanup() {},
  }))
  const {host,wait}=h.start()
  host.receive({type:'dispatch',job:makeJob('login')})
  assert.equal((await wait('reply','login')).result,'reply-hello')
  assert.deepEqual(refreshed,{reason:'unauthorized',previousAccountId:'work'})
})

test('persistent getHistory reads a native page, exposing only user and final assistant text',async t => {
  const h=await harness(t), {host,wait}=h.start()
  host.receive({type:'dispatch',job:makeJob('first',{mode:'persistent'})})
  await wait('written','first')
  host.receive({type:'deliver',id:'first',item:{id:'history',from:'caller',method:'agent.getHistory',data:{limit:4}}})
  assert.deepEqual((await wait('reply','history')).result,{messages:[
    {id:'codex:["turn","u"]',role:'user',text:'hello',sender:'caller'},
    {id:'codex:["turn","a"]',role:'assistant',text:'world'},
  ],hasMoreBefore:false,hasMoreAfter:false})
  assert.equal((await h.log()).filter(entry => entry.method === 'turn/start').length,1)
})

test('busy chat reads see accepted inputs, and only the active sender can steer the same turn',async t => {
  const h=await harness(t), {host,wait,messages}=h.start()
  const chat=(id,sender,input)=>({id,method:undefined,event:'$.session.message',from:'app',data:{sender,input}})
  host.receive({type:'dispatch',job:makeJob('work',{...chat('work','caller','hold'),mode:'persistent'})})
  assert.equal((await wait('started','work')).chatControls,true)
  const notify=notification=>host.receive({type:'notify',id:'work',notification})
  const query=async(id,method,data={})=>{
    notify({chat:{id,method,data,from:'reader'}})
    return (await wait('reply',id)).result
  }
  for (const [id,sender,work,result] of [['other','else','work',false],['stale','caller','old',false],['mine','caller','work',true]]) {
    notify({steer:chat(id,sender,id),expectedWorkId:work})
    assert.equal((await wait('steered',id)).result,result)
  }
  assert.deepEqual(await query('status','agent.status.get'),{status:'working',sender:'caller'})
  const page=await query('history','agent.getHistory',{limit:2})
  assert.deepEqual(page,{messages:[{id:'work',role:'user',text:'hold',sender:'caller'},
    {id:'mine',role:'user',text:'mine',sender:'caller'}],hasMoreBefore:false,hasMoreAfter:false})
  notify({interrupt:'stop'})
  await wait('written','work')
  assert.deepEqual(await query('idle','agent.status.get'),{status:'idle'})
  assert.deepEqual(messages.filter(m=>m.payload.params?.event==='agent.status.updated').map(m=>m.payload.params.data),
    [{status:'working',sender:'caller'},{status:'idle'}])
  assert.ok(messages.some(m=>m.payload.params?.event==='agent.historyChanged'))
  assert.equal((await h.log()).filter(e=>e.method==='turn/start').length,1)
})

test('direct interrupt acknowledges the actual running turn without scheduling another model turn',async t => {
  const h=await harness(t), {host,wait}=h.start()
  host.receive({type:'dispatch',job:makeJob('busy',{mode:'persistent',data:'hold'})})
  await wait('started','busy')
  host.receive({type:'notify',id:'busy',notification:{interrupt:'control'}})
  assert.deepEqual((await wait('reply','control')).result,{interrupted:true})
  assert.match((await wait('reply','busy')).error.message,/interrupted/)
  await wait('written','busy')
  host.receive({type:'notify',id:'busy',notification:{interrupt:'idle'}})
  assert.match((await wait('reply','idle')).error.message,/No active Codex turn/)
  assert.equal((await h.log()).filter(entry => entry.method === 'turn/start').length,1)
})

test('model edits affect only future turns and survive session clear and runner restart',async t => {
  const { ModelControls } = await import('../src/model.mjs')
  const catalog=[
    {model:'first-model',displayName:'First',supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'},
    {model:'second-model',displayName:'Second',supportedReasoningEfforts:[{reasoningEffort:'low'}],defaultReasoningEffort:'low'},
  ]
  const h=await harness(t,undefined,(dir,emit)=>new ModelControls(()=>dir,async()=>catalog,emit))
  const initial={model:'first-model',effort:'high'}
  const updated={model:'second-model',effort:'low'}
  const first=h.start()
  const chat=(id,input)=>({id,method:undefined,event:'$.session.message',from:'app',data:{sender:'caller',input}})
  const job=makeJob('model-start',{...chat('model-start','hold'),mode:'persistent',settings:initial})
  first.host.receive({type:'dispatch',job})
  await first.wait('started',job.id)
  await first.wait('request',job.id,payload=>payload.params?.event==='agent.historyChanged')
  const notify=notification=>first.host.receive({type:'notify',id:job.id,notification})
  notify({steer:chat('before-edit','first steer'),expectedWorkId:job.id})
  assert.equal((await first.wait('steered','before-edit')).result,true)
  const call=(method,data)=>first.models.call('app','agent.model.'+method,data,initial)
  assert.deepEqual(await call('get',{}),initial)
  assert.deepEqual(await call('list',{}),{models:[
    {id:'first-model',name:'First',efforts:['high'],defaultEffort:'high'},
    {id:'second-model',name:'Second',efforts:['low'],defaultEffort:'low'},
  ]})
  await assert.rejects(call('set',{}),/Invalid model method arguments/)
  await assert.rejects(call('set',{model:updated.model}),/send both/i)
  assert.deepEqual(await call('get',{}),initial)
  assert.deepEqual(await call('set',updated),updated)
  assert.deepEqual(await call('set',updated),updated)
  assert.deepEqual(first.messages.filter(m=>m.type==='appEvent').map(m=>m.payload),[
    {appId:'app',event:'agent.model.updated',data:{previous:initial,current:updated,changed:['model','effort']}},
  ])
  notify({steer:chat('after-edit','second steer'),expectedWorkId:job.id})
  assert.equal((await first.wait('steered','after-edit')).result,true)
  notify({interrupt:'model-interrupt'})
  await first.wait('written',job.id)
  first.host.receive({type:'deliver',id:job.id,item:chat('model-next','second turn')})
  await first.wait('written','model-next')
  notify({chat:{id:'model-clear',method:'agent.session.clear',data:{}}})
  assert.deepEqual((await first.wait('reply','model-clear')).result,{accepted:true})
  first.host.receive({type:'deliver',id:job.id,item:chat('model-cleared','after reset')})
  await first.wait('written','model-cleared')
  await first.host.close()
  const next=h.start()
  assert.deepEqual(await next.models.call('app','agent.model.get',{},initial),updated)
  assert.deepEqual(await next.models.call('another-app','agent.model.get',{},{}),{model:null,effort:null})
  assert.deepEqual(await next.models.call('another-app','agent.model.set',{model:'second-model'}),
    {model:'second-model',effort:null})
  assert.deepEqual(next.models.snapshot('another-app',{}),updated)
  next.host.receive({type:'dispatch',job:{...job,...chat('model-resume','after restart')}})
  await next.wait('written','model-resume')
  const log=await h.log()
  assert.deepEqual(log.filter(e=>e.method==='turn/start').map(({params:{model,effort}})=>({model,effort})),
    [initial,updated,updated,updated])
  assert.deepEqual(log.filter(e=>e.method==='thread/start' || e.method==='thread/resume')
    .map(({params})=>[params.model,params.config.model_reasoning_effort]),
    [['first-model','high'],['second-model','low'],['second-model','low']])
  for (const {params} of log.filter(e=>e.method==='turn/steer')) {
    assert.equal(params.model,undefined)
    assert.equal(params.effort,undefined)
  }
})

test('real Codex sends structured output format and restores a previous turn to the provider',
  {skip:!process.env.PAPPAI_TEST_CODEX_CLI},async t => {
    const requests=[]
    const holding=Promise.withResolvers(), release=Promise.withResolvers()
    t.after(()=>release.resolve())
    const http=createServer(async (req,res) => {
      if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer offline-profile') return res.writeHead(401).end()
      const bytes=[]
      for await (const chunk of req) bytes.push(chunk)
      const body=JSON.parse(Buffer.concat(bytes))
      requests.push(body)
      if (requests.length === 3) { holding.resolve(); await release.promise }
      const id='resp_' + requests.length
      const text=body.text?.format?.type === 'json_schema' ? '{"result":7}' : 'Fixture says hello.'
      const item={type:'message',id:'msg_' + requests.length,role:'assistant',status:'completed',
        content:[{type:'output_text',text,annotations:[]}]}
      const events=[{type:'response.created',response:{id}},{type:'response.output_item.done',output_index:0,item},
        {type:'response.completed',response:{id,usage:{input_tokens:2,output_tokens:2,total_tokens:4}}}]
      res.writeHead(200,{'content-type':'text/event-stream'})
      res.end(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
    })
    http.listen(0,'127.0.0.1')
    await once(http,'listening')
    t.after(() => { http.closeAllConnections(); http.close() })
    const h=await harness(t,async (dir,stateFile) => {
      const home=join(dir,'codex'), work=join(dir,'work')
      await mkdir(home,{recursive:true})
      await mkdir(work,{recursive:true})
      await writeFile(join(home,'auth.json'),JSON.stringify({OPENAI_API_KEY:'offline-profile'}))
      await writeFile(join(home,'config.toml'),[
        'model="gpt-5.4"', 'model_provider="fixture"', 'cli_auth_credentials_store="file"',
        '[model_providers.fixture]', 'name="fixture"', 'wire_api="responses"', 'requires_openai_auth=true',
        'supports_websockets=false', 'base_url="http://127.0.0.1:' + http.address().port + '/v1"','',
      ].join('\n'))
      const env={HOME:dir,USERPROFILE:dir,APPDATA:dir,LOCALAPPDATA:dir,CODEX_HOME:home,TEMP:dir,TMP:dir}
      if (process.platform === 'win32') env.SystemRoot=process.env.SystemRoot
      return {executable:process.env.PAPPAI_TEST_CODEX_CLI,args:['app-server','--listen','stdio://'],cwd:work,env,
        threadParams:{cwd:work,sandbox:'read-only',approvalPolicy:'never'},stateFile,async cleanup() {}}
    })
    const first=h.start()
    first.host.receive({type:'dispatch',job:makeJob('first',{mode:'persistent',data:'PRIVATE-HISTORY-MARKER',outputSchema:{type:'integer'}})})
    assert.equal((await first.wait('reply','first')).result,7)
    const page=async (worker,id,callId='read')=>{
      worker.host.receive({type:'notify',id,notification:{chat:{id:callId,method:'agent.getHistory',data:{}}}})
      const response=await worker.wait('reply',callId)
      assert.ifError(response.error && Error(response.error.message))
      return response.result
    }
    const original=await page(first,'first')
    assert.deepEqual(original.messages.map(m=>m.role),['event','assistant'])
    await first.host.close()
    const next=h.start()
    next.host.receive({type:'dispatch',job:makeJob('next',{mode:'persistent',data:'continue'})})
    assert.equal((await next.wait('reply','next')).result,'Fixture says hello.')
    const resumed=await page(next,'next')
    assert.deepEqual(resumed.messages.slice(0,2),original.messages)
    assert.equal(requests.length,2)
    assert.match(JSON.stringify(requests[1].input),/PRIVATE-HISTORY-MARKER/)
    assert.match(JSON.stringify(requests[1].input),/continue/)
    const chat=(id,input)=>({id,from:'app',event:'$.session.message',data:{sender:'caller',input}})
    await next.wait('written','next')
    next.host.receive({type:'deliver',id:'next',item:chat('question','Original question')})
    await Promise.race([holding.promise,new Promise((_,reject)=>{
      AbortSignal.timeout(15000).addEventListener('abort',()=>reject(Error('No provider request for chat')))
    })])
    const during=await page(next,'next','read-active')
    assert.deepEqual(during.messages.slice(0,2),original.messages)
    assert.deepEqual(during.messages.at(-1),{id:'question',role:'user',text:'Original question',sender:'caller'})
    next.host.receive({type:'notify',id:'next',notification:{steer:chat('follow-up','A clarification'),expectedWorkId:'question'}})
    try { assert.equal((await next.wait('steered','follow-up')).result,true) }
    finally { release.resolve() }
    await next.wait('written','question')
    const result=await page(next,'next','read-final')
    assert.deepEqual(result.messages.filter(m=>m.role==='user'),[
      {id:'question',role:'user',text:'Original question',sender:'caller'},
      {id:'follow-up',role:'user',text:'A clarification',sender:'caller'},
    ])

  })

test('named methods deliver only their JSON and isolate concurrent assignments',async t => {
  const h=await harness(t), {host,wait}=h.start()
  const settings={model:'default',effort:'high',instructions:'base',
    methods:{compute:{model:'selected',instructions:'',outputSchema:{type:'integer'}}}}
  for (const id of ['a','b'])
    host.receive({type:'dispatch',job:makeJob(id,{method:'compute',data:{input:id},settings})})
  for (const id of ['a','b']) {
    assert.equal((await wait('reply',id)).result,7)
    await wait('exit',id)
  }
  const log=await h.log()
  for (const {params} of log.filter(e=>e.method==='thread/start')) {
    assert.equal(params.model,'selected')
    assert.equal(params.developerInstructions,'')
  }
  const turns=log.filter(e=>e.method==='turn/start').map(e=>e.params)
  assert.ok(turns.every(turn=>turn.effort==='high'))
  assert.equal(new Set(turns.map(turn=>turn.threadId)).size,2)
  assert.deepEqual(turns.map(turn=>turn.input).sort((a,b)=>a[0].text.localeCompare(b[0].text)),
    ['a','b'].map(id=>[{type:'text',text:JSON.stringify({input:id})}]))
})

test('one-shot events use the full event and the configured instructions',async t => {
  const h=await harness(t), {host,wait}=h.start()
  const item={method:undefined,event:'changed',subscription:'sub',data:12,
    settings:{instructions:'default',events:{instructions:'Describe the event.',effort:'low'}}}
  host.receive({type:'dispatch',job:makeJob('event',item)})
  await wait('exit','event')
  const log=await h.log()
  assert.equal(log.find(e=>e.method==='thread/start').params.developerInstructions,'Describe the event.')
  const turn=log.find(e=>e.method==='turn/start').params
  assert.deepEqual(JSON.parse(turn.input[0].text),{from:'caller',event:'changed',subscription:'sub',data:12})
  assert.equal(Object.hasOwn(turn,'outputSchema'),false)
  assert.equal(turn.effort,'low')
})

test('a methods-only agent acknowledges an event without starting Codex',async t => {
  const h=await harness(t,async ()=>assert.fail('unexpected worker')), {host,wait}=h.start()
  host.receive({type:'dispatch',job:makeJob('event',{method:undefined,event:'changed',holdFirst:true,
    settings:{methods:{compute:{outputSchema:true}}}})})
  await wait('started','event')
  host.receive({type:'deliver',id:'event',item:{id:'event',event:'changed'}})
  await wait('written','event')
  assert.equal((await wait('exit','event')).issue,undefined)
})

test('workspace tools forward requests as the assigned APP',async t => {
  const h=await harness(t), {host,wait,messages}=h.start()
  const identity={id:'app',parentId:'team',type:'app',name:'Support Agent'}
  const cases=[
    ['me','me',{},{},identity,identity],
    ['me','me',{},{mode:'persistent',instanceId:'instance',sessionKey:'support/онлайн'},identity,
      {...identity,session:'support/онлайн'}],
    ['call','call',{node:'target',method:'cmd',data:{},restrictPermissions:['user-id','team-id'],
      read:['/tmp/in'],write:['/tmp/edit'],create:['/tmp/out/']},{},{ok:true},{ok:true}],
  ]
  for (const [index,[tool,method,params,fields,result,expected]] of cases.entries()) {
    const id='tools-'+index
    host.receive({type:'dispatch',job:makeJob(id,{...fields,data:{tool:'pappai_'+tool,params}})})
    const signal=AbortSignal.timeout(5000)
    let request
    while (!(request=messages.find(e=>e.type==='request' && e.payload.workerId===id))) {
      signal.throwIfAborted()
      await new Promise(resolve=>setTimeout(resolve,10))
    }
    assert.equal(request.payload.appId,'app')
    assert.equal(request.payload.method,method)
    assert.deepEqual(request.payload.params,params)
    if (tool==='call') {
      const tools=(await h.log()).filter(entry=>entry.method==='thread/start').at(-1).params.dynamicTools
      const schema=tools.find(entry=>entry.name==='pappai_call').inputSchema
      const validate=new Ajv().compile(schema)
      assert.equal(validate(params),true,JSON.stringify(validate.errors))
      assert.equal(validate({...params,restrictPermissions:'user-id'}),false)
      assert.equal(validate({...params,create:Array(129).fill('/tmp/out')}),false)
    }
    host.receive({type:'response',id,requestId:request.payload.id,response:{result}})
    assert.deepEqual(JSON.parse((await wait('reply',id)).result),expected)
    if (fields.mode==='persistent') host.receive({type:'stop',id})
    await wait('exit',id)
  }
})

test('context compaction queues during a turn, merges requests and records only success',async t=>{
  const h=await harness(t), first=h.start()
  const job=makeJob('busy',{mode:'persistent',data:'hold',settings:{trackContext:true}})
  first.host.receive({type:'dispatch',job})
  await first.wait('started','busy')
  const query=async (session,worker,id,method)=>{
    session.host.receive({type:'notify',id:worker,notification:{chat:{id,method,data:{}}}})
    return (await session.wait('reply',id)).result
  }
  const compact='agent.context.compact', status='agent.context.compaction.get'
  assert.deepEqual(await query(first,'busy','request1',compact),{accepted:true})
  assert.deepEqual(await query(first,'busy','duplicate',compact),{accepted:true})
  assert.equal((await h.log()).some(e=>e.method==='thread/compact/start'),false)
  first.host.receive({type:'notify',id:'busy',notification:{interrupt:'finish-hold'}})
  await first.wait('written','busy')
  const nextTurn=async id=>{
    first.host.receive({type:'deliver',id:'busy',item:{id,from:'user',method:'agent.execute',data:'hello'}})
    await first.wait('written',id)
  }
  await nextTurn('after-failure')
  assert.deepEqual(await query(first,'busy','before-success',status),{lastCompactedAt:null})
  assert.equal((await h.log()).filter(e=>e.method==='thread/compact/start').length,1)
  await query(first,'busy','request2',compact)
  await nextTurn('after-success')
  const success=await query(first,'busy','success',status)
  assert.ok(Date.parse(success.lastCompactedAt)>0)
  assert.deepEqual(await query(first,'busy','measurement','agent.context.get'),{usedTokens:45,windowTokens:100,ratio:0.45})
  const publications=first.messages.filter(m=>m.type==='request' && m.payload.params.event==='agent.context.updated')
  assert.equal(publications.length,1)
  assert.equal(publications[0].payload.params.to,undefined)
  assert.equal(publications[0].payload.params.data.previous,null)
  await query(first,'busy','request3',compact)
  await nextTurn('after-second-failure')
  assert.deepEqual(await query(first,'busy','same-success',status),success)
  await first.host.close()
  const resumed=h.start()
  resumed.host.receive({type:'dispatch',job:{...job,id:'resumed',holdFirst:true}})
  await resumed.wait('started','resumed')
  assert.deepEqual(await query(resumed,'resumed','retained-time',status),success)
  assert.equal((await query(resumed,'resumed','retained-measurement','agent.context.get')).ratio,0.45)
})

for (const automatic of [false,true]) test(automatic ? 'a session at its byte limit is removed before the next turn' :
  'manual session clear waits, pauses the queue on failure and succeeds on retry',async t=>{
  const h=await harness(t,async(dir,stateFile)=>({
    executable:process.execPath,args:[fixture,join(dir,'log.jsonl')],cwd:dir,
    env:{PAPPAI_TEST_SESSION_FILES:'1',...(!automatic && {PAPPAI_TEST_SESSION_DELETE_FAIL:'1'})},
    stateFile,threadParams:{cwd:dir},async cleanup(){},
  }))
  const {host,wait,messages}=h.start()
  host.receive({type:'dispatch',job:makeJob('session',{mode:'persistent',data:'hold',
    settings:automatic ? {maxSessionBytes:100} : {}})})
  await wait('started','session')
  const query=async (id,method)=>{
    host.receive({type:'notify',id:'session',notification:{chat:{id,method,data:{}}}})
    return (await wait('reply',id)).result
  }
  const clear='agent.session.clear',get='agent.session.get'
  const started=await wait('request','session',payload=>payload.params?.event==='agent.session.updated')
  const snapshot={sessionId:started.params.data.current.sessionId,startedAt:'2023-11-14T22:13:20.000Z',sizeBytes:null}
  assert.ok(snapshot.sessionId)
  assert.deepEqual(started.params.data,{previous:null,current:snapshot})
  assert.deepEqual(await query('active-session',get),snapshot)
  assert.equal((await h.log()).some(e=>e.method==='thread/delete'),false)
  assert.equal(messages.some(m=>m.type==='written' && m.payload.id==='session'),false)
  if (!automatic) {
    assert.deepEqual(await query('request',clear),{accepted:true})
    assert.deepEqual(await query('duplicate',clear),{accepted:true})
    assert.equal((await h.log()).some(e=>e.method==='thread/delete'),false)
  }
  host.receive({type:'notify',id:'session',notification:{interrupt:'finish-session-turn'}})
  await wait('reply','finish-session-turn')
  if (!automatic) {
    for(let i=0;i<100 && !messages.some(m=>m.payload.params?.data?.current?.resetError);i++)
      await new Promise(resolve=>setTimeout(resolve,10))
    assert.ok((await query('failed',get)).resetError)
    assert.equal(messages.some(m=>m.type==='written' && m.payload.id==='session'),false)
    assert.deepEqual(await query('retry',clear),{accepted:true})
  }
  await wait('written','session')
  const cleared=messages.find(m=>m.payload.params?.event==='agent.session.cleared').payload.params.data
  assert.ok(cleared.sessionId)
  await assert.rejects(readFile(join(dirname(h.stateFile),'sessions','rollout-test-'+cleared.sessionId+'.jsonl')),
    {code:'ENOENT'})
  assert.equal(await query('empty',get),null)
  await assert.rejects(readFile(h.stateFile),{code:'ENOENT'})
  const log=await h.log()
  assert.equal(log.filter(e=>e.method==='thread/delete').length,automatic ? 1 : 2)
  assert.equal(log.filter(e=>e.method==='thread/start').length,2)
  if (automatic) {
    const sizeUpdate=messages.find(m=>m.payload.params?.data?.current?.sizeBytes===100)
    assert.deepEqual(sizeUpdate.payload.params.to,['!.',true])
  }
})
