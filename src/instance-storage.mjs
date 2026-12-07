import { lstat, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { appStorageKey } from './storage-keys.mjs'
import { privateDir } from './policy.mjs'
import { InstanceQueue } from './instance-queue.mjs'

export async function openInstanceQueue(config,appId,settings) {
  const root=await privateDir(config.stateDir)
  const app=await privateDir(join(root,appStorageKey(appId)))
  const metadata=await privateDir(join(app,'instance'))
  const file=join(metadata,'queue.sqlite')
  const entry=await lstat(file).catch(error=>{ if (error.code!=='ENOENT') throw error })
  if (entry && !entry.isFile()) throw Error('Invalid APP instance storage')
  const queue=new InstanceQueue(file,settings)
  try {
    const legacy=await lstat(join(app,'thread.json')).catch(error=>{ if (error.code!=='ENOENT') throw error })
    if (legacy?.isFile()) queue.ensure('default')
    return queue
  } catch (error) {
    queue.close()
    throw error
  }
}

export async function deleteSessionStorage(config,appId,session) {
  const root=await privateDir(config.stateDir,false)
  const app=await privateDir(join(root,appStorageKey(appId)),false)
  if (session!=='default') {
    const named=join(app,'named')
    const exists=await lstat(named).catch(error=>{ if (error.code!=='ENOENT') throw error })
    if (!exists) return
    await privateDir(named,false)
    await rm(join(named,appStorageKey(session)),{recursive:true,force:true})
    return
  }
  for (const name of ['thread.json','thread.json.reset','thread.json.context','thread.json.context.tmp','sessions','sqlite']) {
    await rm(join(app,name),{recursive:true,force:true})
  }
}
