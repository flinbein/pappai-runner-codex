import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm} from 'node:fs/promises'
import test from 'node:test'
import {UsageStore} from '../src/usage.mjs'

test('APP usage sums workers, survives restart and clears against the recorded baseline',
  {skip:process.platform!=='linux'},async t=>{
    const root='/run/pappai/private'
    await mkdir(root,{recursive:true,mode:0o700})
    const directory=await mkdtemp(root+'/usage-test-')
    let store=new UsageStore(directory)
    t.after(async()=>{store.close();await rm(directory,{force:true,recursive:true})})
    const sample=(app,thread,input,output,seed=false)=>store.observe(app,{threadId:thread,tokenUsage:{total:{
      inputTokens:input,outputTokens:output,cachedInputTokens:input/2,reasoningOutputTokens:0,
    }}},{seed})
    sample('app','persistent',20,3)
    sample('app','parallel',10,2)
    sample('app','persistent',20,3)
    sample('app','persistent',18,3)
    sample('other','parallel',2,1)
    assert.deepEqual(store.get('app').tokens,{input:30,output:5,total:35,cacheReadInput:15,reasoningOutput:0})
    assert.equal(store.get('other').tokens.total,3)
    store.close()
    store=new UsageStore(directory)
    sample('app','persistent',20,3,true)
    sample('app','old-untracked-session',80,8,true)
    assert.equal(store.get('app').tokens.total,35)
    assert.deepEqual(store.clear('app'),{})
    assert.equal(store.get('app').tokens.total,0)
    sample('app','persistent',24,4,true)
    sample('app','old-untracked-session',82,9,true)
    assert.deepEqual(store.get('app').tokens,{input:6,output:2,total:8,cacheReadInput:3,reasoningOutput:0})
  })
