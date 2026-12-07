import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { readSavedHistory } from '../src/saved-history.mjs'

const threadId='019b9c9b-0b19-7013-bf31-10b234510000'
const answerId='codex:["turn","answer"]'
const relativeRollout=`2026/12/07/rollout-2026-12-07T10-30-00-${threadId}.jsonl`

async function fixture(t,{mode='paginated',historyBase,lag=0,reset=false,archived=false,checkpointOrdinal=38,legacyItemTypes=false}={}) {
  const dir=await mkdtemp(join(tmpdir(),'codex-saved-history-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const sqlite=join(dir,'sqlite')
  await mkdir(sqlite)
  const session=join(dir,'sessions','2026','12','07')
  await mkdir(session,{recursive:true})
  const rollout=JSON.stringify({type:'session_meta',payload:{id:threadId,history_mode:mode,history_base:historyBase}})+'\n'
  await writeFile(join(dir,'sessions',relativeRollout),rollout)
  await writeFile(join(dir,'thread.json'),JSON.stringify({threadId}))
  if (reset) await writeFile(join(dir,'thread.json.reset'),JSON.stringify({threadId}))
  const state=new DatabaseSync(join(sqlite,'state_5.sqlite'))
  try {
    state.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, history_mode TEXT, rollout_path TEXT, archived INTEGER)')
    state.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(threadId,mode,'/state/codex/sessions/'+relativeRollout,Number(archived))
  } finally { state.close() }
  const index=new DatabaseSync(join(sqlite,'thread_history_1.sqlite'))
  try {
    index.exec(`CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER,
      next_rollout_ordinal INTEGER);
      CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, item_type TEXT, item_json TEXT,
      PRIMARY KEY(thread_id,rollout_ordinal));`)
    index.prepare('INSERT INTO thread_history_projection_state VALUES (?,?,?)')
      .run(threadId,Buffer.byteLength(rollout)-lag,checkpointOrdinal)
    const add=(ordinal,item)=>index.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?)')
      .run(threadId,'turn',ordinal,legacyItemTypes ? '' : item.type,JSON.stringify(item))
    add(1,{id:'user',type:'userMessage',content:[{type:'text',text:JSON.stringify({event:'$.session.message',messageId:'pappai-message',
      data:{sender:'alice',input:'hello'}})}]})
    for (let ordinal=2;ordinal<36;ordinal++)
      add(ordinal,{id:'comment-'+ordinal,type:'agentMessage',phase:'commentary',text:'Hidden commentary'})
    add(36,{id:'tool',type:'commandExecution'})
    add(37,{id:'answer',type:'agentMessage',phase:'final_answer',text:'world'})
  } finally { index.close() }
  return dir
}

test('reads the same chat messages and exclusive cursors from a complete saved projection',async t=>{
  const dir=await fixture(t)
  const user={id:'pappai-message',role:'user',sender:'alice',text:'hello'}
  const assistant={id:answerId,role:'assistant',text:'world'}
  assert.deepEqual(await readSavedHistory(dir,{limit:2}),{messages:[user,assistant],hasMoreBefore:false,hasMoreAfter:false})
  assert.deepEqual(await readSavedHistory(dir,{limit:1}),{messages:[assistant],hasMoreBefore:true,hasMoreAfter:false})
  assert.deepEqual(await readSavedHistory(dir,{before:answerId}),{messages:[user],hasMoreBefore:false,hasMoreAfter:true})
  assert.deepEqual(await readSavedHistory(dir,{after:'pappai-message'}),{messages:[assistant],hasMoreBefore:true,hasMoreAfter:false})
  assert.equal(await readSavedHistory(dir,{after:'unknown'}),undefined)
})

test('defers to the worker when the saved index cannot be trusted',async t=>{
  for (const [label,options,settings] of [
    ['projection is behind the rollout',{lag:1}], ['reset is pending',{reset:true}], ['legacy history',{mode:'legacy'}],
    ['inherited history',{historyBase:{thread_id:threadId,end_ordinal_exclusive:2}}], ['archived thread',{archived:true}],
    ['projection ordinal is zero',{checkpointOrdinal:0}], ['projection ordinal is negative',{checkpointOrdinal:-1}],
    ['worker must enforce a size limit',{}, {maxSessionBytes:1}],
  ]) await t.test(label,async t=>assert.equal(await readSavedHistory(await fixture(t,options),{},settings),undefined))
})

test('reads messages from projections that did not populate the item type column',async t=>{
  const dir=await fixture(t,{legacyItemTypes:true})
  assert.deepEqual(await readSavedHistory(dir,{limit:1}),{
    messages:[{id:answerId,role:'assistant',text:'world'}],hasMoreBefore:true,hasMoreAfter:false,
  })
})

test('a missing index does not produce an empty chat',async t=>{
  const dir=await fixture(t)
  await rm(join(dir,'sqlite','thread_history_1.sqlite'))
  assert.equal(await readSavedHistory(dir,{}),undefined)
})
