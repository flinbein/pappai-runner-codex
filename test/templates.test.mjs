import assert from 'node:assert/strict'
import test from 'node:test'
import {templateForm,generateTemplate} from '../src/templates.mjs'

const models=[{model:'first',displayName:'First',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'}]},
  {model:'second',displayName:'Second',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]
test('persistent form places loss warning by instructions and checks model-dependent effort',()=>{
  const variant={settings:{instructions:{value:'Hello {{name}}',replace:{name:'there'}},mcp:{profile:[]}},
    executors:{mode:'persistent',maxRestarts:3}}
  const context={manifest:{run:{asAgent:variant}}}
  const form=templateForm('persistentAgent',context,models)
  assert.equal(form.formData.instructions,'Hello {{name}}')
  assert.equal(form.elements[1].level,'warning')
  assert.deepEqual(form.elements.at(-1).choices.find(c=>c.value==='high').visibleWhen,{select:'/model',in:['second']})
  assert.throws(()=>generateTemplate('persistentAgent',{...form.formData,model:'first',effort:'high'},context,models),/effort/)
  const result=generateTemplate('persistentAgent',form.formData,context,models)
  assert.deepEqual(result.run.asAgent,{...variant,settings:{instructions:'Hello {{name}}',mcp:{profile:[]}}})
  assert.equal(templateForm('persistentAgent',{...context,readDenied:true},models).formData.instructions,'')
});
test('one-shot tasks validate duplicate names and optional JSON schemas, keep inactive event draft out of the manifest',()=>{
  const t='agentTasks', form=templateForm(t,{},models), row=form.formData.methods[0]
  assert.throws(()=>generateTemplate(t,{...form.formData,methods:[row,row]}, {},models),/\/methods\/1\/name/)
  assert.throws(()=>generateTemplate(t,{...form.formData,methods:[{...row,outputSchema:{type:'bad'}}]}, {},models),/\/methods\/0\/outputSchema/)
  const formData={...form.formData,methods:[{...row,inputSchema:{},outputSchema:false}],events:{model:'unknown'}}
  const result=generateTemplate(t,formData,{},models)
  assert.deepEqual(result.run.agentTasks.settings,{methods:{run:{inputSchema:{},outputSchema:false}}})
  assert.deepEqual(templateForm(t,{manifest:result},models).formData.methods,formData.methods)
  assert.deepEqual(generateTemplate(t,{methods:[],events:{},handleIncomingEvents:true},{},models).run.agentTasks.settings,{events:{}})
  assert.throws(()=>generateTemplate(t,{methods:[],handleIncomingEvents:false}, {},models))
});
