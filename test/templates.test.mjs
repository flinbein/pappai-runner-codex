import assert from 'node:assert/strict'
import test from 'node:test'
import {templateForm,generateTemplate} from '../src/templates.mjs'

const models=[{model:'first',displayName:'First',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'}]},
  {model:'second',displayName:'Second',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]
test('persistent form places loss warning by instructions and checks model-dependent effort',()=>{
  const variant={settings:{cwd:'/tmp',instructions:{value:'Hello {{name}}',replace:{name:'there'}},mcp:{profile:[]}},
    executors:{mode:'persistent',maxRestarts:3}}
  const context={manifest:{run:{asAgent:variant}}}
  const form=templateForm('persistentAgent',context,models)
  assert.equal(form.formData.instructions,'Hello {{name}}')
  assert.equal(form.elements[1].level,'warning')
  assert.deepEqual(form.elements.find(field=>field.key==='effort').choices.find(c=>c.value==='high').visibleWhen,{select:'/model',in:['second']})
  assert.throws(()=>generateTemplate('persistentAgent',{...form.formData,model:'first',effort:'high'},context,models),/effort/)
  const result=generateTemplate('persistentAgent',form.formData,context,models)
  assert.deepEqual(result.run.asAgent,{...variant,settings:{cwd:'/tmp',instructions:'Hello {{name}}',mcp:{profile:[]}}})
  assert.equal(templateForm('persistentAgent',{...context,readDenied:true},models).formData.instructions,'')
});
test('one-shot tasks validate duplicate names and optional JSON schemas, keep inactive event draft out of the manifest',()=>{
  const t='agentTasks', form=templateForm(t,{},models), row={...form.formData.methods[0],cwd:'/tmp'}
  assert.throws(()=>generateTemplate(t,{...form.formData,methods:[row,row]}, {},models),/\/methods\/1\/name/)
  assert.throws(()=>generateTemplate(t,{...form.formData,methods:[{...row,outputSchema:{type:'bad'}}]}, {},models),/\/methods\/0\/outputSchema/)
  const formData={...form.formData,methods:[{...row,inputSchema:{},outputSchema:false}],events:{model:'unknown'}}
  const result=generateTemplate(t,formData,{},models)
  assert.deepEqual(result.run.agentTasks.settings,{methods:{run:{cwd:'/tmp',inputSchema:{},outputSchema:false}}})
  assert.deepEqual(templateForm(t,{manifest:result},models).formData.methods,formData.methods)
  assert.deepEqual(generateTemplate(t,{methods:[],events:{cwd:'/tmp'},handleIncomingEvents:true},{},models).run.agentTasks.settings,{events:{cwd:'/tmp'}})
  assert.throws(()=>generateTemplate(t,{methods:[],handleIncomingEvents:false}, {},models))
});

test('file forms resolve each working directory before generating inline settings',()=>{
  const context={file:'/workspace/app/app.json',manifest:{run:{tasks:{executors:{mode:'oneShot'},
    settings:{methods:{build:{cwd:'src'}},events:{}}}}}}
  const {formData}=templateForm('agentTasks',context,models)
  assert.equal(formData.methods[0].cwd,'/workspace/app/src')
  assert.equal(formData.events.cwd,'/workspace/app')
  assert.throws(()=>generateTemplate('agentTasks',{...formData,events:{cwd:'relative'}},context,models),/cwd/)
})

test('context threshold round trips and preserves edited and unrelated subscriptions',()=>{
  const template='persistentAgent'
  const formData={cwd:'/workspace',trackContext:true,contextWarning:{enabled:true,percent:12.5}}
  for (const percent of [0,100]) {
    assert.throws(()=>generateTemplate(template,{...formData,contextWarning:{enabled:true,percent}}))
  }
  const manifest=generateTemplate(template,formData)
  assert.equal(manifest.run.persistentAgent.settings.trackContext,true)
  assert.equal(templateForm(template,{manifest}).formData.contextWarning.percent,12.5)
  const edited={...manifest.subscriptions[0],priority:10}
  manifest.subscriptions.unshift(edited)
  const changed=generateTemplate(template,{...formData,contextWarning:{enabled:true,percent:40}},{manifest})
  assert.equal(changed.subscriptions.length,2)
  assert.deepEqual(changed.subscriptions[0],edited)
  assert.equal(templateForm(template,{manifest:changed}).formData.contextWarning.percent,40)
  const disabled=generateTemplate(template,{cwd:'/workspace',trackContext:false},{manifest:changed})
  assert.equal(disabled.run.persistentAgent.settings.trackContext,undefined)
  assert.deepEqual(disabled.subscriptions,[edited])
})
