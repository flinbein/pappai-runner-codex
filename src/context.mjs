import {readFileSync, renameSync, writeFileSync} from 'node:fs'

const empty = {type:'object', additionalProperties:false}
const nullable = schema => ({anyOf:[schema,{type:'null'}]})
const snapshot = nullable({
  type:'object', additionalProperties:false, required:['usedTokens','windowTokens','ratio'],
  properties:{
    usedTokens:{type:'integer',minimum:0},
    windowTokens:nullable({type:'integer',minimum:1}),
    ratio:nullable({type:'number',minimum:0,maximum:1}),
  },
})

const description = 'Notify the agent when context reaches a threshold'
export function contextSubscription(ratio) {
  const measure = bound => ({
    type:'object',required:['ratio'],properties:{ratio:{type:'number',...bound}},
  })
  return {description,node:'.',events:{
    'agent.context.updated':{
      type:'object',required:['previous','current'],
      properties:{previous:measure({exclusiveMaximum:ratio}),current:measure({minimum:ratio})},
    },
  }}
}

export function managedThreshold(rule) {
  const ratio = rule?.events?.['agent.context.updated']?.properties?.current?.properties?.ratio?.minimum
  if (typeof ratio !== 'number' || !(ratio > 0 && ratio < 1)) return
  const sorted = (key,value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])) : value
  if (JSON.stringify(rule,sorted) === JSON.stringify(contextSubscription(ratio),sorted)) return ratio
}

export const contextFeatures = {
  'agent.context':{type:'document',version:'1',description:'Inspect and compact the current model context.'},
  'agent.context.get':{type:'method',version:'1',description:'Read the last context measurement.',
    schema:{input:empty,output:snapshot}},
  'agent.context.compact':{type:'method',version:'1',description:'Request context compaction at the next turn boundary.',
    schema:{input:empty,output:{type:'object',required:['accepted'],properties:{accepted:{const:true}},additionalProperties:false}}},
  'agent.context.compaction.get':{type:'method',version:'1',description:'Read the time of the last successful compaction.',
    schema:{input:empty,output:{type:'object',required:['lastCompactedAt'],additionalProperties:false,
      properties:{lastCompactedAt:nullable({type:'string',format:'date-time'})}}}},
  'agent.context.updated':{type:'event',version:'1',description:'The latest context measurement changed.',
    doc:[
      'Add this rule to manifest subscriptions to deliver an upward crossing of 50% to the APP. The source selector "." means the APP itself.',
      'The ratio ranges from 0 to 1. The first measurement has previous: null and does not match. After a drop below 0.5, the next upward crossing matches again.',
      'For a personal subscription, add an id to the rule and pass it in {"subscriptions":[...]} to $.subscriptions.add.',
      [String.fromCharCode(96).repeat(3)+'json',JSON.stringify(contextSubscription(0.5),null,2),String.fromCharCode(96).repeat(3)].join('\n'),
    ].join('\n\n'),
    schema:{data:{type:'object',additionalProperties:false,required:['previous','current'],
      properties:{previous:snapshot,current:snapshot}}}},
}

export class ContextMeasurements {
  constructor(file, threadId, publish) {
    this.file = file + '.context'
    this.threadId = threadId
    this.publish = publish
    this.current = null
    this.lastCompactedAt = null
    try {
      const saved = JSON.parse(readFileSync(this.file,'utf8'))
      if (saved.threadId === threadId) {
        this.current = saved.current
        this.lastCompactedAt = saved.lastCompactedAt
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  save() {
    const {threadId,current,lastCompactedAt} = this
    writeFileSync(this.file+'.tmp',JSON.stringify({threadId,current,lastCompactedAt}),{mode:0o600})
    renameSync(this.file+'.tmp',this.file)
  }

  observe(method, params) {
    if (params?.threadId !== this.threadId) return
    if (method === 'item/completed' && params.item?.type === 'contextCompaction') {
      this.lastCompactedAt = new Date().toISOString()
      this.save()
    }
    if (method !== 'thread/tokenUsage/updated') return
    const {last,modelContextWindow} = params.tokenUsage ?? {}
    const usedTokens = last?.totalTokens
    if (!Number.isSafeInteger(usedTokens) || usedTokens < 0) return
    const windowTokens = Number.isSafeInteger(modelContextWindow) && modelContextWindow > 0 ? modelContextWindow : null
    const previous = this.current
    if (previous?.usedTokens === usedTokens && previous.windowTokens === windowTokens) return
    this.current = {usedTokens,windowTokens,ratio:windowTokens === null ? null : Math.min(1,usedTokens/windowTokens)}
    this.save()
    this.publish({previous,current:this.current})
  }
}
