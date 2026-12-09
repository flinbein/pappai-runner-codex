import assert from 'node:assert/strict'
import test from 'node:test'
import Ajv2020 from 'ajv/dist/2020.js'
import { runConfigurationSchema } from '../src/run-configuration.mjs'
import oneShot from '../examples/oneShot.json' with {type:'json'}
import persistent from '../examples/persistent.json' with {type:'json'}
import telegram from '../examples/telegram-batched.json' with {type:'json'}

test('Codex configurations use dictionary settings and reject legacy variants',()=>{
  const validate=new Ajv2020({strict:true}).compile(runConfigurationSchema)
  for (const example of runConfigurationSchema.examples) assert.ok(validate(example),JSON.stringify(validate.errors))
  const shot=oneShot.asAgent, session=persistent.asAgent
  for (const variant of [shot,session,telegram.telegramAgent])
    assert.ok(validate(variant),JSON.stringify(validate.errors))
  for (const variant of [{...shot,executors:{mode:'persistent'}},{...session,executors:{mode:'oneShot'}},
    {...session,settings:{effort:{from:'parameters',select:'/effort',resolve:true}}},
    {...shot,settings:{events:{instructions:'Process.',outputSchema:true}}}, {...shot,settings:{unknown:true}}])
    assert.equal(validate(variant),false)
})

test('imagegen must be true when present on persistent settings or a one-shot handler',()=>{
  const validate=new Ajv2020({strict:true}).compile(runConfigurationSchema)
  for (const imagegen of [true,false,'true',null]) {
    const handler={cwd:'/tmp',imagegen}
    for (const variant of [
      {settings:handler},
      {settings:{triggers:[{method:'run',run:handler}]}},
      {settings:{triggers:[{events:'incoming',run:handler}]}},
    ]) assert.equal(validate(variant),imagegen===true,JSON.stringify(validate.errors))
  }
  assert.equal(validate({settings:{imagegen:true,events:{}}}),false)
})

test('one configuration declares named sessions and one-shot work with explicit public features', () => {
  const validate = new Ajv2020({strict:true}).compile(runConfigurationSchema)
  const settings = {
    cwd:'/workspace',
    maxSessions:100,
    maxConcurrentTurns:10,
    subscriptions:{inbox:{node:'TELEGRAM',events:['message.received'],batch:{key:'inbox'}}},
    features:{generate:{type:'method',version:'1',schema:{input:true,output:true}}},
    triggers:[
      {node:'TELEGRAM',events:'message.received',session:{from:'parameters',select:'/data/chatId'},batch:{key:'inbox'}},
      {method:'generate',run:{instructions:'Generate the report.'}},
    ],
  }
  assert.ok(validate({settings}),JSON.stringify(validate.errors))
  assert.ok(validate({settings:{cwd:'/workspace',triggers:[]}}),JSON.stringify(validate.errors))
  for (const invalid of [
    {...settings,features:{...settings.features,'agent.session.list':{type:'method'}}},
    {...settings,triggers:[{method:'generate',session:'chat',run:{}}]},
    {...settings,triggers:[{method:'generate',session:'chat'}]},
    {...settings,features:{generate:{type:'method',version:'1'}}},
    {...settings,features:{generate:{...settings.features.generate,pipe:true}}},
    {...settings,triggers:[{method:'generate',run:{},batch:{key:'inbox'}}]},
    {...settings,triggers:[{method:'generate',run:{subscriptions:{}}}]},
    {...settings,triggers:[{method:'generate',run:{mcp:{}}}]},
    {...settings,maxConcurrentTurns:0},
  ]) assert.equal(validate({settings:invalid}),false)
})
