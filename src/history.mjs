const pageSize = 32
const textLimit = 8192

export function sessionSender(record) {
  if (record?.event === '$.session.message' && typeof record.data?.input === 'string' &&
      typeof record.data.sender === 'string') return record.data.sender
}

export function inputMessage(record,id) {
  const sender = sessionSender(record)
  if (sender !== undefined)
    return {id,role:'user',text:record.data.input,sender}
  if (record?.event || record?.method) {
    const data = typeof record.data === 'string' ? record.data : JSON.stringify(record.data)
    return {id,role:record.method && record.methodCall===true ? 'method' : 'event',text:[record.event ?? record.method,data].filter(Boolean).join('\n'),
      ...(typeof record.from === 'string' && {sender:record.from})}
  }
}

function* messagesFrom({turnId,item}) {
  const nativeId = 'codex:' + JSON.stringify([turnId,item.id])
  if (item.type === 'agentMessage' && (item.phase == null || item.phase === 'final_answer')) {
    yield {id:nativeId,role:'assistant',text:item.text}
    return
  }
  if (item.type !== 'userMessage') return
  const text = item.content?.[0]?.text
  if (typeof text !== 'string') return
  let record
  try { record = JSON.parse(text) } catch { /* Legacy plain-text input. */ }
  if (Array.isArray(record?.events) && Object.hasOwn(record,'subscriptionReasons')) {
    for (const [index,event] of [...record.events.entries()].reverse()) {
      const message = inputMessage(event,typeof event?.messageId==='string' ? event.messageId : nativeId+':'+index)
      if (message) yield message
    }
    return
  }
  yield inputMessage(record,typeof record?.messageId === 'string' ? record.messageId : nativeId) ??
    {id:nativeId,role:'user',text}
}

function bounded(message) {
  const bytes = Buffer.from(message.text)
  if (bytes.length <= textLimit) return message
  return {...message,text:new TextDecoder().decode(bytes.subarray(0,textLimit),{stream:true}),truncated:true}
}

async function* newestFirst(client,threadId,hasTurns,pending) {
  // A turn can accept input before the app-server persists a readable item.
  const pendingIds = new Set(pending.map(message => message.id))
  yield* pending.toReversed()
  if (!hasTurns) return
  let cursor
  do {
    const page = await client.rpc('thread/items/list',{threadId,limit:pageSize,sortDirection:'desc',...(cursor && {cursor})})
    for (const entry of page.data) {
      for (const message of messagesFrom(entry))
        if (!pendingIds.has(message.id)) yield message
    }
    if (cursor && cursor === page.nextCursor) throw Error('Codex returned a repeated history cursor')
    cursor = page.nextCursor
  } while (cursor)
}

export async function history(client,threadId,data,hasTurns,pending) {
  const {limit=20,before,after} = data ?? {}
  if (!Number.isInteger(limit) || limit < 1 || limit > 20 || (before !== undefined && after !== undefined) ||
      [before,after].some(id => id !== undefined && (typeof id !== 'string' || !id || id.length > 4096)))
    throw Error('Invalid history page')
  const messages = []
  let found = before === undefined && after === undefined
  let hasMoreBefore = false, hasMoreAfter = false
  for await (const message of newestFirst(client,threadId,hasTurns,pending)) {
    if (after !== undefined) {
      if (message.id === after) { found = true; hasMoreBefore = true; break }
      if (messages.length === limit) { messages.shift(); hasMoreAfter = true }
    } else if (!found) {
      if (message.id === before) { found = true; hasMoreAfter = true }
      continue
    } else if (messages.length === limit) { hasMoreBefore = true; break }
    messages.push(bounded(message))
  }
  if (!found) throw Error('Unknown history message ID')
  return {messages:messages.reverse(),hasMoreBefore,hasMoreAfter}
}
