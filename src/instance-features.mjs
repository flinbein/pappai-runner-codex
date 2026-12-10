import { contextFeatures, contextGetFeature } from './context.mjs'
import { persistentFeatures } from './run-configuration.mjs'
import { modelFeatures, modelMethods, sessionModelFeatures } from './model.mjs'
import { usageUpdated } from './usage.mjs'

const session={type:'string',minLength:1,maxLength:4096}
const accepted={type:'object',properties:{accepted:{const:true}},required:['accepted'],additionalProperties:false}
const empty={type:'object',additionalProperties:false}
const scoped=schema=>({...schema,properties:{...schema.properties,session},required:[...schema.required ?? [],'session']})
export const chatMethods=new Map([
  ['agent.session.sendMessage','agent.sendMessage'],
  ['agent.session.getHistory','agent.getHistory'],
  ['agent.session.interrupt','agent.interrupt'],
  ['agent.session.status.get','agent.status.get'],
  ['agent.session.get','agent.session.get'],
  ['agent.session.clear','agent.session.clear'],
  ['agent.session.context.get','agent.context.get'],
  ['agent.session.context.compact','agent.context.compact'],
  ['agent.session.context.compaction.get','agent.context.compaction.get'],
])
export const sessionEvents=new Map([
  ['agent.historyChanged','agent.session.historyChanged'],
  ['agent.status.updated','agent.session.status.updated'],
  ['agent.session.updated','agent.session.updated'],
  ['agent.session.cleared','agent.session.cleared'],
  ['agent.context.updated','agent.session.context.updated'],
  ['agent.context.compaction.updated','agent.session.context.compaction.updated'],
])
const features={...persistentFeatures,...contextFeatures}
const contextRoot='agent.session.context'
const namedFeatures={
  'agent.usage.updated':usageUpdated,
  ...modelFeatures,
  ...sessionModelFeatures,
  ...Object.fromEntries(Object.entries(modelMethods).map(([name,{settingsKeys,...feature}])=>[name,feature])),
  'agent.session':{type:'document',version:'1',description:'Use and manage named Codex sessions.'},
  'agent.session.status':{type:'document',version:'1',description:'Read the current state of a named session.'},
  [contextRoot]:contextFeatures['agent.context'],
  [contextRoot+'.compaction']:{type:'document',version:'1',description:'Inspect context compaction for a named session.'},
  ...Object.fromEntries([...chatMethods].filter(([,name])=>features[name] || name==='agent.context.get').map(([name,legacy])=>{
    const feature=legacy==='agent.context.get' ? contextGetFeature : features[legacy]
    return [name,{...feature,schema:{...feature.schema,input:scoped(feature.schema.input)}}]
  })),
  ...Object.fromEntries([...sessionEvents].filter(([name])=>features[name]).map(([legacy,name])=>{
    const feature=features[legacy]
    return [name,{...feature,schema:{data:scoped(feature.schema.data)}}]
  })),
  'agent.session.list':{type:'method',version:'1',description:'List the APP\'s named sessions.',
    schema:{input:empty,output:{type:'object',properties:{sessions:{type:'array',items:session}},required:['sessions'],additionalProperties:false}}},
  'agent.session.delete':{type:'method',version:'1',description:'Delete a named session and its queued work.',
    schema:{input:scoped(empty),output:accepted}},
  'agent.session.deleteAll':{type:'method',version:'1',description:'Delete all named sessions and their queued work.',
    schema:{input:empty,output:accepted}},
  'agent.session.deleted':{type:'event',version:'1',description:'A named session was deleted.',schema:{data:scoped(empty)}},
}
const isContext=name=>name===contextRoot || name.startsWith(contextRoot+'.')
export const instanceFeatures=Object.fromEntries(Object.entries(namedFeatures).filter(([name])=>!isContext(name)))
export const conditionalInstanceFeatures={trackContext:Object.fromEntries(Object.entries(namedFeatures)
  .filter(([name])=>isContext(name)))}
