import assert from 'node:assert/strict'
import test from 'node:test'
import { history } from '../src/history.mjs'

const entry = (id,item) => ({turnId:'turn',item:{id,...item}})
const chat = id => entry(id,{type:'userMessage',content:[{type:'text',text:JSON.stringify({
  event:'$.session.message',data:{sender:'caller',input:id},messageId:id})}]})
const event = entry('event',{type:'userMessage',content:[{type:'text',text:JSON.stringify({
  event:'updated',from:'source',data:{foo:1}})}]})
const entries = [chat('a'),event,chat('b'),entry('reasoning',{type:'reasoning'}),
  entry('commentary',{type:'agentMessage',phase:'commentary',text:'private'}),chat('c'),chat('d')].reverse()
const client = {async rpc(method,{cursor='0',sortDirection}) {
  assert.equal(method,'thread/items/list')
  assert.equal(sortDirection,'desc')
  const offset=Number(cursor)
  return {data:entries.slice(offset,offset+2),nextCursor:offset+2<entries.length ? String(offset+2) : null}
}}
const read = (data,pending=[])=>history(client,'thread',data,true,pending)
const rows = result => [result.messages.map(m=>m.id),result.hasMoreBefore,result.hasMoreAfter]

test('visible history pages use exclusive bounds across tool-only native pages',async () => {
  const id='codex:["turn","event"]'
  assert.deepEqual(rows(await read({limit:2})),[['c','d'],true,false])
  assert.deepEqual(rows(await read({before:'c',limit:2})),[[id,'b'],true,true])
  assert.deepEqual(rows(await read({before:'a'})),[[],false,true])
  assert.deepEqual(rows(await read({after:'a',limit:2})),[[id,'b'],true,true])
  assert.deepEqual(rows(await read({after:'d'})),[[],true,false])
  assert.deepEqual((await read({after:'a',limit:1})).messages[0],
    {id,role:'event',sender:'source',text:'updated\n{"foo":1}'})
  await assert.rejects(read({after:'missing'}),/Unknown history/)
  await assert.rejects(read({after:'a',before:'d'}),/Invalid history/)
})

test('native flush during the active turn does not duplicate the accepted message',async () => {
  const pending=[{id:'d',role:'user',text:'d',sender:'caller'}]
  assert.deepEqual(rows(await read({},pending)),rows(await read({})))
})
