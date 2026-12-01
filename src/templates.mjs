import {posix} from 'node:path'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import {sessionLimit} from './session.mjs'
import {contextSubscription, managedThreshold} from './context.mjs'
import {runConfigurationSchema} from './run-configuration.mjs'
import settingsSchema from '../examples/settings-schema.json' with {type:'json'}

export const templates=[
  {template:'persistentAgent',name:'Persistent agent',type:'form',description:'Keep a conversation across incoming messages.'},
  {template:'agentTasks',name:'Agent tasks',type:'form',description:'Run methods and incoming events in independent agent sessions.'},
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
  not:{enum:['agent.sendMessage','agent.getHistory','agent.interrupt']}}

function target(template,context) {
  if (!templates.some(t=>t.template===template)) throw Error('Unknown Codex template')
  const raw=context.readDenied ? undefined : context.manifest
  const named=raw?.run && typeof raw.run.type!=='string'
  const base=named ? structuredClone(raw) : {run:{}}
  const mode=template==='persistentAgent' ? 'persistent' : 'oneShot'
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
  const {base,old,legacy}=target(template,context)
  const {elements:fields,properties,allOf}=handlerFields(models)
  const elements=[]
  if (context.readDenied) elements.push(warning('The current manifest is unavailable. Applying replaces it using only this form.'))
  if (legacy) elements.push(warning('Applying replaces the existing legacy manifest.'))
  if (context.file) elements.push(warning('Applying saves inline JSON and stops tracking the manifest file.'))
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
    return {elements,formData:{...handler(settings,!old),...(settings.maxSessionBytes!==undefined && {maxSessionBytes:settings.maxSessionBytes}),trackContext,contextWarning:{enabled:trackContext && threshold!==undefined,
      percent:threshold===undefined ? 50 : threshold*100}},
      schema:{...handlerSchema,properties:{...properties,maxSessionBytes:sessionLimit,trackContext:{type:'boolean'},contextWarning:{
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
  elements.push({type:'array',key:'methods',label:'Methods',required:true,addLabel:'Add method',newItem,item:{type:'object',
    elements:[field('text','name','Method name',true),field('text','description','Description'),fields[0],
      ...(Object.values(settings.methods ?? {}).some(isPattern) ? [patternWarning] : []),...fields.slice(1),
      {...field('json','inputSchema','Input schema'),schema:dialect},{...field('json','outputSchema','Output schema'),schema:dialect}]}},
    field('checkbox','handleIncomingEvents','Handle incoming events'),{type:'block',key:'events',label:'Incoming events',
      visibleWhen:{select:'/handleIncomingEvents',in:[true]},elements:[fields[0],...(isPattern(settings.events) ? [patternWarning] : []),...fields.slice(1)]})
  const formData={methods:old ? methods : [{...newItem,name:'run'}],handleIncomingEvents:!!settings.events,events:handler(settings.events,!old)}
  const schema={...object({methods:{type:'array',items:rowSchema,maxItems:512},handleIncomingEvents:{type:'boolean'},events:{}},['methods','handleIncomingEvents']),
    if:{properties:{handleIncomingEvents:{const:true}}},then:{required:['events'],properties:{events:handlerSchema}},
    else:{properties:{methods:{type:'array',minItems:1}}}}
  return {elements,formData,schema}
}

export function templateForm(template,context={},models=[]) { return descriptor(template,context,models) }
export function generateTemplate(template,data,context={},models=[]) {
  const {base,key,old,mode}=target(template,context)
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
  const variant={settings,executors:old?.executors ?? {mode}}
  if (!matches(variant)) throw Error('Generated Codex configuration exceeds runner limits')
  base.run[key]={...old,...variant}
  return base
}
