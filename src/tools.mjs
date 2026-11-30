const string = {type:'string'}
const filter = {anyOf:[string,{type:'array',items:string}]}
const timeoutMs = {type:'integer',minimum:1,maximum:86400000}
const size = {type:'integer',minimum:1,maximum:1000}
const streamId = {id:string}
const definitions = [
  ['shell','Run a shell command in the configured APP working directory inside its pappai filesystem sandbox. Returns exitCode, stdout and stderr.',{command:{type:'string',minLength:1,maxLength:65536}},['command']],
  ['me','Return the id, parentId, type and name of the APP making this request.',{},[]],
  ['discover','List workspace nodes that this APP can discover. Use their IDs with pappai_help.',{},[]],
  ['help','Read the public contract of a visible node. Set features to true for all names, or select names and request their schema and documentation.',{node:string,
    features:{anyOf:[...filter.anyOf,{const:true}]}, description:{type:'boolean'}, schema:{type:'boolean'}, doc:{type:'boolean'}},['node']],
  ['call','Invoke a permitted JSON method on a workspace node as this APP. Use pappai_stream_open for terminal or pipe methods.',{node:string,method:string,data:{},version:string,timeoutMs},['node','method']],
  ['publish','Publish an application event declared by this APP. Only event names that do not start with "$." can be published.',{event:string,data:{},version:string,to:filter,
    delivery:{enum:['none','status']},timeoutMs},['event']],
  ['stream_open','Start a permitted method in an advertised stream mode. Returns the call id.',{node:string,method:string,input:{},mode:{enum:['pipe','terminal']},cols:size,rows:size},['node','method','mode'],'stream.open'],
  ['stream_read','Wait for an output chunk {channel,data} in base64, or {exitCode} when the call finishes.',streamId,['id'],'stream.read'],
  ['stream_write','Write a base64-encoded chunk to the call input.',{...streamId,data:{type:'string',maxLength:48*1024}},['id','data'],'stream.write'],
  ['stream_close_input','Finish writing stdin to a pipe call. Output can still be read.',streamId,['id'],'stream.closeInput'],
  ['stream_resize','Set the terminal size in character cells.',{...streamId,cols:size,rows:size},['id','cols','rows'],'stream.resize'],
  ['stream_cancel','Cancel the active call and release its resources.',streamId,['id'],'stream.cancel'],
]

export const dynamicTools = definitions.map(([name,description,properties,required]) => ({
  type:'function',name:'pappai_' + name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},
}))
export const toolMethods = new Map(definitions.map(([name,,,,request]) => ['pappai_' + name,request ?? name]))
