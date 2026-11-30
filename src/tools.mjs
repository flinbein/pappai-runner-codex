const string = {type:'string'}
const filter = {anyOf:[string,{type:'array',items:string}]}
const timeoutMs = {type:'integer',minimum:1,maximum:86400000}
const definitions = [
  ['me','Return the id, parentId, type and name of the APP making this request.',{},[]],
  ['discover','List workspace nodes that this APP can discover. Use their IDs with pappai_help.',{},[]],
  ['help','Read the public contract of a visible node. Set features to true for all names, or select names and request their schema and documentation.',{node:string,
    features:{anyOf:[...filter.anyOf,{const:true}]}, description:{type:'boolean'}, schema:{type:'boolean'}, doc:{type:'boolean'}},['node']],
  ['call','Invoke a permitted JSON method as this APP. Inspect the feature with pappai_help. For terminal:true run pappai cli --terminal NODE METHOD [JSON] with exec_command (tty:true), then write_stdin. For pipe:true run pappai cli --pipe NODE METHOD [JSON] with redirection as needed. If both are advertised choose terminal for interaction or pipe for bytes.',{node:string,method:string,data:{},version:string,timeoutMs},['node','method']],
  ['publish','Publish an application event declared by this APP. Only event names that do not start with "$." can be published.',{event:string,data:{},version:string,to:filter,
    delivery:{enum:['none','status']},timeoutMs},['event']],
]

export const dynamicTools = definitions.map(([name,description,properties,required]) => ({
  type:'function',name:'pappai_' + name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},
}))
export const toolMethods = new Map(definitions.map(([name,,,,request]) => ['pappai_' + name,request ?? name]))
