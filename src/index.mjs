import { UsageStore, usageMethods } from './usage.mjs'
import { cleanupNodeData, readNodeInventory, validNodeInventory } from './node-cleanup.mjs'
import { RunnerHost, sessionTools } from './host.mjs'
import { instanceFeatures, conditionalInstanceFeatures } from './instance-features.mjs'
import { deleteSessionStorage, openInstanceQueue } from './instance-storage.mjs'
import { readSavedHistory } from './saved-history.mjs'
import { sessionStorageDirectory } from './storage-keys.mjs'
import { catalogModels, prepareWorker, privateDir } from './policy.mjs'
import { attachProfileMethods } from './profile.mjs'
import { profileDocuments, profileMethodDocs } from './profile-contract.mjs'
import { prepareProfileCli, profileTerminalMethods } from './profile-cli.mjs'
import { ProfileTerminals } from './profile-terminal.mjs'
import { join, posix } from 'node:path'
import { CodexInstallation, runnerMethods } from './installation.mjs'
import { contextFeatures } from './context.mjs'
import { runConfigurationSchema, persistentFeatures, manifestDocumentation } from './run-configuration.mjs'
import { templates, templateForm, generateTemplate } from './templates.mjs'
import { ModelControls, modelMethods } from './model.mjs'
import { executorSettings, generatedImagesPath } from './tools.mjs'
import { upgradeThreadTools } from '../scripts/upgrade-thread-tools.mjs'
import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import settingsSchema from '../examples/settings-schema.json' with {type:'json'}

