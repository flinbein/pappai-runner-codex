import { lstat, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { appStorageKey, sessionStorageDirectory } from './storage-keys.mjs'
import { privateDir } from './policy.mjs'
import { InstanceQueue } from './instance-queue.mjs'

export async function openInstanceQueue(config,appId,settings) {
  const root=await privateDir(config.stateDir)
  const app=await privateDir(join(root,appStorageKey(appId)))
  const metadata=await privateDir(join(app,'instance'))
  const file=join(metadata,'queue.sqlite')
  const entry=await lstat(file).catch(error=>{ if (error.code!=='ENOENT') throw error })
  if (entry && !entry.isFile()) throw Error('Invalid APP instance storage')
  return new InstanceQueue(file,settings)
}

export async function deleteSessionStorage(config,appId,session) {
  const root=await privateDir(config.stateDir,false)
  const app=await privateDir(join(root,appStorageKey(appId)),false)
  const named=join(app,'named')
  const exists=await lstat(named).catch(error=>{ if (error.code!=='ENOENT') throw error })
  if (!exists) return
  await privateDir(named,false)
  await rm(sessionStorageDirectory(root,appId,session),{recursive:true,force:true})
}
