import { createHash } from 'node:crypto'

export const nodeIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export function appStorageKey(id) {
  return createHash('sha256').update(id).digest('hex')
}
