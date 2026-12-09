import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const log = process.argv[2]
const rollout = id => 'sessions/rollout-test-'+id+'.jsonl'
let threadId, turnId, sessionLogin
let compactions = 0
let deletionFailed = false
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const complete = status => send({method:'turn/completed', params:{threadId, turn:{id:turnId,status,items:[]}}})
for await (const line of createInterface({input:process.stdin})) {
  const {method,id,params,result} = JSON.parse(line)
  if (!method) {
    if (id === 'dynamic') {
      send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',text:result?.contentItems[0].text ?? 'tool rejected'}}})
      complete('completed')
    }
    if (id === 'refresh') {
      if (result?.accessToken !== 'refreshed') throw Error('wrong refresh')
      send({id:sessionLogin,result:{type:'chatgptAuthTokens'}})
    }
    continue
  }
  appendFileSync(log, JSON.stringify({method,params,pid:process.pid}) + '\n')
  const ok = result => send({id,result})
  if (method === 'initialize') ok({userAgent:'codex/0.170.0 (fixture)'})
  if (method === 'account/read') ok({account:{type:'apiKey'}})
  if (method === 'account/login/start') {
    if (params.type !== 'chatgptAuthTokens' || params.accessToken !== 'initial') throw Error('wrong login')
    sessionLogin=id
    send({method:'account/chatgptAuthTokens/refresh',id:'refresh',params:{reason:'unauthorized',previousAccountId:'work'}})
  }
  if (method === 'thread/start') { threadId=randomUUID(); ok({thread:{id:threadId,createdAt:1700000000}}) }
  if (method === 'thread/resume') {
    threadId=params.threadId
    if (!readFileSync(log,'utf8').includes('"accepted":"' + threadId + '"')) {
      send({id,error:{code:-32000,message:'missing history'}})
    } else ok({thread:{id:threadId}})
  }
  if (method === 'thread/read') {
    ok({thread:{id:threadId,createdAt:1700000000,path:process.env.PAPPAI_TEST_SESSION_FILES ? '/state/codex/'+rollout(threadId) : null}})
  }
  if (method === 'thread/delete') {
    if (threadId !== params.threadId) throw Error('wrong thread to delete')
    if (process.env.PAPPAI_TEST_SESSION_DELETE_FAIL === '1' && !deletionFailed) {
      deletionFailed=true
      send({id,error:{code:-32603,message:'injected failure'}})
    } else {
      if (process.env.PAPPAI_TEST_SESSION_FILES) unlinkSync(rollout(threadId))
      ok({})
    }
  }
  if (method === 'thread/items/list') {
    if (params.threadId !== threadId) throw Error('wrong history')
    const gate=process.env.PAPPAI_TEST_HISTORY_GATE
    if (gate) {
      writeFileSync(gate+'.entered','')
      while (!existsSync(gate)) await delay(10)
    }
    ok({nextCursor:null,data:[
      {item:{id:'u',type:'userMessage',content:[{type:'text',text:JSON.stringify({from:'app',event:'$.session.message',data:{sender:'caller',input:'hello'}})},{type:'text',text:'private framing'}]}},
      {item:{type:'agentMessage',phase:'commentary',text:'private commentary'}},
      {item:{id:'a',type:'agentMessage',phase:'final_answer',text:'world'}},
      {item:{type:'dynamicToolCall',contentItems:[{type:'inputText',text:'tool secret'}]}},
    ].reverse().map(entry=>({...entry,turnId:'turn'}))})
  }
  if (method === 'turn/start') {
    if (params.threadId !== threadId) throw Error('wrong thread')
    appendFileSync(log, JSON.stringify({accepted:threadId}) + '\n')
    turnId=randomUUID()
    if (process.env.PAPPAI_TEST_SESSION_FILES) {
      mkdirSync('sessions',{recursive:true})
      writeFileSync(rollout(threadId),'X'.repeat(100))
    }
    const record=JSON.parse(params.input[0].text)
    if (typeof record.stdin==='string') {
      ok({turn:{id:turnId,status:'inProgress',items:[]}})
      const item={type:'agentMessage',id:'cli',phase:'final_answer'}
      send({method:'item/started',params:{threadId,turnId,item}})
      const delta=JSON.stringify([record.input,record.stdin])
      send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:item.id,delta}})
      if (record.input==='fail') { complete('failed'); continue }
      send({method:'item/completed',params:{threadId,turnId,item:{...item,text:delta+'!'}}})
      complete('completed')
      continue
    }
    const data=record?.method || record?.event ? record.data : record
    if (data?.input==='install-filters') {
      ok({turn:{id:turnId,status:'inProgress',items:[]}})
      send({method:'item/tool/call',id:'dynamic',params:{threadId,turnId,tool:'sessionSubscriptions',callId:'apply-filters',
        arguments:{operation:'set',subscriptions:{mine:{node:'~',events:'updated'}}}}})
      continue
    }
    if (data === 'exit') process.exit(19)
    const reply=data === 'invalid' ? '{"result":"wrong"}' : data === 'malformed' ? '{' :
      params.outputSchema ? '{"result":7}' : 'reply-' + data
    if (data === 'tool' || data?.tool) {
      if (data.generated) {
        const {foreignThread,foreignTurn,failure,savedPath} = data.generated
        send({method:'item/completed',params:{threadId:foreignThread ? 'another-thread' : threadId,
          turnId:foreignTurn ? 'another-turn' : turnId,item:{type:'imageGeneration',id:'image-1',
            status:'completed',failure,savedPath,result:'PRIVATE_IMAGE_BASE64'}}})
      }
      send({method:'item/tool/call',id:'dynamic',params:{threadId,turnId,tool:data?.tool ?? 'pappai_call',callId:'tool-1',
        arguments:data?.params ?? {node:'target',method:'read',data:1}}})
    } else if (data !== 'hold' && data?.input !== 'hold') {
      // Real app-server can publish items before returning the start response.
      send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',id:'m1',phase:'commentary',text:'intermediate'}}})
      if (data !== 'empty') send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',id:'m2',phase:'final_answer',text:reply}}})
      complete(data === 'failed' ? 'failed' : 'completed')
    }
    ok({turn:{id:turnId,status:'inProgress',items:[]}})
  }
  if (method === 'turn/steer') {
    if (params.expectedTurnId !== turnId || params.threadId !== threadId) throw Error('wrong steer target')
    ok({turnId})
  }
  if (method === 'thread/compact/start') {
    turnId=randomUUID()
    const successful=++compactions === 2
    send({method:'item/completed',params:{threadId,turnId,item:{type:'contextCompaction'}}})
    if (successful) send({method:'thread/tokenUsage/updated',params:{threadId,turnId,
      tokenUsage:{last:{totalTokens:45},total:{totalTokens:900},modelContextWindow:100}}})
    complete(successful ? 'completed' : 'failed')
    ok({})
  }
  if (method === 'turn/interrupt') { complete('interrupted'); ok({}) }
}
