import assert from 'node:assert/strict'
import test from 'node:test'
import Ajv2020 from 'ajv/dist/2020.js'
import { runConfigurationSchema } from '../src/run-configuration.mjs'
import oneShot from '../examples/oneShot.json' with {type:'json'}
import persistent from '../examples/persistent.json' with {type:'json'}

test('complete Codex variants match their mode and reject unsupported nested settings',()=>{
  const validate=new Ajv2020({strict:true}).compile(runConfigurationSchema)
  const shot=oneShot.run.asAgent, session=persistent.run.asAgent
  for (const variant of [shot,session,{...shot,settings:{events:{instructions:{select:'/text',from:'parameters'}}}}])
    assert.ok(validate(variant),JSON.stringify(validate.errors))
  for (const variant of [{...shot,executors:{mode:'persistent'}},{...session,executors:{mode:'oneShot'}},
    {...session,settings:{effort:{from:'parameters',select:'/effort',resolve:true}}},
    {...shot,settings:{events:{instructions:'Process.',outputSchema:true}}}, {...shot,settings:{unknown:true}}])
    assert.equal(validate(variant),false)
})
