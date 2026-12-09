// Offline upgrade for the rollout headers and optional tool index of Codex CLI 0.170.0.
import { createReadStream } from 'node:fs'
import { lstat, open, readdir, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { dynamicTools, executorTools, saveGeneratedImageTool } from '../src/tools.mjs'

const retired=['pappai_shell','respondToMethod',...['open','read','write','close_input','resize','cancel'].map(name=>'pappai_stream_'+name)]
const sessionTools=['sessionSubscriptions']
const workspaceNames = new Set(['pappai_dir',...retired,...dynamicTools.map(tool => tool.name),saveGeneratedImageTool.name,...sessionTools])

function updatedCatalog(tools,desired) {
  const base = tools?.find(tool => !tool.namespace && ['pappai_dir','pappai_discover'].includes(tool.name))
  if (!base) return
  const keep = tools.filter(tool => tool.namespace || !workspaceNames.has(tool.name))
  const updated = desired.map(({name,description,inputSchema}) => {
    const original = tools.find(tool => !tool.namespace && tool.name === name) ?? base
    return {...original,name,description,...(Object.hasOwn(original,'input_schema') ? {input_schema:inputSchema} : {inputSchema})}
  })
  const result = [...keep,...updated]
  return JSON.stringify(result) === JSON.stringify(tools) ? undefined : result
}

async function upgradeRollout(file,desired) {
  // Preserve the conversation byte for byte after the session metadata line.
  let header = Buffer.alloc(0)
  const chunk = Buffer.alloc(16384)
  const input = await open(file,'r')
  let end
  try {
    while ((end = header.indexOf(10)) < 0) {
      const {bytesRead} = await input.read(chunk)
      if (!bytesRead || header.length > 4 * 1024 * 1024) throw Error('Invalid rollout metadata')
      header = Buffer.concat([header,chunk.subarray(0,bytesRead)])
    }
  } finally { await input.close() }
  const record = JSON.parse(header.subarray(0,end))
  const tools = record.payload?.dynamic_tools
  if (record.type !== 'session_meta') throw Error('Expected session metadata')
  const catalog = updatedCatalog(tools,desired)
  if (!catalog) return 0
  record.payload.dynamic_tools = catalog
  const temporary = join(dirname(file),'.upgrade-' + randomUUID())
  const target = await open(temporary,'wx',0o600)
  try {
    await target.writeFile(JSON.stringify(record) + '\n')
    await pipeline(createReadStream(file,{start:end+1}),target.createWriteStream())
    await rename(temporary,file)
  } finally { await target.close(); await rm(temporary,{force:true}) }
  return 1
}

export async function upgradeThreadTools(state,imagegen=false,extraTools=[]) {
  const desired = [...executorTools(imagegen),...extraTools]
  const removed = [...retired,...(!imagegen ? [saveGeneratedImageTool.name] : []),
    ...sessionTools.filter(name=>!extraTools.some(tool=>tool.name===name))]
  const sessions = join(state,'sessions')
  let updated = 0
  for (const item of await readdir(sessions,{recursive:true,withFileTypes:true})) {
    if (item.isFile() && /^rollout-.*\.jsonl$/.test(item.name))
      updated += await upgradeRollout(join(item.parentPath,item.name),desired)
  }
  const file = join(state,'sqlite','state_5.sqlite')
  if (!(await lstat(file)).isFile()) throw Error('Expected an existing Codex state database')
  const db = new DatabaseSync(file)
  try {
    db.exec('BEGIN IMMEDIATE')
    const existing = db.prepare("SELECT * FROM thread_dynamic_tools WHERE name IN ('pappai_dir','pappai_discover') AND namespace IS NULL").all()
    const rowsFor = db.prepare('SELECT * FROM thread_dynamic_tools WHERE thread_id=? ORDER BY position')
    const update = db.prepare('UPDATE thread_dynamic_tools SET name=?,description=?,input_schema=? WHERE thread_id=? AND position=?')
    for (const row of existing) {
      db.prepare('DELETE FROM thread_dynamic_tools WHERE thread_id=? AND namespace IS NULL AND name IN ('+
        removed.map(()=>'?').join(',')+')').run(row.thread_id,...removed)
      const rows = rowsFor.all(row.thread_id)
      let position = rows.at(-1).position
      const columns = Object.keys(row)
      const insert = db.prepare('INSERT INTO thread_dynamic_tools (' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')')
      for (const tool of desired) {
        const old = rows.find(entry => !entry.namespace && (entry.name === tool.name ||
          (entry.name === 'pappai_dir' && tool.name === 'pappai_discover')))
        const schema = JSON.stringify(tool.inputSchema)
        if (old) {
          if (old.name !== tool.name || old.description !== tool.description || JSON.stringify(JSON.parse(old.input_schema)) !== schema)
            update.run(tool.name,tool.description,schema,row.thread_id,old.position)
        } else {
          const entry = {...row,position:++position,name:tool.name,description:tool.description,input_schema:schema}
          insert.run(...columns.map(key => entry[key]))
        }
      }
    }
    db.exec('COMMIT')
    return updated
  } finally { db.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  console.log('Updated persistent tool catalogs:', await upgradeThreadTools(process.argv[2]))
