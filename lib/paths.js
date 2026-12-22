import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

export function realOrNull(path) {
  try { return realpathSync.native(path) } catch { return null }
}

export function canonicalPath(path) {
  if (!path || !isAbsolute(path)) return ''
  const resolved = resolve(path)
  return realOrNull(resolved) ?? resolved
}

export function samePath(a, b) {
  if (!a || !b || !isAbsolute(a) || !isAbsolute(b)) return false
  if (relative(a, b) === '') return true
  const ca = canonicalPath(a), cb = canonicalPath(b)
  return relative(ca, cb) === ''
}
