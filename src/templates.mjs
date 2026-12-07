import {posix} from 'node:path'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import {sessionLimit} from './session.mjs'
import {contextSubscription, managedThreshold} from './context.mjs'
import {runConfigurationSchema} from './run-configuration.mjs'
import {mcpName} from './http-mcp.mjs'
import settingsSchema from '../examples/settings-schema.json' with {type:'json'}

export const templates=[
  {template:'persistentAgent',name:'Persistent agent',type:'form',description:'Keep a conversation across incoming messages.'},
  {template:'agentTasks',name:'Agent tasks',type:'form',description:'Run one-shot agent tasks for methods and matching events.'},
]
const ajv=new Ajv2020({strict:true,addUsedSchema:false,ownProperties:true})
addFormats(ajv)
const matches=ajv.compile(runConfigurationSchema)
const object=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false})
const field=(type,key,label,required=false)=>({type,key,label,required})
const warning=text=>({type:'paragraph',level:'warning',text})
const empty={instructions:'',cwd:'',model:'',effort:''}
const dialect='https://json-schema.org/draft/2020-12/schema'
const methodName={type:'string',pattern:'^[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*$',
  not:{pattern:'^agent(?:\\.|$)'}}
const contextSession={from:'parameters',select:'/data/session'}
const contextEvent='agent.session.context.updated'

function contextThresholdRule(trigger) {
  if (!trigger?.session || trigger.session.from!==contextSession.from || trigger.session.select!==contextSession.select ||
      Object.keys(trigger.session).length!==2 || Object.keys(trigger).length!==3 ||
      Object.keys(trigger.events ?? {}).length!==1 || !Object.hasOwn(trigger.events,contextEvent)) return
  const rule={node:trigger.node,events:{'agent.context.updated':trigger.events[contextEvent]}}
  if (managedThreshold(rule)!==undefined) return rule
}

function target(template,context) {
  if (!templates.some(t=>t.template===template)) throw Error('Unknown Codex template')
  const raw=context.readDenied ? undefined : context.manifest
  const mode=template==='persistentAgent' ? 'persistent' : 'oneShot'
  if (context.dictionary) {
    const dictionary=raw && Object.values(raw).every(variant=>variant?.settings && !variant.executors) ? structuredClone(raw) : {}
    const key=context.configuration && Object.hasOwn(dictionary,context.configuration) ? context.configuration : template
    const variant=Object.hasOwn(dictionary,key) && matches({settings:dictionary[key].settings}) ? dictionary[key] : undefined
    const settings=variant?.settings ?? {}
    const project = entry => Object.fromEntries([...Object.keys(empty),'imagegen'].filter(key=>Object.hasOwn(entry,key)).map(key=>[key,entry[key]]))
    const previousMethods=Object.fromEntries((settings.triggers ?? []).filter(trigger=>trigger.method && trigger.run).map(({method,run})=>{
      const {description,doc,version,schema}=settings.features?.[method] ?? {}
      return [method,{...project(run),description,doc,version,inputSchema:schema?.input,outputSchema:schema?.output}]
    }))
    const previousEvent=(settings.triggers ?? []).find(trigger=>trigger.events!==undefined && trigger.run)
    const base={run:{}}
    const managed=(settings.triggers ?? []).map(contextThresholdRule).find(Boolean)
    if (managed) base.subscriptions=[managed]
    return {base,key,mode,dictionary,variant,previousEvent,legacy:!!raw && !Object.keys(dictionary).length,
      old:variant && {settings:{...project(settings),mcp:settings.mcp,trackContext:settings.trackContext,
        maxSessionBytes:settings.maxSessionBytes,...(mode==='oneShot' && {methods:previousMethods,events:previousEvent && project(previousEvent.run)})}}}
  }
  const named=raw?.run && typeof raw.run.type!=='string'
  const base=named ? structuredClone(raw) : {run:{}}
  const keys=Object.keys(base.run).filter(key=>{
    const {templateData,...variant}=base.run[key]
    return variant.executors?.mode===mode && matches(variant)
  })
  let key=keys.includes(context.configuration) ? context.configuration :
    keys.includes(template) ? template : keys.length===1 ? keys[0] : ''
  const old=key ? base.run[key] : undefined
  if (!key) {
    key=template
    for (let i=2;Object.hasOwn(base.run,key);i++) key=template+i
  }
  return {base,key,old,mode,legacy:!!raw && !named}
}

