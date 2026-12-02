import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {dirname, join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {UsageStore} from '../src/usage.mjs'

const linux = {skip:process.platform!=='linux',timeout:15000}
const hash = id => createHash('sha256').update(id).digest('hex')

async function fixture(t) {
  const root = '/run/pappai/private'
  await mkdir(root,{recursive:true,mode:0o700})
  const directory = await mkdtemp(join(root,'node-cleanup-test-'))
  const stateDir = join(directory,'state')
  const profilesDir = join(directory,'profiles')
  const children = []
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode!==null || child.signalCode!==null) continue
      child.kill()
      await once(child,'exit')
    }
    await rm(directory,{force:true,recursive:true})
  })

  async function file(path,value='managed') {
    await mkdir(dirname(path),{recursive:true,mode:0o700})
    await writeFile(path,value)
    return path
  }

  async function start(inventory,name='codex',inventoryFile) {
    const env = {...process.env,PAPPAI_RUNNER_DIR:'',PAPPAI_RUNNER_NAME:name,
      PAPPAI_RUNNER_CONFIG:JSON.stringify({stateDir,profilesDir})}
    delete env.PAPPAI_RUNNER_NODE_INVENTORY
    delete env.PAPPAI_RUNNER_NODE_INVENTORY_FILE
    if (inventoryFile!==undefined) env.PAPPAI_RUNNER_NODE_INVENTORY_FILE=inventoryFile
    if (inventory!==undefined) env.PAPPAI_RUNNER_NODE_INVENTORY=inventory
    const child = fork(new URL('../src/index.mjs',import.meta.url),[],{env,stdio:['ignore','ignore','pipe','ipc']})
    children.push(child)
    let stderr = ''
    child.stderr.on('data',data=>{stderr+=data})

    function waitFor(type,id) {
      return new Promise((resolve,reject) => {
        const finish = (error,payload) => {
          clearTimeout(timer)
          child.off('message',onMessage)
          child.off('exit',onExit)
          if (error) reject(error)
          else resolve(payload)
        }
        const onMessage = message => {
          if (message.type===type && (!id || id===message.payload.id)) finish(null,message.payload)
        }
        const onExit = () => finish(Error('Runner exited before '+type+': '+stderr))
        const timer = setTimeout(()=>finish(Error('Runner timed out before '+type+': '+stderr)),5000)
        child.on('message',onMessage)
        child.once('exit',onExit)
      })
    }

    return {
      ready:await waitFor('runnerReady'),
      async clean(data) {
        const id = randomUUID()
        const reply = waitFor('runnerReply',id)
        child.send({type:'runnerCall',id,method:'@node.cleanup',data})
        return reply
      },
      async close() {
        const exited = once(child,'exit')
        child.send({type:'close'})
        assert.deepEqual(await exited,[0,null])
      },
    }
  }

  return {directory,stateDir,profilesDir,file,start}
}

function recordUsage(directory,...appIds) {
  const usage = new UsageStore(directory)
  for (const app of appIds) usage.observe(app,{threadId:'thread',tokenUsage:{
    total:{inputTokens:10,outputTokens:20,cachedInputTokens:0,reasoningOutputTokens:0},
  }})
  usage.close()
}

function assertUsage(directory,...appIds) {
  const db = new DatabaseSync(join(directory,'usage.sqlite'),{readOnly:true})
  try {
    for (const table of ['app_usage','thread_usage'])
      assert.deepEqual(db.prepare('SELECT app FROM '+table+' ORDER BY app').all().map(row=>row.app),appIds.sort())
  } finally { db.close() }
}

const gone = path => assert.rejects(readFile(path),{code:'ENOENT'})
const kept = async path => assert.equal(await readFile(path,'utf8'),'managed')

test('a complete startup inventory removes deleted APP and PROFILE data before readiness',linux,async t => {
  const {directory,stateDir,profilesDir,file,start} = await fixture(t)
  const [liveApp,removedApp,liveProfile,removedProfile] = Array.from({length:4},()=>randomUUID())
  const liveThread = await file(join(stateDir,hash(liveApp),'sessions','file.jsonl'))
  const removedThread = await file(join(stateDir,hash(removedApp),'sessions','file.jsonl'))
  const liveModel = await file(join(stateDir,'models',hash(liveApp)+'.json'))
  const removedModel = await file(join(stateDir,'models',hash(removedApp)+'.json'))
  const temporary = await file(removedModel+'.'+randomUUID())
  const removedCredential = await file(join(profilesDir,removedProfile,'codex','auth.json'))
  const removedBearer = await file(join(profilesDir,removedProfile,'codex','mcp','server.json'))
  const liveCredential = await file(join(profilesDir,liveProfile,'codex','auth.json'))
  const external = await file(join(directory,'external','keep.txt'))
  await symlink(dirname(external),join(dirname(removedThread),'linked-directory'),'dir')

  const otherStateDir = join(stateDir,'instances','second')
  const otherThread = await file(join(otherStateDir,hash(removedApp),'thread.json'))
  const otherCredential = await file(join(profilesDir,removedProfile,'second','auth.json'))
  const unknownFile = await file(join(stateDir,'unrelated','notes.md'))
  const unknownModel = await file(join(stateDir,'models',hash(removedApp)+'.backup'))
  recordUsage(stateDir,liveApp,removedApp)
  recordUsage(otherStateDir,removedApp)

  const inventory = JSON.stringify({apps:[liveApp],profiles:[liveProfile]})
  const main = await start(inventory)
  assert.equal(main.ready.nodeCleanup,true)
  for (const path of [removedThread,removedModel,temporary,removedCredential,removedBearer]) await gone(path)
  for (const path of [liveThread,liveModel,liveCredential,external,otherThread,otherCredential,unknownFile,unknownModel])
    await kept(path)
  assertUsage(stateDir,liveApp)
  assertUsage(otherStateDir,removedApp)
  await main.close()

  const second = await start(inventory,'second')
  assert.equal(second.ready.nodeCleanup,true)
  await gone(otherThread)
  await gone(otherCredential)
  await kept(liveThread)
  assertUsage(otherStateDir)
})

