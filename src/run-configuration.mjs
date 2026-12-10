import {sessionFeatures, sessionLimit} from './session.mjs'
import {modelFeatures} from './model.mjs'
import {usageUpdated} from './usage.mjs'
import settingsSchema from '../examples/settings-schema.json' with {type:'json'}

const object = (properties,required=[]) => ({type:'object',properties,required,additionalProperties:false})
const string = {type:'string'}
const schema = {anyOf:[{type:'object'},{type:'boolean'}]}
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

const namePattern = {type:'string',minLength:1}
const selector = {anyOf:[namePattern,{type:'boolean'}]}
const selectorList = {anyOf:[selector,{type:'array',items:selector}]}
const eventSelector = {anyOf:[selectorList,{type:'object',additionalProperties:schema}]}
const trackAction = {enum:['enqueue','replace','remove','steer','ignore']}
const track = object({key:patternRef,absent:trackAction,pending:trackAction,processing:trackAction},['key'])
const batch = object({key:patternRef},['key'])
const eventFilter = {node:selectorList,events:eventSelector}
const subscriptionNameSchema = {type:'string',minLength:1,maxLength:255}
const subscriptions = {type:'object',maxProperties:512,propertyNames:subscriptionNameSchema,
  additionalProperties:object({...eventFilter,track,batch},['events'])}
export const sessionSubscriptionSchema = object({...eventFilter,track,batch,
  description:{type:'string',maxLength:4096,description:'Optional reference information. Read it with the subscription tool. It is never included in events.'},
  instruction:{type:['string','null'],maxLength:128,description:'Optional instruction that the agent receives in subscriptionReasons every time an event is delivered for this subscription. Use a file path for longer instructions.'},
},['events'])
export const runtimeSubscriptionsSchema = {...subscriptions,additionalProperties:sessionSubscriptionSchema,$defs:{pattern}}
export const sessionSubscriptionRequestSchema = {...object({
  operation:{enum:['list','get','create','remove']},
  name:subscriptionNameSchema,
  subscription:sessionSubscriptionSchema,
},['operation']),$defs:{pattern}}
const environment = {type:'object',additionalProperties:patternRef}
const launch = {...launchSettings,env:environment}
const featureMetadata = {version:string,description:string,doc:string}
const schemas = {input:schema,output:schema,data:schema}
const feature = {oneOf:[
  object({type:{const:'method'},...featureMetadata,schema:object(schemas,['output'])},['type','schema']),
  object({type:{enum:['document','event']},...featureMetadata,schema:object(schemas)},['type']),
]}
const features = {type:'object',propertyNames:{
  pattern:'^[A-Za-z0-9_$-]+(?:\\.[A-Za-z0-9_$-]+)*$',not:{pattern:'^(?:agent|\\$)(?:\\.|$)'},
},additionalProperties:feature}
const instanceSettings = object({
  ...launch,mcp,subscriptions,features,trackContext:{type:'boolean'},
  maxSessions:sessionLimit,maxConcurrentTurns:sessionLimit,maxSessionBytes:sessionLimit,
  triggers:{type:'array',items:{oneOf:[
    object({method:namePattern,run:object(launch)},['method','run']),
    object({...eventFilter,session:patternRef,track,batch},['events','session']),
    object({...eventFilter,run:object(launch)},['events','run']),
    object({...eventFilter,track},['events','track']),
  ]}},
})
export const runConfigurationSchema = {
  ...object({settings:instanceSettings},['settings']),
  $defs:{pattern},
  examples:[{settings:{
    cwd:'/workspace',
    instructions:'Summarize incoming messages and answer report requests.',
    features:{'reports.generate':{type:'method',version:'1',description:'Generate a report.',
      schema:{input:{type:'object'},output:{type:'object',properties:{summary:{type:'string'}},
        required:['summary'],additionalProperties:false}}}},
    triggers:[
      {node:'./**',events:'message.received',session:{from:'parameters',select:'/data/chatId'}},
      {method:'reports.generate',run:{instructions:'Summarize the method input as a report.'}},
    ],
  }}],
}
export const manifestDocumentation = [
  '## Codex runner',
  'Set shared launch defaults in `settings`: `cwd`, `model`, `effort`, `instructions` and `env`. Named sessions save their model and effort at creation. Use `agent.model.set` to change the defaults for future sessions and `agent.session.model.set` to change an existing session. A one-shot `run` can override individual launch settings. The APP needs an authorized Codex PROFILE whose scope includes the APP. The working directory and files must be accessible to the APP.',
  'Use `triggers[].session` on an event trigger with a literal name or a Pattern to create or resume a conversation. Use `node` to select the sender and `events` to match a name, an ordered selector list, or a name-to-data-schema map. A Pattern can read `/data` for events, `/input` for calls and `/caller` for the sender. A session must have a nonempty name. Users can also send text to a session with `agent.session.sendMessage({session,input})`.',
  'Define base named subscriptions in `settings.subscriptions`. They route future events to existing sessions. Use a trigger with `session` to start a conversation from its first event. A session receives an event once even if multiple rules match. Use an optional `track` on a session trigger or a subscription to pick an action based on whether tracked work is `absent`, `pending` or `processing`. Its `key` is a Pattern scoped to the sender. Each state defaults to `ignore`. Use `enqueue` for a new job, `replace` or `remove` for pending work, and `steer` for a processing turn. Trigger rules take precedence over subscriptions for the same session. Conflicting rules at the same precedence leave the queue unchanged. A trigger with only a filter and `track` can target previously tracked work without creating sessions.',
  'Use `batch.key` on a session event trigger or subscription to group up to 10 consecutive queued events from the same sender and session. A free session waits up to 200 ms from the first event. A busy session takes ready backlog when its turn ends. Trigger batch keys take precedence over subscription keys. An unavailable or conflicting key delivers the event separately. Each event retains its own `track.key` in the active batch.',
  'Declare callable methods in `settings.features` and give each method exactly one trigger with `run`. The one-shot agent receives the call data and instructions, can call other methods and returns the final JSON result according to the required `schema.output`. Use `schema.input` to validate arguments. Only named sessions have the subscription tool. Feature names under `agent` and `$` are reserved.',
  'Configure MCP once with `settings.mcp`. Select connections from the APP’s PROFILE by name with `mcp.profile`. Use `mcp.servers` for APP-local HTTP URLs. Keep connection names unique. The APP needs network permission for HTTP connections, and PROFILE connections follow the applicable PROFILE policy. Shared launch controls include `maxSessions` (default 100), `maxConcurrentTurns` (default 10) and the optional `maxSessionBytes`.',
].join('\n\n')

const messageId = {type:'string',minLength:1,maxLength:4096}
const status = object({status:{enum:['idle','working']},sender:string},['status'])
const message = object({id:messageId,role:{enum:['user','assistant','event','method']},text:string,
  sender:string,truncated:{const:true}},['id','role','text'])
export const persistentFeatures = {
  'agent.usage.updated':usageUpdated,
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