function handlerFields(models) {
  const catalog=new Map()
  for (const model of models) {
    if (typeof model.model!=='string' || !model.model || model.hidden) continue
    const efforts=model.supportedReasoningEfforts?.map(e=>e.reasoningEffort)
      .filter(e=>settingsSchema.properties.effort.enum.includes(e)) ?? []
    catalog.set(model.model,{label:model.displayName || model.model,efforts,isDefault:model.isDefault})
  }
  const defaultEfforts=[...catalog.values()].find(m=>m.isDefault)?.efforts ?? []
  const allowed=new Map([['',defaultEfforts],...[...catalog].map(([key,m])=>[key,m.efforts])])
  const choices=[{value:'',label:'Default'},...[...catalog].map(([value,m])=>({value,label:m.label}))]
  const efforts=[...new Set([...allowed.values()].flat())]
  const elements=[field('textarea','instructions','Instructions'),field('directory','cwd','Working directory',true),{...field('select','model','Model'),choices},
    {...field('select','effort','Reasoning effort'),choices:[{value:'',label:'Default'},...efforts.map(value=>({
      value,label:value,visibleWhen:{select:'/model',in:[...allowed].filter(([,list])=>list.includes(value)).map(([key])=>key)}}))]},
    field('checkbox','imagegen','Generate images')]
  const properties={cwd:{type:'string',pattern:'^/',minLength:1},instructions:{type:'string'},model:{enum:[...allowed.keys()]},effort:{enum:['',...efforts]},
    imagegen:{type:'boolean'}}
  const allOf=[...allowed].map(([key,list])=>({if:key==='' ? {properties:{model:{const:''}}} :
    {properties:{model:{const:key}},required:['model']},then:{properties:{effort:{enum:['',...list]}}}}))
  return {elements,properties,allOf}
}

