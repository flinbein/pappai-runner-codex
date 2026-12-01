import {lstat, realpath} from 'node:fs/promises'
import {dirname, join, posix} from 'node:path'

const counter = {type:'integer', minimum:0, maximum:Number.MAX_SAFE_INTEGER}
export const sessionLimit = {...counter,minimum:1}
const object = (properties, required=Object.keys(properties)) =>
  ({type:'object',properties,required,additionalProperties:false})
const nullable = schema => ({anyOf:[schema,{type:'null'}]})
const session = nullable(object({
  sessionId:{type:'string',minLength:1},
  startedAt:nullable({type:'string',format:'date-time'}),
  sizeBytes:nullable(counter),
  resetError:{type:'string'},
},['sessionId','startedAt','sizeBytes']))
const accepted = object({accepted:{const:true}})
const method = (description,output,doc) => ({type:'method',version:'1',description,doc,
  schema:{input:object({}),output}})
const event = (description,data,doc) => ({type:'event',version:'1',description,doc,schema:{data}})
const measurement = bound => ({
  type:'object',required:['sizeBytes'],properties:{sizeBytes:{type:'integer',...bound}},
})
const warningExample = {node:'.',events:{'agent.session.updated':{
  type:'object',required:['previous','current'],properties:{
    previous:{anyOf:[
      {type:'null'},
      {type:'object',required:['sizeBytes'],properties:{sizeBytes:{type:'null'}}},
      measurement({exclusiveMaximum:10485760}),
    ]},
    current:measurement({minimum:10485760}),
  },
}}}

export const sessionFeatures = {
  'agent.session':{type:'document',version:'1',description:'Inspect or reset the persistent conversation.'},
  'agent.session.get':method('Read the saved conversation metadata.',session,
    'Returns null until the first turn starts and the session is saved. The initial size is unknown. Size is the logical byte length of the current rollout file, measured after turns and compaction. An unknown size is null. A reset error means pending work is paused until a reset succeeds.'),
  'agent.session.clear':method('Request a reset of the persistent conversation.',accepted,
    'Acknowledge immediately and reset after the active turn and before the next queued turn. Repeated requests merge. The pending queue survives. If deletion fails, call this method again to retry.'),
  'agent.session.updated':event('The saved conversation metadata changed.',object({previous:session,current:session}),[
    'Add the rule below to manifest subscriptions to warn this APP on reaching 10 MiB. The rule also matches a first measurement at or above the threshold. Give it an id when adding it as a personal subscription.',
    'Use a warning threshold below maxSessionBytes. If both thresholds are reached together, the reset takes priority and the APP does not receive its own size event.',
    ['```json',JSON.stringify(warningExample,null,2),'```'].join('\n'),
  ].join('\n\n')),
  'agent.session.cleared':event('The previous saved conversation was deleted.',object({sessionId:{type:'string'}})),
}

export function sessionStartedAt(createdAt) {
  const time = new Date(createdAt * 1000)
  return Number.isSafeInteger(createdAt) && Number.isFinite(time.valueOf()) ? time.toISOString() : null
}

// Only map rollout paths reported by the isolated app-server for the current thread.
export async function sessionMeasurement(client, stateFile, sessionId) {
  const {thread} = await client.rpc('thread/read',{threadId:sessionId,includeTurns:false})
  if (thread?.id !== sessionId) throw Error('Invalid Codex session identity')
  const startedAt = sessionStartedAt(thread.createdAt)
  let sizeBytes = null
  const prefix = '/state/codex/sessions/'
  if (typeof thread.path === 'string' && thread.path.startsWith(prefix) && posix.normalize(thread.path) === thread.path) {
    const relative = thread.path.slice(prefix.length)
    const file = join(dirname(stateFile),'sessions',relative)
    try {
      if (/^[a-zA-Z0-9_./-]+$/.test(relative) && relative.endsWith('-'+sessionId+'.jsonl') && await realpath(file) === file) {
        const info = await lstat(file)
        if (info.isFile()) sizeBytes = info.size
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return {sessionId,startedAt,sizeBytes}
}
