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

test('a session waits for its first event batch while other sessions remain available', t => {
  const queue=new InstanceQueue(':memory:',{maxConcurrentTurns:2})
  t.after(()=>queue.close())
  queue.enqueue({id:'a1',session:'a',track:'first',batchKey:'group',item:{data:'one'}},1000)
  queue.enqueue({id:'b1',session:'b',role:'message'},1010)
  queue.enqueue({id:'a2',session:'a',track:'second',batchKey:'group',item:{data:'two'}},1190)
  assert.equal(queue.next([],1199).id,'b1')
  assert.equal(queue.next([],1199),undefined)
  assert.equal(queue.nextWake([],1199),1200)
  assert.equal(queue.nextWake(['a'],1199),undefined)

  const task=queue.next([],1200)
  assert.equal(task.id,'a1')
  assert.deepEqual(task.batch,[
    {id:'a1',session:'a',track:'first',role:'event',batchKey:'group',item:{data:'one'}},
    {id:'a2',session:'a',track:'second',role:'event',batchKey:'group',item:{data:'two'}},
  ])
  assert.deepEqual(queue.state(),{active:2,ids:['a1','b1','a2'],queued:0,restarting:false})
  assert.deepEqual(queue.tracked('second'),[{session:'a',id:'a2',state:'processing'}])
  queue.finish('a1')
  assert.equal(queue.state().active,2)
  queue.finish('a2')
  assert.equal(queue.state().active,1)
})

test('session backlog batches up to ten consecutive events without waiting', t => {
  const queue=new InstanceQueue(':memory:',{maxConcurrentTurns:1})
  t.after(()=>queue.close())
  queue.enqueue({id:'first',session:'a',role:'message'},1000)
  assert.equal(queue.next([],1000).id,'first')
  const ids=Array.from({length:11},(_,i)=>'event-'+i)
  for (const id of ids) queue.enqueue({id,session:'a',batchKey:'group'},1001)
  queue.enqueue({id:'other-key',session:'a',batchKey:'other'},1002)
  queue.enqueue({id:'other-role',session:'a',role:'message',batchKey:'other'},1003)
  queue.enqueue({id:'after-barriers',session:'a',batchKey:'other'},1004)
  queue.finish('first')
  const task=queue.next([],1005)
  assert.deepEqual(task?.batch?.map(member=>member.id),ids.slice(0,10))
  assert.equal(queue.snapshot().queue.pending,4)
  for (const member of task.batch) queue.finish(member.id)
  for (const id of ['event-10','other-key','other-role','after-barriers']) {
    const task=queue.next([],1005)
    assert.equal(task.id,id)
    assert.equal(task.batch,undefined)
    queue.finish(id)
  }
})

test('batch deadline survives subscription removal and restart, and all claimed members recover', async t => {
  const dir=await mkdtemp(join(tmpdir(),'codex-instance-'))
  const filename=join(dir,'instance.db')
  let queue=new InstanceQueue(filename)
  t.after(async()=>{
    queue.close()
    await rm(dir,{recursive:true,force:true})
  })
  queue.enqueue({id:'a1',session:'a',batchKey:'group',item:{reasons:{removed:{}}}},1000)
  queue.enqueue({id:'a2',session:'a',batchKey:'group',item:{manifestRoute:true}},1100)
  queue.enqueue({id:'a3',session:'a',batchKey:'group',item:{manifestRoute:true}},1110)
  queue.setSubscriptions('a',[],'removed')
  queue.close()
  queue=new InstanceQueue(filename)
  assert.equal(queue.next([],1199),undefined)
  assert.equal(queue.nextWake([],1199),1200)
  assert.deepEqual(queue.next([],1200).batch.map(member=>member.id),['a2','a3'])
  queue.close()
  queue=new InstanceQueue(filename)
  assert.equal(queue.state().active,0)
  assert.deepEqual(queue.interrupted('a').map(member=>member.id),['a2','a3'])
})
