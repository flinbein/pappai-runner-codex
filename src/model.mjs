import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {rename, unlink, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {appStorageKey} from './storage-keys.mjs'

const keys=['model','effort']
const selectionValue={type:'string',minLength:1,maxLength:128}
const selected=Object.fromEntries(keys.map(key=>[key,selectionValue]))
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false})
const state=object(Object.fromEntries(keys.map(key=>[key,{anyOf:[selectionValue,{type:'null'}]}])),[])
const list=object({models:{type:'array',items:object({
  id:selectionValue,name:{type:'string'},efforts:{type:'array',items:selectionValue},defaultEffort:selectionValue,
},['id','name'])}})
const method=(description,doc,input,output,settingsKeys)=>({type:'method',version:'1',description,doc,
  schema:{input,output},...(settingsKeys && {settingsKeys})})

export const modelMethods={
  'agent.model.get':method('Read the persistent agent model settings.',
    'Returns the selected model and reasoning effort. Null means use the Codex default or that the manifest value is unavailable outside an assignment.',object({}),state,keys),
  'agent.model.list':method('List the models advertised by Codex.',
    'Returns model IDs, display names and available reasoning effort metadata from the Codex catalog.',object({}),list),
  'agent.model.set':method('Change the persistent agent model settings.',
    'Supply a model ID, reasoning effort, or both. Omitted values retain their settings. Supply both when the new model requires a different effort. Changes apply when the next turn starts.',
    {...object(selected,[]),minProperties:1},state,keys),
}

export const modelFeatures={
  'agent.model':{type:'document',version:'1',description:'Read and change the persistent agent model and reasoning effort.'},
  'agent.model.updated':{type:'event',version:'1',description:'The persistent agent model settings changed.',
    schema:{data:object({previous:state,current:state,changed:{type:'array',items:{enum:keys},minItems:1,uniqueItems:true}})}},
}

const validValue=value=>typeof value==='string' && value.length>0 && value.length<=selectionValue.maxLength
const settingsPair=(saved,settings)=>Object.fromEntries(keys.map(key=>[key,saved[key] ??
  (validValue(settings[key]) ? settings[key] : null)]))

export class ModelControls {
  #pending=new Map()
  #directory
  #directoryReady

  constructor(directory,fetchCatalog,publish) {
    this.directory=directory
    this.fetchCatalog=fetchCatalog
    this.publish=publish
  }

  prepare() {
    this.#directoryReady ??= Promise.resolve().then(this.directory).then(directory=>{
      this.#directory=directory
    }).catch(error=>{
      this.#directoryReady=undefined
      throw error
    })
    return this.#directoryReady
  }

  #file(appId) {
    return join(this.#directory,appStorageKey(appId)+'.json')
  }

  #read(file) {
    let text
    try { text=readFileSync(file,'utf8') }
    catch (error) {
      if (error.code==='ENOENT') return {}
      throw Error('Cannot read APP model settings')
    }
    try {
      const saved=JSON.parse(text)
      if (saved && typeof saved==='object' && !Array.isArray(saved) &&
          Object.keys(saved).every(key=>(keys.includes(key) || key==='defaultEffort') && validValue(saved[key]))) return saved
    } catch { /* preserve the file for diagnosis */ }
    throw Error('Invalid APP model settings')
  }

  async #write(file,saved) {
    const temporary=file+'.'+randomUUID()
    try {
      await writeFile(temporary,JSON.stringify(saved),{mode:0o600,flag:'wx',flush:true})
      await rename(temporary,file)
    } catch {
      throw Error('Cannot persist APP model settings')
    } finally { await unlink(temporary).catch(()=>{}) }
  }

  async #catalog() {
    const raw=await this.fetchCatalog()
    const models=new Map()
    for (const entry of raw) {
      if (entry.hidden || !validValue(entry.model) || models.has(entry.model)) continue
      const efforts=entry.supportedReasoningEfforts?.map(value=>value.reasoningEffort).filter(validValue)
      models.set(entry.model,{id:entry.model,name:entry.displayName || entry.model,
        ...(efforts && {efforts:[...new Set(efforts)]}),
        ...(validValue(entry.defaultReasoningEffort) && {defaultEffort:entry.defaultReasoningEffort}),
        ...(entry.isDefault && {isDefault:true})})
    }
    return models
  }

  snapshot(appId,settings) {
    const saved=this.#read(this.#file(appId))
    const pair=settingsPair(saved,settings)
    // An omitted effort on turn/start inherits the previous turn's effort.
    if (saved.model && pair.effort===null) pair.effort=saved.defaultEffort ?? null
    return pair
  }

  async waitForWrites(appIds) {
    await Promise.allSettled(appIds.map(id=>this.#pending.get(id)))
  }

  async call(appId,method,data,settings={},publish=this.publish) {
    if (!Object.hasOwn(modelMethods,method)) throw Error('Unknown APP method')
    if (!data || typeof data!=='object' || Array.isArray(data)) throw Error('Invalid model method arguments')
    const fields=Object.keys(data)
    const validFields=method==='agent.model.set'
      ? fields.length>0 && fields.every(key=>keys.includes(key) && validValue(data[key]))
      : fields.length===0
    if (!validFields) throw Error('Invalid model method arguments')
    if (method==='agent.model.list') {
      const catalog=await this.#catalog()
      return {models:[...catalog.values()].map(({isDefault,...entry})=>entry)}
    }
    if (method==='agent.model.get') {
      await this.prepare()
      return settingsPair(this.#read(this.#file(appId)),settings)
    }

    // Serialize edits of a pair while catalog and state I/O are in progress.
    const pending=(this.#pending.get(appId) ?? Promise.resolve()).catch(()=>{}).then(async()=>{
      await this.prepare()
      const file=this.#file(appId)
      const saved=this.#read(file)
      const previous=settingsPair(saved,settings)
      const current={...previous,...data}
      const changed=keys.filter(key=>current[key]!==previous[key])
      if (!changed.length) return current

      const catalog=await this.#catalog()
      const model=current.model===null ? [...catalog.values()].find(entry=>entry.isDefault) : catalog.get(current.model)
      if (!model) throw Error(current.model===null ? 'The Codex catalog has no default model' : 'Unknown Codex model: '+current.model)
      if (current.effort!==null && !model.efforts?.includes(current.effort)) {
        const hint=Object.hasOwn(data,'model') && !Object.hasOwn(data,'effort') ? ' Send both model and effort.' : ''
        throw Error('Reasoning effort '+current.effort+' is unavailable for '+model.id+'.'+hint)
      }
      for (const key of changed) saved[key]=current[key]
      if (saved.model) {
        if (model.defaultEffort) saved.defaultEffort=model.defaultEffort
        else delete saved.defaultEffort
      }
      await this.#write(file,saved)
      publish({appId,event:'agent.model.updated',data:{previous,current,changed}})
      return current
    })
    this.#pending.set(appId,pending)
    try { return await pending }
    finally { if (this.#pending.get(appId)===pending) this.#pending.delete(appId) }
  }
}
