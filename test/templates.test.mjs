import assert from 'node:assert/strict'
import test from 'node:test'
import {templateForm,generateTemplate} from '../src/templates.mjs'

test('named agent templates show the selected PROFILE MCPs and save a configuration dictionary', () => {
  const context = {
    configuration:'main',mcpNames:['calendar','tasks'],
    manifest:{main:{settings:{cwd:'/workspace',mcp:{profile:['tasks']}}},other:{settings:{cwd:'/tmp'}}},
  }
  const form = templateForm('persistentAgent',context)
  assert.deepEqual(form.formData.mcpProfile,{calendar:false,tasks:true})
  const generated = generateTemplate('persistentAgent',{
    ...form.formData,mcpProfile:{calendar:true,tasks:false},
  },context)
  assert.deepEqual(generated.main.settings.mcp.profile,['calendar'])
  assert.deepEqual(generated.other,context.manifest.other)
  assert.equal(generated.main.executors,undefined)
})

const models=[{model:'first',displayName:'First',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'}]},
  {model:'second',displayName:'Second',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]
test('persistent form places loss warning by instructions and checks model-dependent effort',()=>{
  const variant={settings:{cwd:'/tmp',instructions:{value:'Hello {{name}}',replace:{name:'there'}},mcp:{profile:[]}}}
  const context={configuration:'asAgent',manifest:{asAgent:variant}}
  const form=templateForm('persistentAgent',context,models)
  assert.equal(form.formData.instructions,'Hello {{name}}')
  assert.equal(form.elements[1].level,'warning')
  assert.deepEqual(form.elements.find(field=>field.key==='effort').choices.find(c=>c.value==='high').visibleWhen,{select:'/model',in:['second']})
  assert.throws(()=>generateTemplate('persistentAgent',{...form.formData,model:'first',effort:'high'},context,models),/effort/)
  const result=generateTemplate('persistentAgent',form.formData,context,models)
  assert.deepEqual(result.asAgent,{...variant,settings:{cwd:'/tmp',instructions:'Hello {{name}}',mcp:{profile:[]}}})
  assert.equal(templateForm('persistentAgent',{...context,readDenied:true},models).formData.instructions,'')
});
test('one-shot tasks validate duplicate names and optional JSON schemas, keep inactive event draft out of the manifest',()=>{
  const t='agentTasks', form=templateForm(t,{},models), row={...form.formData.methods[0],cwd:'/tmp'}
  assert.throws(()=>generateTemplate(t,{...form.formData,methods:[row,row]}, {},models),/\/methods\/1\/name/)
  assert.throws(()=>generateTemplate(t,{...form.formData,methods:[{...row,outputSchema:{type:'bad'}}]}, {},models),/\/methods\/0\/outputSchema/)
  const formData={...form.formData,methods:[{...row,inputSchema:{},outputSchema:false}],events:{model:'unknown'}}
  const result=generateTemplate(t,formData,{},models)
  assert.deepEqual(result.agentTasks.settings,{
    features:{run:{type:'method',version:'1',description:'run',schema:{input:{},output:false}}},
    triggers:[{method:'run',run:{cwd:'/tmp',imagegen:true}}],
  })
  assert.deepEqual(templateForm(t,{manifest:result},models).formData.methods,[{...formData.methods[0],description:'run'}])
  assert.deepEqual(generateTemplate(t,{methods:[],events:{cwd:'/tmp',event:'incoming'},handleIncomingEvents:true},{},models)
    .agentTasks.settings.triggers,[{events:'incoming',run:{cwd:'/tmp'}}])
  assert.throws(()=>generateTemplate(t,{methods:[],handleIncomingEvents:false}, {},models))
});

test('persistent image generation defaults on and round trips explicit enablement',()=>{
  const template='persistentAgent'
  const fresh=templateForm(template)
  assert.equal(fresh.elements.find(field=>field.key==='imagegen')?.type,'checkbox')
  assert.equal(fresh.formData.imagegen,true)
  const formData={...fresh.formData,cwd:'/workspace'}
  const enabled=generateTemplate(template,formData)
  assert.equal(enabled.persistentAgent.settings.imagegen,true)
  assert.equal(templateForm(template,{manifest:enabled}).formData.imagegen,true)
  const disabled=generateTemplate(template,{...formData,imagegen:false},{manifest:enabled})
  assert.deepEqual(disabled.persistentAgent.settings,{cwd:'/workspace'})
  assert.equal(templateForm(template,{manifest:disabled}).formData.imagegen,false)
  assert.throws(()=>generateTemplate(template,{...formData,imagegen:'true'}),/imagegen/)
})

test('one-shot image generation is independently configurable for methods and events',()=>{
  const template='agentTasks'
  const fresh=templateForm(template)
  const methods=fresh.elements.find(field=>field.key==='methods')
  assert.equal(methods.item.elements.find(field=>field.key==='imagegen')?.type,'checkbox')
  assert.equal(methods.newItem.imagegen,true)
  assert.equal(fresh.formData.methods[0].imagegen,true)
  const events=fresh.elements.find(field=>field.key==='events')
  assert.equal(events.elements.find(field=>field.key==='imagegen')?.type,'checkbox')
  assert.equal(fresh.formData.events.imagegen,true)
  const enabled=generateTemplate(template,{
    methods:[{...fresh.formData.methods[0],cwd:'/workspace'},
      {...methods.newItem,name:'plain',cwd:'/workspace',imagegen:false}],
    handleIncomingEvents:true,events:{...fresh.formData.events,cwd:'/workspace',event:'incoming'},
  })
  assert.deepEqual(enabled.agentTasks.settings.triggers,[
    {method:'run',run:{cwd:'/workspace',imagegen:true}},
    {method:'plain',run:{cwd:'/workspace'}},
    {events:'incoming',run:{cwd:'/workspace',imagegen:true}},
  ])
  const context={manifest:enabled}
  const {formData}=templateForm(template,context)
  assert.deepEqual(formData.methods.map(method=>method.imagegen),[true,false])
  assert.equal(formData.events.imagegen,true)
  const disabled=generateTemplate(template,{...formData,events:{...formData.events,imagegen:false}},context)
  assert.deepEqual(disabled.agentTasks.settings.triggers.at(-1),{events:'incoming',run:{cwd:'/workspace'}})
  assert.equal(templateForm(template,{manifest:disabled}).formData.events.imagegen,false)
})

test('file forms resolve each working directory before generating inline settings',()=>{
  const context={configuration:'tasks',file:'/workspace/app/app.json',manifest:{tasks:{
    settings:{triggers:[{method:'build',run:{cwd:'src'}},{events:'incoming',run:{}}]}}}}
  const {formData}=templateForm('agentTasks',context,models)
  assert.equal(formData.methods[0].cwd,'/workspace/app/src')
  assert.equal(formData.events.cwd,'/workspace/app')
  assert.throws(()=>generateTemplate('agentTasks',{...formData,events:{...formData.events,cwd:'relative'}},context,models),/cwd/)
})

test('context threshold round trips and preserves unrelated triggers',()=>{
  const template='persistentAgent'
  const formData={cwd:'/workspace',trackContext:true,contextWarning:{enabled:true,percent:12.5}}
  for (const percent of [0,100]) {
    assert.throws(()=>generateTemplate(template,{...formData,contextWarning:{enabled:true,percent}}))
  }
  const manifest=generateTemplate(template,formData)
  assert.equal(manifest.persistentAgent.settings.trackContext,true)
  assert.equal(templateForm(template,{manifest}).formData.contextWarning.percent,12.5)
  const edited={events:'custom',session:'main'}
  manifest.persistentAgent.settings.triggers.unshift(edited)
  const changed=generateTemplate(template,{...formData,contextWarning:{enabled:true,percent:40}},{manifest})
  assert.equal(changed.persistentAgent.settings.triggers.length,2)
  assert.deepEqual(changed.persistentAgent.settings.triggers[0],edited)
  assert.equal(templateForm(template,{manifest:changed}).formData.contextWarning.percent,40)
  const disabled=generateTemplate(template,{cwd:'/workspace',trackContext:false},{manifest:changed})
  assert.equal(disabled.persistentAgent.settings.trackContext,undefined)
  assert.deepEqual(disabled.persistentAgent.settings.triggers,[edited])
})
