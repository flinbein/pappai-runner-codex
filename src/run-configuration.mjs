import {sessionFeatures, sessionLimit} from './session.mjs'
import {modelFeatures} from './model.mjs'
import settingsSchema from '../examples/settings-schema.json' with {type:'json'}

const object = (properties,required=[]) => ({type:'object',properties,required,additionalProperties:false})
const string = {type:'string'}
const schema = {anyOf:[{type:'object'},{type:'boolean'}]}
const duration = {type:'integer',minimum:1,maximum:2147483647}
const patternRef = {$ref:'#/$defs/pattern'}
const pointer = {type:'string',pattern:'^(?:/(?:[^~/]|~[01])*)*$'}
const pattern = {anyOf:[string,
  object({value:patternRef,replace:{type:'object',additionalProperties:patternRef}},['value','replace']),
  object({select:pointer,from:{enum:['options','parameters']}},['select','from']),
  object({select:pointer,from:{const:'configuration'},resolve:{const:true}},['select','from']),
]}
const patterned = literal => ({anyOf:[literal,{type:'object',allOf:[patternRef]}]})
const modelSettings = {
  model:patterned(settingsSchema.properties.model),
  effort:patterned(settingsSchema.properties.effort),
  instructions:patternRef,
}
const launchSettings = {...modelSettings,cwd:{type:'string',minLength:1},imagegen:settingsSchema.properties.imagegen}
const mcp = settingsSchema.properties.mcp
const method = object({
  ...launchSettings,
  description:{type:'string',maxLength:255},version:{type:'string',minLength:1},doc:string,
  inputSchema:schema,outputSchema:schema,
})
const methods = {type:'object',minProperties:1,maxProperties:512,propertyNames:{
  pattern:'^[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*$',not:{enum:['agent.getHistory','agent.interrupt','agent.sendMessage','agent.usage.get','agent.usage.clear']},
},additionalProperties:method}
const oneShotSettings = {...object({...modelSettings,mcp,methods,events:object(launchSettings)}),
  anyOf:[{properties:{methods:{}},required:['methods']},{properties:{events:{}},required:['events']}]}
const variant = (settings,executors) => object({settings,executors},['settings','executors'])

const namePattern = {type:'string',minLength:1}
const selector = {anyOf:[namePattern,{type:'boolean'}]}
const selectorList = {anyOf:[selector,{type:'array',items:selector}]}
const eventSelector = {anyOf:[selectorList,{type:'object',additionalProperties:schema}]}
const trackAction = {enum:['enqueue','replace','remove','steer','ignore']}
const track = object({key:patternRef,absent:trackAction,pending:trackAction,processing:trackAction},['key'])
const eventFilter = {node:selectorList,events:eventSelector}
const subscriptions = {type:'object',maxProperties:512,propertyNames:{minLength:1,maxLength:255},
  additionalProperties:object({...eventFilter,track},['events'])}
export const runtimeSubscriptionsSchema = {...subscriptions,$defs:{pattern}}
const environment = {type:'object',additionalProperties:patternRef}
const launch = {...launchSettings,env:environment}
const feature = object({
  type:{enum:['document','method','event']},version:string,description:string,doc:string,
  pipe:{type:'boolean'},terminal:{const:false},
  schema:object({input:schema,output:schema,data:schema}),
},['type'])
const features = {type:'object',propertyNames:{
  pattern:'^[A-Za-z0-9_$-]+(?:\\.[A-Za-z0-9_$-]+)*$',not:{pattern:'^(?:agent|\\$)(?:\\.|$)'},
},additionalProperties:feature}
const instanceSettings = object({
  ...launch,mcp,subscriptions,features,trackContext:{type:'boolean'},
  maxSessions:sessionLimit,maxConcurrentTurns:sessionLimit,maxSessionBytes:sessionLimit,
  triggers:{type:'array',items:{oneOf:[
    object({method:namePattern,session:patternRef},['method','session']),
    object({method:namePattern,run:object(launch)},['method','run']),
    object({...eventFilter,session:patternRef,track},['events','session']),
    object({...eventFilter,run:object(launch)},['events','run']),
    object({...eventFilter,track},['events','track']),
  ]}},
})
export const runConfigurationSchema = {
  type:'object',$defs:{pattern},oneOf:[
    variant(oneShotSettings,object({mode:{const:'oneShot'},poolSize:{type:'integer',minimum:1,maximum:20},maxLifetimeMs:duration},['mode'])),
    variant(object({...launchSettings,mcp,trackContext:{type:'boolean'},maxSessionBytes:sessionLimit}),object({mode:{const:'persistent'},idleTimeoutMs:{anyOf:[duration,{type:'null'}]},
      maxRestarts:{type:'integer',minimum:0,maximum:10}},['mode'])),
    object({settings:instanceSettings},['settings']),
  ],
}
const messageId = {type:'string',minLength:1,maxLength:4096}
const status = object({status:{enum:['idle','working']},sender:string},['status'])
const message = object({id:messageId,role:{enum:['user','assistant','event','method']},text:string,
  sender:string,truncated:{const:true}},['id','role','text'])
export const persistentFeatures = {
  ...sessionFeatures,
  ...modelFeatures,
  'agent.sendMessage':{type:'method',version:'1',description:'Send a message to this agent.',
    schema:{input:object({input:string},['input']),output:object({accepted:{const:true},messageId},['accepted','messageId'])}},
  'agent.getHistory':{type:'method',version:'1',description:'Read a chronological page of chat history.',
    schema:{input:{...object({before:messageId,after:messageId,limit:{type:'integer',minimum:1,maximum:20}}),
      not:{properties:{before:{},after:{}},required:['before','after']}},
      output:object({messages:{type:'array',items:message},hasMoreBefore:{type:'boolean'},hasMoreAfter:{type:'boolean'}},
        ['messages','hasMoreBefore','hasMoreAfter'])}},
  'agent.interrupt':{type:'method',version:'1',description:'Interrupt the current turn.',
    schema:{input:object({}),output:object({interrupted:{const:true}},['interrupted'])}},
  'agent.status.get':{type:'method',version:'1',description:'Read the current chat status.',schema:{input:object({}),output:status}},
  'agent.status.updated':{type:'event',version:'1',description:'The chat status changed.',schema:{data:status}},
  'agent.historyChanged':{type:'event',version:'1',description:'New chat history is available.',schema:{data:object({})}},
}