test('incomplete or invalid startup inventories cannot trigger a sweep',linux,async t => {
  const {stateDir,profilesDir,file,start} = await fixture(t)
  const app = randomUUID(), profile = randomUUID()
  const state = await file(join(stateDir,hash(app),'thread.json'))
  const credential = await file(join(profilesDir,profile,'codex','auth.json'))
  recordUsage(stateDir,app)

  for (const inventory of [undefined,'invalid-json','{"apps":[]}',JSON.stringify({apps:[],profiles:['../escape']})]) {
    const child = await start(inventory)
    await kept(state)
    await kept(credential)
    assertUsage(stateDir,app)
    await child.close()
  }
})

test('startup reads the inventory file only when the inline inventory is absent',linux,async t => {
  const {directory,stateDir,file,start} = await fixture(t)
  const app = randomUUID()
  const state = await file(join(stateDir,hash(app),'thread.json'))
  const snapshot = join(directory,'inventory.json')
  await writeFile(snapshot,JSON.stringify({apps:[],profiles:[]}),{mode:0o600})

  const missing = await start(undefined,'codex',snapshot+'.missing')
  await kept(state)
  await missing.close()

  const invalidInline = await start('invalid-json','codex',snapshot)
  await kept(state)
  await invalidInline.close()

  await start(undefined,'codex',snapshot)
  await gone(state)
  assert.deepEqual(JSON.parse(await readFile(snapshot,'utf8')),{apps:[],profiles:[]})
})

test('live cleanup is repeatable and rejects malformed IDs before removing valid targets',linux,async t => {
  const {stateDir,profilesDir,file,start} = await fixture(t)
  const [liveApp,removedApp,liveProfile,removedProfile] = Array.from({length:4},()=>randomUUID())
  const liveState = await file(join(stateDir,hash(liveApp),'thread.json'))
  const removedState = await file(join(stateDir,hash(removedApp),'thread.json'))
  const removedModel = await file(join(stateDir,'models',hash(removedApp)+'.json'))
  const liveCredential = await file(join(profilesDir,liveProfile,'codex','auth.json'))
  const removedCredential = await file(join(profilesDir,removedProfile,'codex','auth.json'))
  recordUsage(stateDir,liveApp,removedApp)

  const child = await start()
  const data = {apps:[removedApp],profiles:[removedProfile]}
  const invalid = await child.clean({...data,profiles:[removedProfile,'../escape']})
  assert.match(invalid.error,/Invalid node cleanup/)
  await kept(removedState)
  await kept(removedCredential)
  for (let attempt=0;attempt<2;attempt++) assert.deepEqual((await child.clean(data)).result,{})
  for (const path of [removedState,removedModel,removedCredential]) await gone(path)
  for (const path of [liveState,liveCredential]) await kept(path)
  assertUsage(stateDir,liveApp)
})

test('live cleanup does not traverse symlinked storage directories or the usage DB',linux,async t => {
  const {directory,stateDir,profilesDir,file,start} = await fixture(t)
  const app = randomUUID(), profile = randomUUID()
  const externalModel = await file(join(directory,'external-models',hash(app)+'.json'))
  const externalCredential = await file(join(directory,'external-profile','codex','auth.json'))
  const externalState = join(directory,'external-state')
  recordUsage(externalState,app)
  await mkdir(stateDir,{mode:0o700})
  await mkdir(profilesDir,{mode:0o700})
  await symlink(dirname(externalModel),join(stateDir,'models'),'dir')
  await symlink(join(externalState,'usage.sqlite'),join(stateDir,'usage.sqlite'),'file')
  await symlink(dirname(dirname(externalCredential)),join(profilesDir,profile),'dir')
  const child = await start()

  assert.match((await child.clean({apps:[app],profiles:[profile]})).error,/Unable to remove Codex node data/)
  await kept(externalModel)
  await kept(externalCredential)
  assertUsage(externalState,app)
})
