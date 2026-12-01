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

  constructor(directory) {
    this.directory=directory
  }

  #open() {
    if (this.#db) return this.#db
    const directory=this.directory
    if (normalize(directory)!==directory || !directory.startsWith('/run/pappai/private/'))
      throw Error('Invalid runner usage directory')
    mkdirSync(directory,{recursive:true,mode:0o700})
    const info=lstatSync(directory)
    if (!info.isDirectory() || realpathSync(directory)!==directory || (info.mode & 0o077)!==0 ||
        info.uid!==process.geteuid()) throw Error('Runner usage directory must be private')
    this.#db=new DatabaseSync(join(directory,'usage.sqlite'))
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
    this.#row(app)
    this.#open().prepare('UPDATE app_usage SET since=?,baseline=total WHERE app=?').run(new Date().toISOString(),app)
    return {}
  }

  observe(app,params,{seed=false}={}) {
    const thread=params?.threadId
    const next=readNative(params?.tokenUsage?.total)
    if (!next || typeof thread!=='string' || !thread || thread.length>128) return
    const db=this.#open()
    db.exec('BEGIN IMMEDIATE')
    try {
      const cursor=db.prepare('SELECT counters FROM thread_usage WHERE app=? AND thread=?').get(app,thread)
      const previous=cursor ? JSON.parse(cursor.counters) : seed ? next : zero
      const delta=combine(next,previous,-1)
      if (keys.every(key=>delta[key]>=0)) {
        const row=this.#row(app)
        const total=combine(JSON.parse(row.total),delta)
        if (!Object.values(total).every(Number.isSafeInteger) || !Number.isSafeInteger(total.input+total.output))
          throw Error('Usage counter overflow')
        db.prepare('UPDATE app_usage SET total=? WHERE app=?').run(JSON.stringify(total),app)
        db.prepare('INSERT INTO thread_usage VALUES(?,?,?) ON CONFLICT(app,thread) DO UPDATE SET counters=excluded.counters')
          .run(app,thread,JSON.stringify(next))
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
