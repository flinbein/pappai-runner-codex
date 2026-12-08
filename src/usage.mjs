import {DatabaseSync} from 'node:sqlite'
import {mkdirSync, lstatSync, realpathSync} from 'node:fs'
import {join, normalize} from 'node:path'

const keys = ['input','output','cacheReadInput','reasoningOutput']
const zero = Object.fromEntries(keys.map(key=>[key,0]))
const object = properties => ({type:'object',properties,required:Object.keys(properties),additionalProperties:false})
const counter = {type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER}
export const usageMethods = {
  'agent.usage.get':{type:'method',version:'1',description:'Read the APP token usage since the last reset.',
    doc:'Input includes cache reads. Reasoning output is included in output. Total equals input plus output.',
    schema:{input:object({}),output:object({since:{type:'string',format:'date-time'},tokens:object({
      input:counter,output:counter,total:counter,
      cacheReadInput:{...counter,title:'Cache read input'},
      reasoningOutput:{...counter,title:'Reasoning output'},
    })})}},
  'agent.usage.clear':{type:'method',version:'1',description:'Start a new token accounting period for this APP.',
    doc:'The reset takes effect immediately on recorded usage. The next reported token increment is attributed to the new period.',
    schema:{input:object({}),output:object({})}},
}

export const usageUpdated = {type:'event',version:'1',description:'APP token usage changed.',
  doc:'Both values include the current accounting period. Clearing usage starts a new period and emits the prior and current values.',
  schema:{data:object({previous:object({since:{type:'string',format:'date-time'},tokens:object({
    input:counter,output:counter,total:counter,cacheReadInput:counter,reasoningOutput:counter,
  })}),current:object({since:{type:'string',format:'date-time'},tokens:object({
    input:counter,output:counter,total:counter,cacheReadInput:counter,reasoningOutput:counter,
  })})})}};

const combine = (left,right,sign=1) => Object.fromEntries(keys.map(key=>[key,left[key]+sign*right[key]]))
function readNative(total) {
  const tokens = {input:total?.inputTokens,output:total?.outputTokens,cacheReadInput:total?.cachedInputTokens,
    reasoningOutput:total?.reasoningOutputTokens}
  if (!Object.values(tokens).every(n=>Number.isSafeInteger(n) && n>=0) ||
      tokens.cacheReadInput>tokens.input || tokens.reasoningOutput>tokens.output) return
  return tokens
}

export class UsageStore {
  #db

  constructor(directory,publish=()=>{}) {
    this.directory=directory
    this.publish=publish
  }

  #open(existingOnly=false) {
    if (this.#db) return this.#db
    const directory=this.directory
    if (normalize(directory)!==directory || !directory.startsWith('/run/pappai/private/'))
      throw Error('Invalid runner usage directory')
    if (!existingOnly) mkdirSync(directory,{recursive:true,mode:0o700})
    const info=lstatSync(directory,{throwIfNoEntry:false})
    if (!info && existingOnly) return
    if (!info.isDirectory() || realpathSync(directory)!==directory || (info.mode & 0o077)!==0 ||
        info.uid!==process.geteuid()) throw Error('Runner usage directory must be private')
    const file=join(directory,'usage.sqlite')
    if (existingOnly && !lstatSync(file,{throwIfNoEntry:false})) return
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      const storage=lstatSync(file+suffix,{throwIfNoEntry:false})
      if (storage && (!storage.isFile() || storage.nlink!==1 || storage.uid!==process.geteuid()))
        throw Error('Invalid runner usage storage')
    }
    this.#db=new DatabaseSync(file)
    this.#db.exec(`CREATE TABLE IF NOT EXISTS app_usage(
      app TEXT PRIMARY KEY, since TEXT NOT NULL, total TEXT NOT NULL, baseline TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS thread_usage(
      app TEXT NOT NULL, thread TEXT NOT NULL, counters TEXT NOT NULL, PRIMARY KEY(app,thread)
    ) STRICT;`)
    return this.#db
  }

  #row(app) {
    const db=this.#open()
    db.prepare('INSERT OR IGNORE INTO app_usage VALUES(?,?,?,?)').run(app,new Date().toISOString(),JSON.stringify(zero),JSON.stringify(zero))
    return db.prepare('SELECT * FROM app_usage WHERE app=?').get(app)
  }

  get(app) {
    const row=this.#row(app)
    const tokens=combine(JSON.parse(row.total),JSON.parse(row.baseline),-1)
    return {since:row.since,tokens:{...tokens,total:tokens.input+tokens.output}}
  }

  clear(app) {
    const previous=this.get(app)
    this.#open().prepare('UPDATE app_usage SET since=?,baseline=total WHERE app=?').run(new Date().toISOString(),app)
    const current=this.get(app)
    this.publish({appId:app,event:'agent.usage.updated',data:{previous,current}})
    return {}
  }

  observe(app,params,{seed=false}={}) {
    const thread=params?.threadId
    const next=readNative(params?.tokenUsage?.total)
    if (!next || typeof thread!=='string' || !thread || thread.length>128) return
    const db=this.#open()
    db.exec('BEGIN IMMEDIATE')
    let update
    try {
      const cursor=db.prepare('SELECT counters FROM thread_usage WHERE app=? AND thread=?').get(app,thread)
      const previous=cursor ? JSON.parse(cursor.counters) : seed ? next : zero
      const delta=combine(next,previous,-1)
      if (keys.every(key=>delta[key]>=0)) {
        const previous=this.get(app)
        const row=this.#row(app)
        const total=combine(JSON.parse(row.total),delta)
        if (!Object.values(total).every(Number.isSafeInteger) || !Number.isSafeInteger(total.input+total.output))
          throw Error('Usage counter overflow')
        db.prepare('UPDATE app_usage SET total=? WHERE app=?').run(JSON.stringify(total),app)
        db.prepare('INSERT INTO thread_usage VALUES(?,?,?) ON CONFLICT(app,thread) DO UPDATE SET counters=excluded.counters')
          .run(app,thread,JSON.stringify(next))
        if (Object.values(delta).some(value=>value!==0)) {
          const current=this.get(app)
          update={previous,current}
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    if (update) this.publish({appId:app,event:'agent.usage.updated',data:update})
  }

  cleanup(appIds,reconcile) {
    const db=this.#open(true)
    if (!db) return
    const existing=new Set(appIds)
    db.exec('BEGIN IMMEDIATE')
    try {
      const removed=reconcile
        ? db.prepare('SELECT app FROM app_usage UNION SELECT app FROM thread_usage').all()
          .map(({app})=>app).filter(app=>!existing.has(app))
        : existing
      const appRow=db.prepare('DELETE FROM app_usage WHERE app=?')
      const threadRows=db.prepare('DELETE FROM thread_usage WHERE app=?')
      for (const app of removed) {
        threadRows.run(app)
        appRow.run(app)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  close() {
    this.#db?.close()
    this.#db=undefined
  }
}