function descriptor(template,context,models) {
  const {base,old,legacy,previousEvent}=target(template,context)
  const {elements:fields,properties,allOf}=handlerFields(models)
  const elements=[]
  if (context.readDenied) elements.push(warning('The current manifest is unavailable. Applying replaces it using only this form.'))
  if (legacy) elements.push(warning('Applying replaces the existing legacy manifest.'))
  if (context.file || context.fileSource) elements.push(warning('Applying saves inline JSON and stops tracking the manifest file.'))
  if (!models.length) elements.push(warning('The Codex model catalog is unavailable. Default uses the runtime settings.'))
  const settings=old?.settings ?? {}
  function handler(value={},imagegenDefault=false) {
    const data={...empty}
    for (const key of Object.keys(data)) {
      if (typeof value[key]==='string') data[key]=value[key]
      else if (key==='instructions' && typeof value.instructions?.value==='string') data.instructions=value.instructions.value
    }
    if (context.file) data.cwd=posix.resolve(posix.dirname(context.file),data.cwd || '.')
    return {...data,imagegen:value.imagegen===true || imagegenDefault}
  }
  const patternWarning=warning('Applying this form replaces Pattern instructions with plain text and removes substitutions.')
  const isPattern=handler=>handler && typeof handler.instructions==='object'
  const handlers=[settings,...Object.values(settings.methods ?? {}),settings.events].filter(Boolean)
  if (handlers.some(h=>['model','effort'].some(k=>typeof h[k]==='object')))
    elements.push(warning('Applying replaces model and reasoning effort Patterns in the edited fields.'))
  const handlerSchema={...object(properties,['cwd']),allOf}
  if (template==='persistentAgent') {
    elements.push(fields[0],...(isPattern(settings) ? [patternWarning] : []),...fields.slice(1))
    const trackContext = settings.trackContext === true
    const threshold = base.subscriptions?.map(managedThreshold).find(value=>value!==undefined)
    elements.push({...field('integer','maxSessionBytes','Maximum session size (bytes)'),minimum:1,
      description:'Leave empty to keep the conversation without a size limit.'},field('checkbox','trackContext','Track context window'),
      {type:'block',key:'contextWarning',visibleWhen:{select:'/trackContext',in:[true]},elements:[
        field('checkbox','enabled','Notify the agent when context reaches a threshold'),
        {...field('number','percent','Context threshold (%)',true),visibleWhen:{select:'/enabled',in:[true]}},
      ]})
    const selectedMcp=settings.mcp?.profile ?? []
    const names=context.dictionary ? [...new Set([...(context.mcpNames ?? []),...selectedMcp])].filter(name=>mcpName.test(name)) : []
    if (names.length) elements.push({type:'block',key:'mcpProfile',label:'MCP servers',elements:names.map(name=>field('checkbox',name,name))})
    return {elements,formData:{...handler(settings,!old),...(names.length && {mcpProfile:Object.fromEntries(names.map(name=>[name,selectedMcp.includes(name)]))}),
      ...(settings.maxSessionBytes!==undefined && {maxSessionBytes:settings.maxSessionBytes}),trackContext,contextWarning:{enabled:trackContext && threshold!==undefined,
      percent:threshold===undefined ? 50 : threshold*100}},
      schema:{...handlerSchema,properties:{...properties,...(names.length && {mcpProfile:object(Object.fromEntries(names.map(name=>[name,{type:'boolean'}])))}),
        maxSessionBytes:sessionLimit,trackContext:{type:'boolean'},contextWarning:{
        ...object({enabled:{type:'boolean'},percent:{type:'number',exclusiveMinimum:0,exclusiveMaximum:100}}),
        if:{required:['enabled'],properties:{enabled:{const:true}}},then:{required:['percent'],properties:{percent:{}}},
      }}}}
  }
  const schemaValue={anyOf:[{type:'object'},{type:'boolean'}]}
  const rowSchema={...object({name:methodName,description:{type:'string',maxLength:255},...properties,
    inputSchema:schemaValue,outputSchema:schemaValue},['name','cwd']),allOf}
  const methods=Object.entries(settings.methods ?? {}).map(([name,m])=>({name,description:m.description ?? '',...handler(m),
    ...(m.inputSchema!==undefined && {inputSchema:m.inputSchema}),...(m.outputSchema!==undefined && {outputSchema:m.outputSchema})}))
  const newItem={name:'',description:'',...empty,imagegen:true}
  const eventFields=context.dictionary ? [field('text','node','Source node selector'),field('text','event','Event name or pattern',true)] : []
  elements.push({type:'array',key:'methods',label:'Methods',required:true,addLabel:'Add method',newItem,item:{type:'object',
    elements:[field('text','name','Method name',true),field('text','description','Description'),fields[0],
      ...(Object.values(settings.methods ?? {}).some(isPattern) ? [patternWarning] : []),...fields.slice(1),
      {...field('json','inputSchema','Input schema'),schema:dialect},{...field('json','outputSchema','Output schema'),schema:dialect}]}},
    field('checkbox','handleIncomingEvents','Handle incoming events'),{type:'block',key:'events',label:'Incoming events',
      visibleWhen:{select:'/handleIncomingEvents',in:[true]},elements:[...eventFields,fields[0],...(isPattern(settings.events) ? [patternWarning] : []),...fields.slice(1)]})
  const formData={methods:old && methods.length ? methods : [{...newItem,name:'run'}],handleIncomingEvents:!!settings.events,
    events:{...handler(settings.events,!old),...(context.dictionary && {
      node:typeof previousEvent?.node==='string' ? previousEvent.node : '',
      event:typeof previousEvent?.events==='string' ? previousEvent.events : '',
    })}}
  const eventSchema=context.dictionary ? {...handlerSchema,properties:{...properties,node:{type:'string'},event:{type:'string',minLength:1}},
    required:['cwd','event']} : handlerSchema
  const schema={...object({methods:{type:'array',items:rowSchema,maxItems:512},handleIncomingEvents:{type:'boolean'},events:{}},['methods','handleIncomingEvents']),
    if:{properties:{handleIncomingEvents:{const:true}}},then:{required:['events'],properties:{events:eventSchema}},
    else:{properties:{methods:{type:'array',minItems:1}}}}
  return {elements,formData,schema}
}

