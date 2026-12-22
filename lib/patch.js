import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, relative } from 'node:path'
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { interpolate, isJsExpr } from '@deepseek-ai/cordis-plugin-loader'
import { canonicalPath, samePath } from './paths.js'

export function readStamp(file) {
  try {
    return `${file}\0${createHash('sha256').update(readFileSync(file)).digest('hex')}`
  } catch {
    throw Error('Invalid .dsh/cordis.patch.yml')
  }
}

export function patchSnapshotSync(root, trustedRoots = []) {
  if (!root || !isAbsolute(root) || !trustedRoots.length) return { file: undefined, stamp: '', rows: [] }
  const path = canonicalPath(root)
  if (!trustedRoots.some(item => samePath(item, path))) return { file: undefined, stamp: '', rows: [] }
  const file = overlayFile(path, { strict: true })
  if (!file) return { file: undefined, stamp: '', rows: [] }
  const stamp = readStamp(file)
  return { file, stamp, rows: compose(file, path) }
}

export async function entries(root, trustedRoots = []) {
  return patchSnapshotSync(root, trustedRoots).rows
}

function isDshHomePatch(file, realFile) {
  for (const home of [join(homedir(), '.dsh'), resolveDshHome()]) {
    const patch = join(home, 'cordis.patch.yml')
    if (samePath(file, patch) || samePath(realFile, patch)) return true
    const profiles = canonicalPath(join(home, 'profiles'))
    const rel = relative(profiles, realFile)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return true
  }
  return false
}

export function overlayFile(path, { strict = false } = {}) {
  if (!path || !isAbsolute(path)) return
  const root = canonicalPath(path)
  if (root === parse(root).root) return
  if (samePath(root, homedir())) return
  const dir = join(root, '.dsh')
  if (samePath(dir, join(homedir(), '.dsh')) || samePath(dir, resolveDshHome())) return
  const dirLink = lstatSync(dir, { throwIfNoEntry: false })
  if (!dirLink) return
  let dirStat
  try { dirStat = statSync(dir, { throwIfNoEntry: false }) } catch { dirStat = null }
  if (!dirStat) {
    if (strict && dirLink.isSymbolicLink()) throw Error('Broken .dsh link in project')
    return
  }
  if (!dirStat.isDirectory()) {
    if (strict) throw Error('Expected .dsh directory in project')
    return
  }
  const file = join(dir, 'cordis.patch.yml')
  const fileLink = lstatSync(file, { throwIfNoEntry: false })
  if (!fileLink) return
  let fileStat, realFile
  try {
    fileStat = statSync(file, { throwIfNoEntry: false })
    if (fileStat) realFile = realpathSync.native(file)
  } catch { fileStat = null }
  if (!fileStat || !realFile) {
    if (strict && fileLink.isSymbolicLink()) throw Error('Broken cordis.patch.yml link in project')
    return
  }
  if (!fileStat.isFile()) {
    if (strict) throw Error('Expected .dsh/cordis.patch.yml file in project')
    return
  }
  if (isDshHomePatch(file, realFile)) return
  return realFile
}

function compose(file, root) {
  let patches
  try { patches = loadOverlayPatches('project-plugins', file) }
  catch { throw Error('Invalid .dsh/cordis.patch.yml') }
  const scope = Object.freeze({ workspace: Object.freeze({ root }) })
  const allowed = (row, keys) => {
    if (!row || typeof row !== 'object' || Object.keys(row).some(k => !keys.includes(k))) {
      throw Error('Unsupported project patch field')
    }
  }
  const checkScope = value => {
    if (value !== undefined && value !== 'workspace' && value !== 'session') {
      throw Error('Expected workspace or session scope')
    }
  }
  const ids = new Set()
  const scopes = new Map()
  const cleaned = []
  for (const op of patches) {
    if (Object.hasOwn(op, 'insert')) {
      allowed(op, ['insert'])
      if (!Array.isArray(op.insert)) throw Error('Expected insert list')
      const list = []
      for (const row of op.insert) {
        allowed(row, ['id', 'name', 'config', 'disabled', 'scope'])
        if (typeof row.id !== 'string' || !row.id || ids.has(row.id) || typeof row.name !== 'string' || !row.name) {
          throw Error('Expected unique id and plugin name')
        }
        checkScope(row.scope)
        ids.add(row.id)
        scopes.set(row.id, row.scope ?? 'workspace')
        const { scope: _scope, ...rest } = row
        list.push(rest)
      }
      cleaned.push({ insert: list })
    } else {
      allowed(op, ['id', 'config', 'disabled', 'scope'])
      if (!ids.has(op.id)) throw Error('Unknown project plugin target')
      checkScope(op.scope)
      if (op.scope !== undefined) scopes.set(op.id, op.scope)
      const { scope: _scope, ...rest } = op
      if (Object.keys(rest).length > 1) cleaned.push(rest)
    }
  }
  const rows = cleaned.length ? composeEntries([cleaned], () => { throw Error('Invalid project plugin target') }) : []
  for (const row of rows) {
    if (row.disabled != null && typeof row.disabled !== 'boolean' && !isJsExpr(row.disabled)) {
      throw Error('Expected boolean disabled')
    }
  }
  try {
    return rows.filter(row => !interpolate(scope, row.disabled))
      .map(row => ({
        ...row,
        disabled: false,
        scope: scopes.get(row.id) ?? 'workspace',
        config: interpolate(scope, row.config),
      }))
  } catch { throw Error('Invalid !!js expression in .dsh/cordis.patch.yml') }
}
