import { lstat, open, readFile, realpath } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { history } from './history.mjs'
import { nodeIdPattern } from './storage-keys.mjs'

const sessionsPrefix='/state/codex/sessions/'
const headerLimit=64*1024

function optionalStat(path) {
  return lstat(path).catch(error=>{ if (error.code!=='ENOENT') throw error })
}

async function openIndex(path) {
  if (!(await lstat(path)).isFile() || await realpath(path)!==path) throw Error('Invalid Codex index path')
  for (const suffix of ['-journal','-wal','-shm']) {
    const sidecar=await optionalStat(path+suffix)
    if (sidecar && !sidecar.isFile()) throw Error('Invalid Codex index sidecar')
  }
  return new DatabaseSync(path,{readOnly:true})
}

async function rolloutSize(directory,path,threadId) {
  if (typeof path!=='string' || !path.startsWith(sessionsPrefix) || posix.normalize(path)!==path) return
  const relative=path.slice(sessionsPrefix.length)
  if (!/^[\w./-]+$/.test(relative) || !relative.endsWith('-'+threadId+'.jsonl')) return
  const file=join(directory,'sessions',relative)
  if (!(await lstat(file)).isFile() || await realpath(file)!==file) return
  const handle=await open(file,'r')
  try {
    // A standalone rollout has no inherited range to merge from an earlier file.
    const buffer=Buffer.alloc(headerLimit)
    const {bytesRead}=await handle.read(buffer,0,buffer.length,0)
    const newline=buffer.subarray(0,bytesRead).indexOf(10)
    if (newline<0) return
    const {type,payload}=JSON.parse(buffer.toString('utf8',0,newline))
    if (type!=='session_meta' || payload?.id!==threadId || payload.history_mode!=='paginated' || payload.history_base!=null) return
    return (await handle.stat()).size
  } finally { await handle.close() }
}

export async function readSavedHistory(directory,data,{maxSessionBytes}={}) {
  try {
    // The caller holds the session's query slot while inspecting the saved state.
    const threadFile=join(directory,'thread.json')
    if (await optionalStat(threadFile+'.reset')) return
    const threadStat=await lstat(threadFile)
    if (!threadStat.isFile() || threadStat.size>4096 || await realpath(threadFile)!==threadFile) return
    const {threadId}=JSON.parse(await readFile(threadFile,'utf8'))
    if (typeof threadId!=='string' || !nodeIdPattern.test(threadId)) return

    const state=await openIndex(join(directory,'sqlite','state_5.sqlite'))
    let thread
    try { thread=state.prepare('SELECT history_mode, rollout_path, archived FROM threads WHERE id=?').get(threadId) }
    finally { state.close() }
    if (thread?.history_mode!=='paginated' || thread.archived!==0) return
    const size=await rolloutSize(directory,thread.rollout_path,threadId)
    // Keep the worker path when opening the session may enforce its size limit.
    if (!size || (maxSessionBytes!==undefined && size>=maxSessionBytes)) return

    const index=await openIndex(join(directory,'sqlite','thread_history_1.sqlite'))
    try {
      const projection=index.prepare(`SELECT next_rollout_byte_offset, next_rollout_ordinal
        FROM thread_history_projection_state WHERE thread_id=?`).get(threadId)
      if (projection?.next_rollout_byte_offset!==size || !Number.isSafeInteger(projection.next_rollout_ordinal) ||
          projection.next_rollout_ordinal<=0) return
      // Older projections can keep the type only in the item JSON.
      const item=index.prepare(`SELECT turn_id, item_json, rollout_ordinal FROM thread_items
        WHERE thread_id=? AND rollout_ordinal>=1 AND rollout_ordinal<?
        AND item_type IN ('','userMessage','agentMessage') ORDER BY rollout_ordinal DESC LIMIT ?`)
      // Reuse the live path's filtering, message IDs, truncation and cursor behavior.
      const client={rpc:async (_method,{limit,cursor=projection.next_rollout_ordinal})=>{
        const rows=item.all(threadId,cursor,limit)
        return {data:rows.map(row=>({turnId:row.turn_id,item:JSON.parse(row.item_json)})),
          nextCursor:rows.length===limit ? rows.at(-1).rollout_ordinal : undefined}
      }}
      return await history(client,threadId,data,true,[])
    } finally { index.close() }
  } catch {
    // An unsupported, incomplete or unreadable local view defers to the app-server.
    return undefined
  }
}