export function templateForm(template,context={},models=[]) { return descriptor(template,context,models) }
export function generateTemplate(template,data,context={},models=[]) {
  const {base,key,old,mode,dictionary,variant:previous,previousEvent}=target(template,context)
  const schema=descriptor(template,context,models).schema
  const validate=ajv.compile(schema)
  ajv.removeSchema(schema)
  if (!validate(data)) throw Error((validate.errors[0].instancePath || '/')+' '+validate.errors[0].message)
  const settings={...old?.settings}
  function handler(row={}) {
    return {...Object.fromEntries(Object.keys(empty).filter(k=>row[k]).map(k=>[k,row[k]])),
      ...(row.imagegen===true && {imagegen:true})}
  }
  if (mode==='persistent') {
    for (const key of Object.keys(empty)) delete settings[key]
    delete settings.imagegen
    Object.assign(settings,handler(data))
    if (data.maxSessionBytes===undefined) delete settings.maxSessionBytes
    else settings.maxSessionBytes=data.maxSessionBytes
    if (data.trackContext) settings.trackContext=true
    else delete settings.trackContext
    if (data.mcpProfile)
      settings.mcp={...settings.mcp,profile:Object.keys(data.mcpProfile).filter(name=>data.mcpProfile[name]===true)}
    const threshold = data.trackContext && data.contextWarning?.enabled ? data.contextWarning.percent/100 : undefined
    const rules = base.subscriptions ?? []
    let inserted = false
    const subscriptions = rules.flatMap(rule=>{
      if (managedThreshold(rule)===undefined) return [rule]
      if (threshold===undefined || inserted) return []
      inserted=true
      return [contextSubscription(threshold)]
    })
    if (threshold!==undefined && !inserted) subscriptions.push(contextSubscription(threshold))
    if (subscriptions.length || base.subscriptions) base.subscriptions=subscriptions
  } else {
    const previous=settings.methods ?? {}
    const methods=Object.create(null)
    for (const [index,row] of data.methods.entries()) {
      const path='/methods/'+index
      if (Object.hasOwn(methods,row.name)) throw Error(path+'/name duplicates another method')
      const method={...handler(row)}
      if (row.description) method.description=row.description
      if (Object.hasOwn(previous,row.name)) {
        for (const key of ['version','doc']) if (Object.hasOwn(previous[row.name],key)) method[key]=previous[row.name][key]
      }
      for (const key of ['inputSchema','outputSchema']) if (Object.hasOwn(row,key)) {
        try {
          if (row[key]?.$async) throw Error('Async schemas are unsupported')
          ajv.compile(row[key])
          if (typeof row[key]==='object') ajv.removeSchema(row[key])
        } catch { throw Error(path+'/'+key+' must be a valid supported JSON Schema') }
        method[key]=row[key]
      }
      methods[row.name]=method
    }
    delete settings.methods
    if (data.methods.length) settings.methods={...methods}
    delete settings.events
    if (data.handleIncomingEvents) settings.events=handler(data.events)
  }
  if (dictionary) {
    const previousSettings=previous?.settings ?? {}
    let updated
    if (mode==='persistent') {
      updated={...previousSettings}
      for (const name of [...Object.keys(empty),'imagegen','maxSessionBytes','trackContext','mcp']) delete updated[name]
      for (const [name,value] of Object.entries(settings)) if (value!==undefined) updated[name]=value
      const rule=base.subscriptions?.find(value=>managedThreshold(value)!==undefined)
      const triggers=(previousSettings.triggers ?? []).filter(trigger=>!contextThresholdRule(trigger))
      if (rule) triggers.push({node:rule.node,session:contextSession,events:{[contextEvent]:rule.events['agent.context.updated']}})
      if (triggers.length || previousSettings.triggers) updated.triggers=triggers
    } else {
      const triggers=(previousSettings.triggers ?? []).filter(trigger=>trigger!==previousEvent && !(trigger.method && trigger.run))
      const features={...previousSettings.features}
      for (const trigger of previousSettings.triggers ?? []) if (trigger.method && trigger.run) delete features[trigger.method]
      for (const [name,value] of Object.entries(settings.methods ?? {})) {
        const {description,doc,version,inputSchema,outputSchema,...run}=value
        if (Object.hasOwn(features,name)) throw Error('A different route already owns '+name)
        features[name]={type:'method',version:version ?? '1',description:description ?? name,...(doc && {doc}),
          schema:{...(inputSchema!==undefined && {input:inputSchema}),...(outputSchema!==undefined && {output:outputSchema})}}
        triggers.push({method:name,run})
      }
      if (settings.events) triggers.push({events:data.events.event,...(data.events.node && {node:data.events.node}),run:settings.events})
      updated={...previousSettings,features,triggers}
    }
    if (!matches({settings:updated})) throw Error('Generated Codex configuration exceeds runner limits')
    return Object.fromEntries([...Object.entries(dictionary).filter(([name])=>name!==key),[key,{...previous,settings:updated}]])
  }
  const variant={settings,executors:old?.executors ?? {mode}}
  if (!matches(variant)) throw Error('Generated Codex configuration exceeds runner limits')
  base.run[key]={...old,...variant}
  return base
}
