import { Service } from '@deepseek-ai/cordis'
import { carrierKeyOf, createScope, isScopeCarrier, scopeOf } from '@deepseek-ai/dsh-scope'

const SCOPED_SERVICES = ['tools', 'mcpResources', 'systemPrompt', 'skills', 'commands']

const WATERFALL_EVENTS = new Set([
  'agent/pre-step',
  'agent/request-error',
  'approval/request',
  'compaction/summary-error',
  'connection/request',
  'fs/delete-intent',
  'fs/edit-intent',
  'fs/write-intent',
  'im/before-send',
  'im/message',
  'llm-pi-ai/request-headers',
  'llm/stream',
  'schedule/resolve-agent',
  'session-telemetry/record',
  'system-prompt/assemble',
  'tools/execute',
  'tools/post-execute',
  'tools/pre-execute',
  'tools/ptc-dispatch-log',
  'user-questions/request',
  'webserver/request',
  'webserver/upgrade',
  'working-directory/access',
  'workspace/session-activity',
])

export async function mountPlugins(targetCtx, rows, isClosed = () => false) {
  const fibers = []
  let closed = false
  async function stop() {
    if (closed) return
    closed = true
    for (const fiber of [...fibers].reverse()) {
      try { await fiber.dispose() } catch {}
    }
  }
  let currentId
  try {
    const mounted = new Array(rows.length)
    const outcomes = await Promise.allSettled(rows.map(async (row, index) => {
      const plugin = await import(row.name)
      if (closed || isClosed()) return
      const fiber = targetCtx.plugin(plugin.default ?? plugin, row.config ?? {})
      mounted[index] = fiber
      fibers.push(fiber)
      await fiber.await()
      if (fiber.error) throw fiber.error
    }))
    for (let i = 0; i < outcomes.length; i++) {
      if (outcomes[i].status === 'rejected') {
        currentId = rows[i]?.id
        throw outcomes[i].reason
      }
    }
    for (let i = 0; i < rows.length; i++) {
      const fiber = mounted[i]
      if (!fiber) continue
      currentId = rows[i]?.id
      await fiber.await()
      if (fiber.error || Object.keys(fiber.inject).some(key => fiber.ctx.get(key) === undefined)) {
        throw Error('Unresolved plugin dependencies')
      }
    }
    if (isClosed()) await stop()
    return stop
  } catch (error) {
    await stop()
    const where = currentId ? ` [${currentId}]` : ''
    const detail = error instanceof Error && error.message ? `: ${error.message}` : ''
    throw Error(`Project plugins failed${where}: check module, dependencies and config in .dsh/cordis.patch.yml${detail}`, { cause: error })
  }
}

