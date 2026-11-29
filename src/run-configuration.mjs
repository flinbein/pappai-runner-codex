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
const common = {...modelSettings,mcp:settingsSchema.properties.mcp}
const method = object({
  ...modelSettings,
  description:{type:'string',maxLength:255},version:{type:'string',minLength:1},doc:string,
  inputSchema:schema,outputSchema:schema,
},['inputSchema','outputSchema'])
const methods = {type:'object',minProperties:1,maxProperties:512,propertyNames:{
  pattern:'^[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*$',not:{enum:['agent.getHistory','agent.interrupt','agent.sendMessage']},
},additionalProperties:method}
const oneShotSettings = {...object({...common,methods,events:object(modelSettings)}),
  anyOf:[{properties:{methods:{}},required:['methods']},{properties:{events:{}},required:['events']}]}
const variant = (settings,executors) => object({settings,executors},['settings','executors'])
export const runConfigurationSchema = {
  type:'object',$defs:{pattern},oneOf:[
    variant(oneShotSettings,object({mode:{const:'oneShot'},poolSize:{type:'integer',minimum:1,maximum:20},maxLifetimeMs:duration},['mode'])),
    variant(object(common),object({mode:{const:'persistent'},idleTimeoutMs:{anyOf:[duration,{type:'null'}]},
      maxRestarts:{type:'integer',minimum:0,maximum:10}},['mode'])),
  ],
}
export const persistentFeatures = {
  'agent.sendMessage':{type:'method',version:'1',description:'Queue a message for this agent.',
    schema:{input:object({input:string},['input']),output:object({accepted:{const:true}},['accepted'])}},
  'agent.getHistory':{type:'method',version:'1',description:'Read a page of user messages and final replies.',
    schema:{input:object({cursor:{type:'string',maxLength:4096},limit:{type:'integer',minimum:1,maximum:20}})}},
  'agent.interrupt':{type:'method',version:'1',description:'Interrupt the current turn.',schema:{input:object({})}},
}
