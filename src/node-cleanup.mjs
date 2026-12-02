import { constants } from 'node:fs'
import { open, readdir, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { privateDir } from './policy.mjs'
import { profileDirectory, profilesRoot, withProfileLock } from './profile.mjs'
import { appStorageKey, nodeIdPattern } from './storage-keys.mjs'

const appKeyPattern = /^[0-9a-f]{64}$/
const modelFilePattern = /^([0-9a-f]{64})\.json(?:\.(.+))?$/

export function validNodeInventory(data) {
  return !!data && typeof data==='object' && !Array.isArray(data) && Object.keys(data).length===2 &&
    Object.hasOwn(data,'apps') && Object.hasOwn(data,'profiles') &&
    [data.apps,data.profiles].every(list=>Array.isArray(list) &&
      list.every(id=>typeof id==='string' && nodeIdPattern.test(id)))
}

export async function readNodeInventory(text,path) {
  try {
    if (text===undefined) {
      if (!path || !isAbsolute(path)) return
      const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      try {
        const info=await file.stat()
        if (!info.isFile() || process.platform==='linux' &&
            ((info.mode & 0o077)!==0 || info.uid!==process.geteuid())) return
        text=await file.readFile('utf8')
      } finally { await file.close() }
    }
    const data=JSON.parse(text)
    if (validNodeInventory(data)) return data
  } catch { /* Leave storage untouched without an authoritative inventory. */ }
}

async function ifPresent(action) {
  try { return await action() }
  catch (error) { if (error.code!=='ENOENT') throw error }
}

async function removeAppSessions(root,matches) {
  for (const entry of await readdir(root,{withFileTypes:true})) {
    if ((entry.isDirectory() || entry.isSymbolicLink()) && appKeyPattern.test(entry.name) && matches(entry.name))
      await rm(join(root,entry.name),{recursive:true,force:true})
  }
}

async function removeAppModels(root,matches) {
  const directory=await ifPresent(()=>privateDir(join(root,'models'),false))
  if (!directory) return
  for (const entry of await readdir(directory,{withFileTypes:true})) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    const match=modelFilePattern.exec(entry.name)
    if (match && matches(match[1]) && (!match[2] || nodeIdPattern.test(match[2])))
      await rm(join(directory,entry.name),{force:true})
  }
}

async function removeProfiles(config,ids,reconcile) {
  let profiles=new Set(ids)
  if (reconcile) {
    const root=await ifPresent(()=>profilesRoot(config,false))
    if (!root) return
    const entries=await readdir(root,{withFileTypes:true})
    profiles=new Set(entries.filter(entry=>(entry.isDirectory() || entry.isSymbolicLink()) &&
      nodeIdPattern.test(entry.name) && !profiles.has(entry.name)).map(entry=>entry.name))
  }
  const results=await Promise.allSettled([...profiles].map(id=>withProfileLock(config,id,async()=>{
    const directory=await ifPresent(()=>profileDirectory(config,id,false))
    if (directory) await rm(directory,{force:true,recursive:true})
  })))
  if (results.some(result=>result.status==='rejected')) throw Error('Unable to remove Codex PROFILE data')
}

async function removeAppData(config,usage,apps,reconcile) {
  if (typeof config.stateDir!=='string' || !config.stateDir.startsWith('/run/pappai/private/'))
    throw Error('Runner state must be below /run/pappai/private')
  const root=await ifPresent(()=>privateDir(config.stateDir,false))
  if (!root) return
  const appKeys=new Set(apps.map(appStorageKey))
  const matches=key=>appKeys.has(key)!==reconcile
  const results=await Promise.allSettled([
    removeAppSessions(root,matches),
    removeAppModels(root,matches),
    Promise.resolve().then(()=>usage.cleanup(apps,reconcile)),
  ])
  if (results.some(result=>result.status==='rejected')) throw Error('Unable to remove Codex APP data')
}

export async function cleanupNodeData(config,usage,{apps,profiles},{reconcile=false}={}) {
  const actions=[]
  if (reconcile || apps.length) actions.push(removeAppData(config,usage,apps,reconcile))
  if (reconcile || profiles.length) actions.push(removeProfiles(config,profiles,reconcile))
  const results=await Promise.allSettled(actions)
  if (results.some(result=>result.status==='rejected')) throw Error('Unable to remove Codex node data')
  return {}
}