export function createWorkspaceRuntime(hostCtx, options) {
  const {
    root,
    stamp,
    rows,
    hasSessionRows = false,
    priorDispose,
    getIdleTtlMs = () => 300000,
    onExpire = () => {},
    onFail = () => {},
  } = options

  const wsKey = {}
  const wsScope = createScope(hostCtx, wsKey)
  const shadowScope = createScope(hostCtx, wsKey)
  const records = new Set()
  const leases = new Map()
  const liveSessions = new Set()
  const knownAgents = new WeakSet()

  let state = 'starting'
  let startupError
  let stopPlugins
  let idleTimer
  let disposing

  function clearIdleTimer() {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  function scheduleIdleCheck() {
    clearIdleTimer()
    if (state === 'disposed' || state === 'failed' || leases.size > 0) return
    const ttl = getIdleTtlMs()
    if (!(ttl > 0)) {
      onExpire(runtime)
      void dispose()
      return
    }
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      if (leases.size === 0 && state !== 'disposed') {
        onExpire(runtime)
        void dispose()
      }
    }, ttl)
    idleTimer.unref?.()
  }

  function addRecord(mountOnCtx, { skipShadow = false, onDispose } = {}) {
    const undoShadow = skipShadow ? undefined : mountOnCtx(shadowScope.ctx)
    const perAgent = new Map()
    const entry = {
      mount(agent, projCtx) {
        if (!perAgent.has(agent)) perAgent.set(agent, mountOnCtx(projCtx))
      },
      unmount(agent) {
        const undo = perAgent.get(agent)
        if (undo) {
          perAgent.delete(agent)
          undo()
        }
      },
    }
    records.add(entry)
    try {
      for (const [agent, lease] of leases) {
        if (lease.mounted) entry.mount(agent, lease.scope.ctx)
      }
    } catch (error) {
      for (const agent of [...perAgent.keys()]) entry.unmount(agent)
      records.delete(entry)
      try { undoShadow?.() } catch {}
      try { onDispose?.() } catch {}
      throw error
    }
    return () => {
      if (!records.delete(entry)) return
      for (const agent of [...perAgent.keys()]) {
        try { entry.unmount(agent) } catch {}
      }
      try { undoShadow?.() } catch {}
      try { onDispose?.() } catch {}
    }
  }

  function effectRecord(callerCtx, mountOnCtx, opts) {
    const callerScope = scopeOf(callerCtx)
    if (callerScope !== undefined && callerScope !== wsKey) {
      return callerCtx.effect(() => {
        const direct = createScope(hostCtx, callerScope)
        let undo
        try {
          undo = mountOnCtx(direct.ctx)
        } catch (error) {
          void direct.dispose()
          throw error
        }
        return () => {
          try { undo?.() } finally { void direct.dispose() }
        }
      })
    }
    return callerCtx.effect(() => addRecord(mountOnCtx, opts))
  }

  function attachTracker(instance, key) {
    instance.ctx = wsScope.ctx
    instance.name = key
    Object.defineProperty(instance, Service.tracker, {
      value: { associate: key, property: 'ctx' },
    })
    return instance
  }

  class ToolsProxy {
    constructor(ctx) { attachTracker(this, 'tools'); this.ctx = ctx }
    register(tool) { return effectRecord(this.ctx, c => c.get('tools').register(tool)) }
    include(registry) { return effectRecord(this.ctx, c => c.get('tools').include(registry)) }
    guard(guard) { return effectRecord(this.ctx, c => c.get('tools').guard(guard)) }
    restrict(filter) { return effectRecord(this.ctx, c => c.get('tools').restrict(filter), { skipShadow: true }) }
    setRoot(registry) { return effectRecord(this.ctx, c => c.get('tools').setRoot(registry), { skipShadow: true }) }
    setHosts(registry) { return effectRecord(this.ctx, c => c.get('tools').setHosts(registry), { skipShadow: true }) }
    get(name, scope) { return hostCtx.get('tools').get(name, scope ?? wsKey) }
    getAll(scope) { return hostCtx.get('tools').getAll(scope ?? wsKey) }
    execute(input) { return hostCtx.get('tools').execute(input) }
    checkGuards(exec) { return hostCtx.get('tools').checkGuards(exec) }
  }

  class McpResourcesProxy {
    constructor(ctx) { attachTracker(this, 'mcpResources'); this.ctx = ctx }
    register(server, provider) { return effectRecord(this.ctx, c => c.get('mcpResources').register(server, provider)) }
  }

  class SystemPromptProxy {
    constructor(ctx) { attachTracker(this, 'systemPrompt'); this.ctx = ctx }
    section(sec) { return effectRecord(this.ctx, c => c.get('systemPrompt').section(sec)) }
    context(def) { return effectRecord(this.ctx, c => c.get('systemPrompt').context(def)) }
    suppressRuntimeContext() { return effectRecord(this.ctx, c => c.get('systemPrompt').suppressRuntimeContext()) }
    tools(provider) { return effectRecord(this.ctx, c => c.get('systemPrompt').tools(provider)) }
    variable(name, provider) { return effectRecord(this.ctx, c => c.get('systemPrompt').variable(name, provider)) }
    getSectionOrder(name) { return hostCtx.get('systemPrompt').getSectionOrder(name) }
    getContextOrder(name) { return hostCtx.get('systemPrompt').getContextOrder(name) }
    refreshContext(assembly, context) { return hostCtx.get('systemPrompt').refreshContext(assembly, context) }
    assemble(context) { return hostCtx.get('systemPrompt').assemble(context) }
  }

  class SkillsProxy {
    constructor(ctx) { attachTracker(this, 'skills'); this.ctx = ctx }
    register(skill) { return effectRecord(this.ctx, c => c.get('skills').register(skill)) }
    registerProvider(create) {
      const callerCtx = this.ctx
      const callerScope = scopeOf(callerCtx)
      if (callerScope !== undefined && callerScope !== wsKey) {
        return effectRecord(callerCtx, c => c.get('skills').registerProvider(create))
      }
      const life = new AbortController()
      const controls = new Set()
      let provider
      try {
        provider = create({
          signal: life.signal,
          invalidate() {
            for (const ctrl of controls) ctrl.invalidate()
          },
        })
      } catch (error) {
        life.abort(error)
        throw error
      }
      return effectRecord(
        callerCtx,
        c => c.get('skills').registerProvider(ctrl => {
          controls.add(ctrl)
          ctrl.signal.addEventListener('abort', () => controls.delete(ctrl), { once: true })
          return provider
        }),
        { onDispose: () => life.abort(Error(`skill provider "${provider.name}" disposed`)) },
      )
    }
    list(opts) { return hostCtx.get('skills').list(opts) }
    snapshot(opts) { return hostCtx.get('skills').snapshot(opts) }
    get(name, opts) { return hostCtx.get('skills').get(name, opts) }
  }

  class CommandsProxy {
    constructor(ctx) { attachTracker(this, 'commands'); this.ctx = ctx }
    register(definition) { return effectRecord(this.ctx, c => c.get('commands').register(definition)) }
    registerFileReceiptResolver(resolver) { return hostCtx.get('commands').registerFileReceiptResolver(resolver) }
    list(agent) { return hostCtx.get('commands').list(agent) }
    find(agent, name) { return hostCtx.get('commands').find(agent, name) }
    execute(agent, line, attachments, signal) { return hostCtx.get('commands').execute(agent, line, attachments, signal) }
  }

  const proxyClasses = {
    tools: ToolsProxy,
    mcpResources: McpResourcesProxy,
    systemPrompt: SystemPromptProxy,
    skills: SkillsProxy,
    commands: CommandsProxy,
  }

  const offListenerHook = hostCtx.on('internal/listener', function (eventName, listener, opts) {
    if (scopeOf(this) !== wsKey || opts?.global) return
    if (typeof eventName === 'string' && eventName.startsWith('internal/')) return
    return this.fiber.effect(() => hostCtx.on(eventName, function (...args) {
      if (isScopeCarrier(this)) {
        const key = carrierKeyOf(this)
        const matched = key !== undefined && (
          (leases.get(key)?.mounted === true)
          || liveSessions.has(key)
          || (eventName === 'agent/disposed' && knownAgents.has(key))
        )
        if (!matched) {
          if (WATERFALL_EVENTS.has(eventName) && typeof args.at(-1) === 'function') return args.at(-1)()
          return
        }
      }
      return Reflect.apply(listener, this, args)
    }, opts))
  })

  function mountLease(lease) {
    if (lease.released || lease.mounted || state !== 'ready') return
    const applied = []
    try {
      for (const entry of records) {
        entry.mount(lease.agent, lease.scope.ctx)
        applied.push(entry)
      }
      lease.mounted = true
      if (lease.agent.session) liveSessions.add(lease.agent.session)
      knownAgents.add(lease.agent)
    } catch (error) {
      for (const entry of applied.reverse()) {
        try { entry.unmount(lease.agent) } catch {}
      }
      throw error
    }
  }

  function retain(agent) {
    clearIdleTimer()
    const existing = leases.get(agent)
    if (existing) return existing.handle
    const scope = createScope(hostCtx, agent)
    const lease = {
      agent,
      scope,
      mounted: false,
      released: false,
      handle: {
        mount() { mountLease(lease) },
        async release() {
          if (lease.released) return
          lease.released = true
          if (leases.get(agent) === lease) leases.delete(agent)
          if (lease.mounted) {
            lease.mounted = false
            if (agent.session) liveSessions.delete(agent.session)
            for (const entry of records) {
              try { entry.unmount(agent) } catch {}
            }
          }
          try { await scope.dispose() } catch {}
          scheduleIdleCheck()
        },
      },
    }
    leases.set(agent, lease)
    return lease.handle
  }

  async function dispose() {
    if (disposing) return disposing
    disposing = (async () => {
      state = 'disposed'
      clearIdleTimer()
      offListenerHook()
      const currentLeases = [...leases.values()]
      leases.clear()
      liveSessions.clear()
      for (const lease of currentLeases) {
        lease.released = true
        lease.mounted = false
        for (const entry of records) {
          try { entry.unmount(lease.agent) } catch {}
        }
        try { await lease.scope.dispose() } catch {}
      }
      try { await stopPlugins?.() } catch {}
      records.clear()
      try { await shadowScope.dispose() } catch {}
      try { await wsScope.dispose() } catch {}
    })()
    return disposing
  }

  const ready = (async () => {
    try {
      if (priorDispose) await priorDispose
      if (state === 'disposed') return
      await Promise.all([wsScope.ctx.fiber.await(), shadowScope.ctx.fiber.await()])
      if (state === 'disposed') return
      let wsCtx = wsScope.ctx
      for (const key of SCOPED_SERVICES) wsCtx = wsCtx.isolate(key)
      for (const key of SCOPED_SERVICES) {
        const ProxyClass = proxyClasses[key]
        let disposeProxy
        const sync = () => {
          const available = hostCtx.get(key) !== undefined
          if (available && !disposeProxy && state !== 'disposed') {
            disposeProxy = wsCtx.provide(key, new ProxyClass(wsCtx))
          } else if (!available && disposeProxy) {
            const stop = disposeProxy
            disposeProxy = undefined
            void stop()
          }
        }
        sync()
        wsScope.ctx.on('internal/service', (serviceName) => {
          if (serviceName === key) sync()
        }, { global: true })
      }
      if (state === 'disposed') return
      if (rows.length > 0) {
        stopPlugins = await mountPlugins(wsCtx, rows, () => state === 'disposed')
      }
      if (state === 'disposed') {
        await stopPlugins?.()
        return
      }
      state = 'ready'
      if (leases.size === 0) scheduleIdleCheck()
    } catch (error) {
      startupError = error
      state = 'failed'
      onFail(runtime)
      await dispose()
      throw error
    }
  })()
  ready.catch(() => {})

  const runtime = {
    root,
    stamp,
    hasSessionRows,
    ready,
    get state() { return state },
    get closed() { return state === 'disposed' || state === 'failed' },
    get error() { return startupError },
    get refCount() { return leases.size },
    retain,
    dispose,
  }

  return runtime
}
