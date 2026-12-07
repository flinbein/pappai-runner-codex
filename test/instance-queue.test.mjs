import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { InstanceQueue } from '../src/instance-queue.mjs'

test('named sessions share slots without blocking a ready session and recover pending work', async t => {
  const dir = await mkdtemp(join(tmpdir(),'codex-instance-'))
  t.after(() => rm(dir,{recursive:true,force:true}))
  const filename=join(dir,'instance.db')
  let queue=new InstanceQueue(filename,{maxSessions:2,maxConcurrentTurns:2})
  const input=(id,session) => ({id,session,item:{from:'tester',event:'alarm',data:id}})
  queue.enqueue(input('a1','a'))
  assert.equal(queue.next().id,'a1')
  queue.enqueue(input('a2','a'))
  queue.enqueue(input('b1','b'))
  assert.equal(queue.next().id,'b1')
  assert.equal(queue.next(),undefined)
  assert.throws(()=>queue.enqueue(input('c1','c')),/session limit/i)
  queue.close()
  queue=new InstanceQueue(filename,{maxSessions:2,maxConcurrentTurns:2})
  try {
    assert.deepEqual(queue.sessions(),['a','b'])
    assert.deepEqual(queue.interrupted('a').map(work=>work.id),['a1'])
    assert.equal(queue.next().id,'a2')
    assert.equal(queue.next(),undefined)
    queue.finish('a2')
    assert.deepEqual(queue.state(),{active:0,ids:[],queued:0,restarting:false})
  } finally { queue.close() }
})

test('track can change a queued entry in place without creating a session', () => {
  const queue=new InstanceQueue(':memory:',{maxSessions:2,maxConcurrentTurns:1})
  try {
    queue.enqueue({id:'first',session:'chat',track:'message:1',item:{event:'created',data:'original'}})
    queue.enqueue({id:'second',session:'chat',track:'message:2',item:{event:'created',data:'second'}})
    assert.deepEqual(queue.tracked('message:1'),[{session:'chat',id:'first',state:'pending'}])
    assert.equal(queue.replace('first',{event:'edited',data:'replacement'}),true)
    assert.equal(queue.next().item.data,'replacement')
    assert.deepEqual(queue.tracked('message:1'),[{session:'chat',id:'first',state:'processing'}])
    assert.equal(queue.remove('second'),true)
    assert.equal(queue.next(),undefined)
  } finally { queue.close() }
})
