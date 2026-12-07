import { createHash } from 'node:crypto'
import { join } from 'node:path'

export const nodeIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export function appStorageKey(id) {
  return createHash('sha256').update(id).digest('hex')
}

export function sessionStorageDirectory(stateDir,appId,session) {
  const app=join(stateDir,appStorageKey(appId))
  return session && session!=='default' ? join(app,'named',appStorageKey(session)) : app
}