if (typeof process.send !== 'function') throw Error('Start the Codex runner through the pappai runner registry')
const config = JSON.parse(process.env.PAPPAI_RUNNER_CONFIG ?? '{}')
config.runnerName = process.env.PAPPAI_RUNNER_NAME || 'codex'
if (!/^[a-z][a-z0-9_-]{0,63}$/.test(config.runnerName)) throw Error('Invalid runner name')
config.stateDir ??= '/run/pappai/private/state'
if (config.runnerName !== 'codex') config.stateDir=join(config.stateDir,'instances',config.runnerName)
const installation = new CodexInstallation({
  toolsDir:process.env.PAPPAI_RUNNER_DIR ? join(process.env.PAPPAI_RUNNER_DIR,'tools') : undefined,
  configuredPath:config.codexExecutablePath,
})
function send(type,payload) {
  if (process.connected) process.send({type,payload},() => {})
}
const usage = new UsageStore(config.stateDir,event=>send('appEvent',event))
const models = new ModelControls(async () => {
  if (!config.stateDir.startsWith('/run/pappai/private/')) throw Error('Invalid runner model state directory')
  return privateDir(join(await privateDir(config.stateDir),'models'))
},modelChoices,event=>send('appEvent',event))
const terminals = new ProfileTerminals(config,installation)
const patternModule=process.env.PAPPAI_PATTERN_MODULE ? await import(process.env.PAPPAI_PATTERN_MODULE) : undefined
const host = new RunnerHost(config,async (config,job) => {
  const codexExecutablePath=await installation.executable()
  if (!process.env.PAPPAI_EXEC_ENVIRONMENT_MODULE) throw Error('Update the pappai controller to enable native Codex tools')
  const {openExecEnvironment}=await import(process.env.PAPPAI_EXEC_ENVIRONMENT_MODULE)
  const spec=await prepareWorker({...config,codexExecutablePath,appTools:true},job)
  try {
    const handler=executorSettings(job)
    const imagegen=handler?.imagegen === true
    if (spec.stateFile && await stat(spec.stateFile).catch(e=>{if(e.code!=='ENOENT')throw e}))
      await upgradeThreadTools(dirname(spec.stateFile),imagegen,job.instanceId ? sessionTools : [])
    const runtimeMounts=[...(job.runtimeMounts ?? [])]
    if (imagegen) runtimeMounts.push({source:join(spec.cwd,'generated_images'),target:generatedImagesPath,readonly:true})
    spec.environment=await openExecEnvironment({...job,runtimeMounts},
      codexExecutablePath,handler?.cwd ?? job.settings.cwd)
    return spec
  } catch (error) {await spec.cleanup(); throw error}
},send,usage,models,patternModule && {
  pattern:patternModule.patternResolver,
  cwd:(directory,path)=>{
    const cwd=path ?? directory
    if (!cwd || !directory && !posix.isAbsolute(cwd)) throw Error('Agent requires an absolute working directory')
    return posix.isAbsolute(cwd) ? cwd : posix.resolve(directory,cwd)
  },
  openQueue:(appId,settings)=>openInstanceQueue(config,appId,settings),
  deleteSession:(appId,session)=>deleteSessionStorage(config,appId,session),
  readSavedHistory:(appId,session,data,settings)=>
    readSavedHistory(sessionStorageDirectory(config.stateDir,appId,session),data,settings),
})
let cachedModels
async function modelChoices() {
  const path=await installation.executable()
  if (!cachedModels || cachedModels.path!==path || cachedModels.until<Date.now()) {
    const request=catalogModels({...config,codexExecutablePath:path}).catch(()=>{
      if (cachedModels?.request===request) cachedModels=undefined
      throw Error('Codex model catalog unavailable')
    })
    cachedModels={path,until:Date.now()+60_000,request}
  }
  return cachedModels.request
}
async function runnerCall({id,method,data}) {
  try {
    if (method.startsWith('@instance.')) {
      return send('runnerReply',{id,result:await host.instanceRequest(method.slice('@instance.'.length),data)})
    }
    if (method==='@node.cleanup') {
      if (!validNodeInventory(data)) throw Error('Invalid node cleanup arguments')
      await models.waitForWrites(data.apps)
      return send('runnerReply',{id,result:await cleanupNodeData(config,usage,data)})
    }
    if (method==='@terminal.prepare' || method==='@terminal.close') {
      const result = method==='@terminal.prepare' ? await terminals.prepare(data) : await terminals.closeSession(data?.session)
      return send('runnerReply',{id,result})
    }
    if (method==='@template.createForm' || method==='@template.generate') {
      const models=installation.status().status==='ready' ? await modelChoices().catch(()=>[]) : []
      const result=method==='@template.createForm' ? templateForm(data.template,data.context,models) :
        generateTemplate(data.template,data.formData,data.context,models)
      return send('runnerReply',{id,result})
    }
    if (method==='@cli.prepare') {
      const result=await prepareProfileCli(data,installation,config.runnerName)
      return send('runnerReply',{id,result})
    }
    if (method==='@app.call') {
      if (!data || typeof data.appId!=='string' || !data.appId) throw Error('Unknown APP method')
      let result
      if (Object.hasOwn(modelMethods,data.method)) result=await models.call(data.appId,data.method,data.data,data.settings)
      else if (Object.hasOwn(usageMethods,data.method))
        result=data.method==='agent.usage.clear' ? usage.clear(data.appId) : usage.get(data.appId)
      else throw Error('Unknown APP method')
      return send('runnerReply',{id,result})
    }
    if (!Object.hasOwn(runnerMethods,method)) throw Error('Unknown runner method')
    if (!data || typeof data!=='object' || Array.isArray(data) ||
        Object.keys(data).some(key=>method!=='installCodex' || key!=='version')) throw Error('Invalid runner method arguments')
    const result=method==='getVersion' ? installation.status() : await installation.install(data.version)
    send('runnerReply',{id,result})
  } catch (error) { send('runnerReply',{id,error:error.message}) }
}
async function close() {
  await Promise.all([installation.close(),host.close(),terminals.close()])
  usage.close()
  if (process.connected) process.disconnect()
}
const inventory=await readNodeInventory(process.env.PAPPAI_RUNNER_NODE_INVENTORY,
  process.env.PAPPAI_RUNNER_NODE_INVENTORY_FILE)
if (inventory) await cleanupNodeData(config,usage,inventory,{reconcile:true}).catch(error=>console.error(error.message))

process.on('message', message => {
  if (message?.type === 'close') void close()
  else if (message?.type === 'runnerCall') void runnerCall(message)
  else if (message) host.receive(message)
})
process.on('disconnect',close)
process.on('SIGTERM',close)
process.on('SIGINT',close)
send('runnerReady',{kind:'codex',nodeCleanup:true,profileMcp:true,settingsSchema,runConfigurationSchema,persistentFeatures,conditionalPersistentFeatures:{trackContext:contextFeatures},appMethods:usageMethods,persistentAppMethods:modelMethods,methods:runnerMethods,profileTerminalMethods,
  ...(patternModule && {appInstances:true,instanceFeatures,conditionalInstanceFeatures,manifestDocumentation}),
  profileDocuments:profileDocuments(config.runnerName),profileMethodDocs,
  appDocuments:{agent:{version:'1',description:'Methods and events for managing a Codex agent.',
    doc:'Read the features advertised by this APP to see which agent operations are available. Persistent agents also expose chat and session controls.'},
    'agent.usage':{version:'1',description:'Read and reset token usage for this APP.',
      doc:'Subscribe to updated to receive the previous and current accounting period after usage changes or a reset.'}},
  templates:templates.map(t=>({...t,readManifest:true}))})
attachProfileMethods(config,inventory?.profiles)
void installation.start().catch(()=>{}) // getVersion and waiting workers expose the issue
