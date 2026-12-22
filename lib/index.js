import z from '@deepseek-ai/schemastery'
import { createScope } from '@deepseek-ai/dsh-scope'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { overlayFile, patchSnapshotSync, readStamp } from './patch.js'
import { canonicalPath, samePath } from './paths.js'
import { createWorkspaceRuntime, mountPlugins } from './runtime.js'
import { trustQueue } from './trust.js'

export const name = 'project-plugins'
export const inject = ['agents']
export const Config = z.object({
  trustedRoots: z.array(z.string()).default([]).volatile(),
  untrustedRoots: z.array(z.string()).default([]).volatile(),
  startup: z.union(['background', 'lazy', 'blocking']).default('background').volatile(),
  idleTtlMs: z.number().min(0).default(300000).volatile(),
})

function waitWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? Error('Aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? Error('Aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

export function apply(ctx, config) {
  ctx.inject(['skills'], c => {
    const file = new URL('../skills/dsh-project-plugins/SKILL.md', import.meta.url)
    const text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
    const match = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/.exec(text)
    if (!match) throw Error('Invalid SKILL.md frontmatter')
    const meta = Object.fromEntries(match[1].split('\n').flatMap(line => {
      const idx = line.indexOf(':')
      return idx > 0 ? [[line.slice(0, idx).trim(), line.slice(idx + 1).trim()]] : []
    }))
    if (!meta.name || !meta.description) throw Error('Missing SKILL.md name or description')
    c.skills.register({ name: meta.name, description: meta.description, content: match[2].trim(), source: 'bundled' })
  })

  const pool = new Map()
  const sessions = new WeakMap()
  const controllers = new Set()
  const entry = ctx.fiber.entry
  let queue
  let stopped = false

  const isListed = (field, root) => field.get().some(item => samePath(item, root))
  const isUntrusted = root => isListed(config.untrustedRoots, root)
  const isTrusted = root => !isUntrusted(root) && isListed(config.trustedRoots, root)

  ctx.inject(['connection', 'configEditor'], owner => {
    const prompts = trustQueue(change => owner.configEditor.edit(entry, change))
    owner.connection.fetch.register({ path: '/api/project-plugins/trust', methods: ['POST'], requestBody: 'buffered', fetch: prompts.fetch })
    queue = prompts
    owner.effect(() => () => { queue = undefined; prompts.close() })
  })

  async function pruneUntrusted() {
    const tasks = []
    for (const [root, runtime] of [...pool]) {
      if (!isTrusted(root)) {
        pool.delete(root)
        tasks.push(runtime.dispose())
      }
    }
    for (const ctrl of [...controllers]) {
      if (!isTrusted(ctrl.root) && ctrl.hasMounts()) {
        tasks.push(ctrl.detachMounts())
      }
    }
    if (tasks.length) await Promise.allSettled(tasks)
  }

  ctx.on('app-boot/config-reload', () => { void pruneUntrusted() })

  ctx.effect(() => async () => {
    stopped = true
    const runtimes = [...pool.values()]
    pool.clear()
    const ctrls = [...controllers]
    controllers.clear()
    await Promise.allSettled([
      ...ctrls.map(ctrl => ctrl.close()),
      ...runtimes.map(rt => rt.dispose()),
    ])
  })

  function acquireWorkspaceRuntime(root, snap) {
    let current = pool.get(root)
    let priorDispose
    const rebind = []
    if (current && (current.closed || current.stamp !== snap.stamp)) {
      pool.delete(root)
      for (const ctrl of controllers) {
        if (ctrl.root === root && ctrl.wsRuntime === current && !ctrl.closed) {
          rebind.push(ctrl)
        }
      }
      for (const ctrl of rebind) ctrl.dropWorkspaceLease()
      priorDispose = current.dispose()
      current = undefined
    }
    if (!current) {
      current = createWorkspaceRuntime(ctx, {
        root,
        stamp: snap.stamp,
        rows: snap.wsRows,
        hasSessionRows: snap.sessRows.length > 0,
        priorDispose,
        getIdleTtlMs: () => stopped ? 0 : config.idleTtlMs.get(),
        onExpire(rt) { if (pool.get(root) === rt) pool.delete(root) },
        onFail(rt) { if (pool.get(root) === rt) pool.delete(root) },
      })
      pool.set(root, current)
      if (rebind.length) {
        for (const ctrl of rebind) ctrl.adoptWorkspaceRuntime(current)
      }
    }
    return current
  }

  function createSessionController(agent, root) {
    const life = new AbortController()
    let wsRuntime
    let wsLease
    let sessScope
    let stopSession
    let inFlight
    let settled = false
    let closed = false
    let failedBg = false
    let turnError
    let maintaining = false

    function dropWorkspaceLease() {
      const lease = wsLease
      wsLease = undefined
      wsRuntime = undefined
      if (lease) void lease.release()
    }

    function adoptWorkspaceRuntime(nextRuntime) {
      if (closed || stopped) return
      const lease = nextRuntime.retain(agent)
      wsRuntime = nextRuntime
      wsLease = lease
      nextRuntime.ready.then(() => {
        if (closed || stopped || wsLease !== lease || !isTrusted(root)) {
          if (wsLease === lease) dropWorkspaceLease()
          return
        }
        lease.mount()
      }, () => {
        if (wsLease === lease) dropWorkspaceLease()
      })
    }

    async function detachMounts() {
      const lease = wsLease
      const stopSess = stopSession
      const sScope = sessScope
      wsLease = undefined
      wsRuntime = undefined
      stopSession = undefined
      sessScope = undefined
      await Promise.allSettled([
        lease?.release(),
        stopSess?.(),
        sScope?.dispose(),
      ])
    }

    function tryAttachWarmSync() {
      if (closed || stopped || settled || !isTrusted(root)) return false
      const current = pool.get(root)
      if (!current || current.state !== 'ready' || current.hasSessionRows) return false
      let file, stamp
      try {
        file = overlayFile(root, { strict: true })
        if (!file) return false
        stamp = readStamp(file)
      } catch {
        return false
      }
      if (current.stamp !== stamp) return false
      const lease = current.retain(agent)
      try {
        lease.mount()
      } catch (error) {
        void lease.release()
        throw error
      }
      wsRuntime = current
      wsLease = lease
      settled = true
      return true
    }

    async function runActivation() {
      if (closed || stopped || isUntrusted(root)) {
        settled = true
        return
      }
      if (!isTrusted(root)) {
        if (!queue || !entry || !overlayFile(root)) {
          settled = true
          return
        }
        const allowed = await queue.ask(root, life.signal)
        if (!allowed) {
          if (!life.signal.aborted) settled = true
          return
        }
      }
      if (closed || stopped || isUntrusted(root)) {
        settled = true
        return
      }
      if (tryAttachWarmSync()) return

      const raw = patchSnapshotSync(root, config.trustedRoots.get())
      if (!raw.rows.length || stopped || closed) {
        const stale = pool.get(root)
        if (stale && stale.stamp !== raw.stamp) {
          pool.delete(root)
          await stale.dispose()
        }
        settled = true
        return
      }

      const wsRows = raw.rows.filter(row => row.scope !== 'session')
      const sessRows = raw.rows.filter(row => row.scope === 'session')
      const snap = { ...raw, wsRows, sessRows }

      let lease
      let runtime
      let localScope
      let localStop
      try {
        if (wsRows.length > 0) {
          runtime = acquireWorkspaceRuntime(root, snap)
          lease = runtime.retain(agent)
          await runtime.ready
          if (closed || stopped || isUntrusted(root)) {
            await lease.release()
            settled = true
            return
          }
          lease.mount()
        } else {
          const stale = pool.get(root)
          if (stale && stale.stamp !== snap.stamp) {
            pool.delete(root)
            await stale.dispose()
          }
        }
        if (sessRows.length > 0) {
          localScope = createScope(agent.ctx, agent)
          await localScope.ctx.fiber.await()
          localStop = await mountPlugins(localScope.ctx, sessRows, () => closed || stopped)
          if (closed || stopped || isUntrusted(root)) {
            await localStop?.()
            await localScope.dispose()
            await lease?.release()
            settled = true
            return
          }
        }
        wsRuntime = runtime
        wsLease = lease
        sessScope = localScope
        stopSession = localStop
        settled = true
      } catch (error) {
        await Promise.allSettled([
          localStop?.(),
          localScope?.dispose(),
          lease?.release(),
        ])
        throw error
      }
    }

    function ensureReady(signal) {
      if (settled || closed || stopped) return Promise.resolve()
      if (!inFlight) {
        failedBg = false
        inFlight = runActivation().finally(() => { inFlight = undefined })
        inFlight.catch(() => {})
      }
      return waitWithSignal(inFlight, signal)
    }

    function startBackground() {
      if (settled || closed || stopped || inFlight) return
      ensureReady().catch(error => {
        if (!closed && !stopped) {
          failedBg = true
          ctx.logger.warn(`project-plugins(${root}): ${error instanceof Error ? error.message : String(error)}`)
        }
      })
    }

    async function gateTurn(signal) {
      if (settled || closed || stopped) return
      turnError = undefined
      if (failedBg && !inFlight) failedBg = false
      try {
        await ensureReady(signal)
      } catch (error) {
        if (!signal?.aborted) turnError = error
      }
    }

    async function close() {
      if (closed) return
      closed = true
      settled = true
      life.abort()
      controllers.delete(ctrl)
      sessions.delete(agent)
      await detachMounts()
    }

    const ctrl = {
      root,
      get wsRuntime() { return wsRuntime },
      get settled() { return settled },
      get closed() { return closed },
      get maintaining() { return maintaining },
      set maintaining(v) { maintaining = v },
      consumeTurnError() {
        const err = turnError
        turnError = undefined
        return err
      },
      hasMounts() { return Boolean(wsLease || stopSession || sessScope) },
      dropWorkspaceLease,
      adoptWorkspaceRuntime,
      detachMounts,
      tryAttachWarmSync,
      ensureReady,
      startBackground,
      gateTurn,
      close,
    }
    return ctrl
  }

  ctx.on('agent/created', async ({ agent, signal }) => {
    const cwd = agent.session.header.cwd
    if (!cwd || !isAbsolute(cwd) || stopped) return
    const root = canonicalPath(cwd)
    if (isUntrusted(root)) return

    if (isTrusted(root)) {
      let hasCandidate = false
      try {
        hasCandidate = Boolean(overlayFile(root, { strict: true }))
      } catch {
        hasCandidate = true
      }
      if (!hasCandidate) {
        const stale = pool.get(root)
        if (stale) {
          pool.delete(root)
          for (const item of controllers) {
            if (item.root === root && item.wsRuntime === stale && !item.closed) void item.detachMounts()
          }
          void stale.dispose()
        }
        return
      }
    } else {
      if (!queue || !entry || !overlayFile(root)) return
    }

    const ctrl = createSessionController(agent, root)
    sessions.set(agent, ctrl)
    controllers.add(ctrl)
    agent.ctx.effect(() => () => ctrl.close())

    if (ctrl.tryAttachWarmSync()) return

    const mode = config.startup.get()
    if (mode === 'blocking') {
      try {
        await ctrl.ensureReady(signal)
      } catch (error) {
        await ctrl.close()
        throw error
      }
      return
    }
    if (mode === 'background') {
      ctrl.startBackground()
    }
  })

  ctx.on('agent/inbox/inserted', ({ agent }) => {
    const ctrl = sessions.get(agent)
    if (!ctrl || ctrl.settled || ctrl.closed || ctrl.maintaining || agent.status !== 'idle') return
    ctrl.maintaining = true
    try {
      void agent.runMaintenance(signal => ctrl.gateTurn(signal))
        .catch(() => {})
        .finally(() => { ctrl.maintaining = false })
    } catch {
      ctrl.maintaining = false
    }
  })

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const ctrl = sessions.get(agent)
    if (!ctrl || ctrl.settled || ctrl.closed) return next()
    const pendingErr = ctrl.consumeTurnError()
    if (pendingErr !== undefined) throw pendingErr
    await ctrl.ensureReady(signal)
    return next()
  })
}
