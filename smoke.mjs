import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

const r = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const dir = process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-overlay-'))
delete process.env.DSH_PROFILE_DIR
registerHooks({
  resolve(id, context, next) {
    if (id.startsWith('@deepseek-ai/') && context.parentURL?.startsWith(new URL('./lib/', import.meta.url).href)) {
      return next(pathToFileURL(r.resolve(id)).href, context)
    }
    return next(id, context)
  },
})

const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
const originalHome = process.env[homeKey]
const { entries, overlayFile } = await import('./lib/patch.js')
const a = join(dir, 'A'), b = join(dir, 'B'), linkHome = join(dir, 'link-home'), customHost = join(dir, 'custom-host')
mkdirSync(join(a, '.dsh'), { recursive: true })
mkdirSync(b)
mkdirSync(linkHome)
mkdirSync(join(customHost, '.dsh'), { recursive: true })
writeFileSync(join(customHost, '.dsh', 'cordis.patch.yml'), 'not: [valid')

try {
  process.env[homeKey] = dir
  mkdirSync(join(dir, '.dsh'))
  writeFileSync(join(dir, '.dsh', 'cordis.patch.yml'), 'not: [valid')
  assert.equal(overlayFile(dir), undefined, 'Home must not trigger a trust prompt')
  assert.deepEqual(await entries(dir, [dir]), [])
  symlinkSync(join(dir, '.dsh'), join(linkHome, '.dsh'), 'junction')
  assert.equal(overlayFile(linkHome), undefined, 'Symlink to ~/.dsh must be ignored')
  assert.deepEqual(await entries(linkHome, [linkHome]), [])
} finally {
  if (originalHome === undefined) delete process.env[homeKey]
  else process.env[homeKey] = originalHome
}

try {
  process.env.DSH_HOME = join(customHost, '.dsh')
  assert.equal(overlayFile(customHost), undefined, 'Custom DSH_HOME parent must be ignored')
  assert.deepEqual(await entries(customHost, [customHost]), [])
  const linkCustom = join(dir, 'link-custom')
  mkdirSync(linkCustom)
  symlinkSync(join(customHost, '.dsh'), join(linkCustom, '.dsh'), 'junction')
  assert.equal(overlayFile(linkCustom), undefined, 'Symlink to custom DSH_HOME must be ignored')
  assert.deepEqual(await entries(linkCustom, [linkCustom]), [])
} finally {
  process.env.DSH_HOME = dir
}
console.log('PASS ignore home and DSH_HOME recursion')

const patch = text => writeFileSync(join(a, '.dsh', 'cordis.patch.yml'), text)
patch('not: [valid')
assert.deepEqual(await entries(a, []), [])
assert.deepEqual(await entries(b, [b]), [])
symlinkSync(join(a, '.dsh'), join(b, '.dsh'), 'junction')
assert.deepEqual(await entries(b, [a]), [])
console.log('PASS trust')

const probe = '- insert: [{id: probe, name: ./probe.mjs, config: {label: initial}}]\n- id: probe\n  config: {label: private_overlay}\n'
patch(probe)
assert.deepEqual((await entries(a, [a])).map(x => ({ config: x.config, scope: x.scope })), [{ config: { label: 'private_overlay' }, scope: 'workspace' }])
assert.deepEqual((await entries(b, [b])).map(x => x.config), [{ label: 'private_overlay' }])
console.log('PASS shared linked .dsh across projects')

patch(probe + '- id: probe\n  scope: session\n')
assert.deepEqual((await entries(a, [a])).map(x => x.scope), ['session'])
patch('- insert: [{id: bad, name: ./probe.mjs, scope: global}]')
await assert.rejects(entries(a, [a]), /scope/)
patch(probe + '- id: probe\n  disabled: true')
assert.deepEqual(await entries(a, [a]), [])
patch('- id: preset-standard\n  disabled: true')
await assert.rejects(entries(a, [a]), /target/)
console.log('PASS composition and scope validation')

patch(`- insert:
    - id: js
      name: ./probe.mjs
      disabled: !!js workspace.root.length === 0
      config:
        cwd: !!js workspace.root
        args:
          - !!js workspace.root + '/server.js'
    - id: skip
      name: ./missing.mjs
      disabled: !!js true
      config:
        value: !!js nonexistent()`)
assert.deepEqual((await entries(a, [a])).map(x => x.config), [{ cwd: a, args: [a + '/server.js'] }])
assert.deepEqual((await entries(b, [b])).map(x => x.config), [{ cwd: b, args: [b + '/server.js'] }])
const brokenDir = join(dir, 'broken-link')
mkdirSync(brokenDir)
symlinkSync(join(dir, 'nonexistent-target'), join(brokenDir, '.dsh'), 'junction')
assert.equal(overlayFile(brokenDir), undefined)
await assert.rejects(entries(brokenDir, [brokenDir]), /Broken \.dsh link/)
patch('- insert:\n    - id: js\n      name: ./probe.mjs\n      config:\n        value: !!js nonexistent()')
assert.deepEqual(await entries(a, []), [])
await assert.rejects(entries(a, [a]), /expression/)
console.log('PASS trusted !!js')

const overlay = await import('./lib/index.js')
const { LlmAdapter, createUserMessage } = r('@deepseek-ai/dsh-llm')
const { createServer } = await import('node:http')

let mcpDelayMs = 0
let mcpText = 'private-pong'
globalThis.__inFlightStarts = 0
globalThis.__maxConcurrentStarts = 0
const server = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.writeHead(405).end()
  let body = ''
  for await (const chunk of req) body += chunk
  const { id, method, params } = JSON.parse(body)
  if (id == null) return res.writeHead(202).end()
  if (method === 'initialize' && mcpDelayMs > 0) {
    globalThis.__maxConcurrentStarts = Math.max(globalThis.__maxConcurrentStarts, ++globalThis.__inFlightStarts)
    try { await delay(mcpDelayMs) } finally { globalThis.__inFlightStarts-- }
  }
  const result = {
    initialize: {
      protocolVersion: params?.protocolVersion,
      serverInfo: { name: 'probe', version: '1' },
      instructions: 'PROBE_MCP_INSTRUCTIONS',
      capabilities: { tools: {}, resources: {} },
    },
    'tools/list': {
      tools: [
        { name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } },
        { name: 'secret', description: 'secret', inputSchema: { type: 'object', properties: {} } },
      ],
    },
    'tools/call': { content: [{ type: 'text', text: `${params?.name}:${mcpText}` }] },
    'resources/list': { resources: [{ uri: 'probe://doc', name: 'doc' }] },
  }[method]
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(
    JSON.stringify({ jsonrpc: '2.0', id, ...(result ? { result } : { error: { code: -32601, message: 'Method not found' } }) }),
  )
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

const llmRequests = []
class MockAdapter extends LlmAdapter {
  async *stream(options) {
    llmRequests.push({
      system: [
        options.system ?? '',
        ...options.messages.filter(m => m.role === 'system').flatMap(m => m.content.map(b => b.text ?? '')),
      ].join('\n'),
      tools: (options.tools ?? []).map(t => t.name),
    })
    const hasToolResult = options.messages.some(m => m.role === 'tool')
    if (!hasToolResult && (options.tools ?? []).some(t => t.name === 'mcp__test__ping')) {
      const callId = `call_${crypto.randomUUID()}`
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'mcp__test__ping', argumentsDelta: '{}' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'mcp__test__ping', arguments: '{}' } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'done' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const ctx = new (r('@deepseek-ai/cordis').Context)()
async function add(plugin, config = {}) {
  const p = typeof plugin === 'string' ? r('@deepseek-ai/dsh-' + plugin) : plugin
  const f = ctx.plugin(p.default ?? p, config)
  await f.await()
  if (f.error) throw f.error
  return f
}

try {
  for (const name of 'session-persistence-jsonl session-data-persisted session-projection session-store system-prompt tools tool-registry-native mcp-resources llm agent agent-loop'.split(' ')) {
    await add(name, name === 'session-persistence-jsonl' ? { root: join(dir, 'sessions'), compression: 'none' } : {})
  }
  await add('skill')
  ctx.llm.registerAdapter(['mock'], new MockAdapter())

  const denied = join(dir, 'denied'), sharedProject = join(dir, 'C')
  mkdirSync(denied)
  mkdirSync(sharedProject)
  symlinkSync(join(a, '.dsh'), join(denied, '.dsh'), 'junction')
  symlinkSync(join(a, '.dsh'), join(sharedProject, '.dsh'), 'junction')
  const deniedVariant = (process.platform === 'win32' ? denied[0].toLowerCase() + denied.slice(1) : denied) + (process.platform === 'win32' ? '\\' : '/')

  const make = cwd => ctx.agents.create({
    sessionId: crypto.randomUUID(),
    agentOptions: { provider: 'mock', model: 'mock-1' },
    meta: { cwd },
  })
  const callTool = async ({ agent }, name, args = {}) => JSON.stringify(
    (await ctx.tools.execute({
      agent,
      calls: [{ type: 'tool-call', id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }],
      signal: AbortSignal.timeout(5000),
    })).results[0].result,
  )

  writeFileSync(
    join(a, '.dsh', 'probe.mjs'),
    `export function apply(ctx,c){ctx.tools.register({name:c.label,description:'probe',parameters:{type:'object'},output:{schema:{type:'string'},render:v=>v},execute:async()=>'ok'})}`,
  )
  writeFileSync(
    join(a, '.dsh', 'track.mjs'),
    `export function apply(ctx){globalThis.__overlayDisposed=false;ctx.effect(()=>()=>{globalThis.__overlayDisposed=true})}`,
  )
  writeFileSync(
    join(a, '.dsh', 'badstop.mjs'),
    `export function apply(ctx){ctx.effect(()=>()=>{throw Error('dispose boom')})}`,
  )
  writeFileSync(
    join(a, '.dsh', 'pending.mjs'),
    `export const inject=['absentService'];export function apply(){}`,
  )
  writeFileSync(
    join(a, '.dsh', 'exclusive.mjs'),
    `export async function apply(ctx,c){
      const map=(globalThis.__locks??=new Map());
      const key=c.key??'default';
      if(map.get(key))throw Error('EXCLUSIVE_LOCK_CONFLICT:'+key);
      map.set(key,true);
      globalThis.__exclusiveReady=false;
      globalThis.__exclusiveStarts=(globalThis.__exclusiveStarts??0)+1;
      if(c.delayMs){
        globalThis.__maxConcurrentStarts=Math.max(globalThis.__maxConcurrentStarts??0,++globalThis.__inFlightStarts);
        try{await new Promise(r=>setTimeout(r,c.delayMs))}finally{globalThis.__inFlightStarts--}
      }
      globalThis.__exclusiveReady=true;
      ctx.tools.register({name:c.tool??'exclusive_tool',description:'exclusive',parameters:{type:'object'},output:{schema:{type:'string'},render:v=>v},execute:async()=>c.value??'ok'});
      ctx.skills.register({name:'project-only-skill',description:'scoped skill',content:'PROJECT_SKILL_BODY',source:'custom'});
      ctx.on('tools/pre-execute',async(_exec,next)=>{globalThis.__scopedPreExec=(globalThis.__scopedPreExec??0)+1;return next()});
      ctx.effect(()=>()=>{map.set(key,false)});
    }`,
  )
  writeFileSync(
    join(a, '.dsh', 'per-session.mjs'),
    `export function apply(ctx){
      const n=(globalThis.__sessionStarts=(globalThis.__sessionStarts??0)+1);
      ctx.tools.register({name:'session_only',description:'session',parameters:{type:'object'},output:{schema:{type:'string'},render:v=>v},execute:async()=>'s'+n});
    }`,
  )

  const blockingHost = await add(overlay, {
    trustedRoots: [a, sharedProject, denied],
    untrustedRoots: [deniedVariant],
    startup: 'blocking',
    idleTtlMs: 0,
  })
  assert.match((await ctx.skills.get('dsh-project-plugins'))?.content ?? '', /cordis\.patch\.yml/)
  console.log('PASS skill before any project')

  patch(probe + '- insert: [{id: broken, name: ./missing.mjs}]')
  await assert.rejects(make(a), err => /Project plugins failed \[broken\]/.test(err.message) && Boolean(err.cause))
  patch('- insert:\n    - {id: first, name: ./track.mjs}\n    - {id: second, name: ./badstop.mjs}\n    - {id: third, name: ./missing.mjs}\n')
  await assert.rejects(make(a), /Project plugins failed \[third\]/)
  assert.equal(globalThis.__overlayDisposed, true)
  delete globalThis.__overlayDisposed
  patch(probe + '- insert: [{id: pending, name: ./pending.mjs}]')
  await assert.rejects(make(a), /Project plugins failed \[pending\]/)
  await blockingHost.dispose()
  console.log('PASS rollback and diagnostics')

  const host = await add(overlay, {
    trustedRoots: [a, sharedProject, denied],
    untrustedRoots: [deniedVariant],
    startup: 'background',
    idleTtlMs: 90,
  })

  globalThis.__exclusiveStarts = 0
  globalThis.__sessionStarts = 0
  mcpDelayMs = 220
  const mcp = `- insert:
    - id: excl
      name: ./exclusive.mjs
      config:
        key: !!js workspace.root
        delayMs: 220
        value: v1
    - id: sess
      name: ./per-session.mjs
      scope: session
    - id: test
      name: '@deepseek-ai/dsh-mcp-client'
      config: {serverName: test, transport: streamable-http, url: 'http://127.0.0.1:${server.address().port}/mcp', failOnStartupError: true}
    - id: ondemand
      name: '@deepseek-ai/dsh-mcp-client'
      config: {serverName: ondemand, transport: streamable-http, url: 'http://127.0.0.1:${server.address().port}/mcp', toolLoading: on-demand, failOnStartupError: true}
`
  patch(probe + mcp)

  globalThis.__maxConcurrentStarts = 0
  const [first, second] = await Promise.all([make(a), make(a)])
  assert.equal(globalThis.__exclusiveReady, false, 'agent/created must return before background warmup finishes')

  llmRequests.length = 0
  first.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
  await first.agent.whenIdle()
  assert.ok(globalThis.__maxConcurrentStarts >= 3, `Expected parallel plugin startup (>=3 concurrent), got ${globalThis.__maxConcurrentStarts}`)

  assert.ok(llmRequests.length >= 2, 'Expected tool-call step followed by final answer step')
  assert.ok(llmRequests[0].tools.includes('mcp__test__ping'), 'First model step must wait for overlay tools via runMaintenance')
  assert.ok(llmRequests[0].tools.includes('exclusive_tool'))
  assert.ok(llmRequests[0].tools.includes('session_only'))
  assert.ok(llmRequests[0].tools.includes('mcp__ondemand__load_tools'))
  assert.ok(llmRequests[0].tools.includes('list_mcp_resources'))
  assert.match(llmRequests[0].system, /PROBE_MCP_INSTRUCTIONS/)
  assert.match(llmRequests[0].system, /On-demand tools from MCP server ondemand/)
  assert.equal(globalThis.__exclusiveStarts, 1, 'Workspace plugin must start only once across concurrent sessions')
  assert.equal((await ctx.skills.get('project-only-skill', { scope: first.agent }))?.content, 'PROJECT_SKILL_BODY')
  assert.match(await callTool(first, 'list_mcp_resources', { server: 'test' }), /probe:\/\/doc/)

  second.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi2' }], source: { kind: 'user' } }))
  await second.agent.whenIdle()
  assert.equal(globalThis.__exclusiveStarts, 1)
  assert.equal(globalThis.__sessionStarts, 2, 'scope: session plugin must instantiate once per session')
  assert.notEqual(await callTool(first, 'session_only'), await callTool(second, 'session_only'))

  assert.equal(ctx.tools.get('mcp__ondemand__secret', first.agent), undefined)
  await callTool(first, 'mcp__ondemand__load_tools', { tools: ['secret'] })
  assert.ok(ctx.tools.get('mcp__ondemand__secret', first.agent))
  assert.equal(ctx.tools.get('mcp__ondemand__secret', second.agent), undefined, 'On-demand loaded tools must stay scoped to the loading session')
  assert.match(await callTool(first, 'mcp__ondemand__secret'), /secret:private-pong/)
  console.log('PASS non-blocking +, runMaintenance gate, exclusive workspace pool, on-demand MCP, and scope: session')

  mcpDelayMs = 0
  const linked = await make(sharedProject), other = await make(b), deniedAgent = await make(denied), untrustedBroken = await make(brokenDir)
  linked.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
  await linked.agent.whenIdle()
  assert.ok(ctx.tools.get('private_overlay', linked.agent))
  assert.ok(!ctx.tools.get('private_overlay', other.agent))
  assert.ok(!ctx.tools.get('private_overlay', deniedAgent.agent))
  assert.ok(!ctx.tools.get('private_overlay', untrustedBroken.agent))
  assert.equal(globalThis.__exclusiveStarts, 2, 'Separate project root sharing .dsh symlink gets its own workspace runtime')

  await linked.dispose()
  await deniedAgent.dispose()
  await untrustedBroken.dispose()
  await second.dispose()
  assert.match(await callTool(first, 'mcp__test__ping'), /ping:private-pong/)
  const preExecBeforeOther = globalThis.__scopedPreExec
  assert.match(await callTool(other, 'mcp__test__ping'), /UNKNOWN_TOOL/)
  assert.match(await callTool(other, 'list_mcp_resources', { server: 'test' }), /UNKNOWN_TOOL/)
  assert.equal(await ctx.skills.get('project-only-skill', { scope: other.agent }), undefined)
  assert.equal(globalThis.__scopedPreExec, preExecBeforeOther, 'Scoped listener must not fire for other workspace agents')

  patch(`- insert:
    - id: excl
      name: ./exclusive.mjs
      config:
        key: !!js workspace.root
        value: v2
`)
  const updated = await make(a)
  updated.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'check update' }], source: { kind: 'user' } }))
  await updated.agent.whenIdle()
  assert.match(await callTool(updated, 'exclusive_tool'), /v2/)
  assert.match(await callTool(first, 'exclusive_tool'), /v2/)
  assert.equal(globalThis.__locks.get(a), true)
  console.log('PASS hot patch reload disposes old exclusive runtime before starting new one')

  const startsBeforeIdleReuse = globalThis.__exclusiveStarts
  await first.dispose()
  await updated.dispose()
  await delay(25)
  const warmReused = await make(a)
  assert.ok(ctx.tools.get('exclusive_tool', warmReused.agent), 'Warm pool without session rows must attach synchronously in agent/created')
  assert.equal(globalThis.__exclusiveStarts, startsBeforeIdleReuse, 'Reopening within idleTtlMs must reuse existing workspace runtime')
  await warmReused.dispose()
  await delay(140)
  assert.equal(globalThis.__locks.get(a), false, 'Workspace runtime must dispose after idleTtlMs expires')
  console.log('PASS warm synchronous attach and idleTtlMs expiration')

  await host.dispose()
  await other.dispose()

  const lazyHost = await add(overlay, {
    trustedRoots: [a],
    untrustedRoots: [],
    startup: 'lazy',
    idleTtlMs: 50,
  })
  const startsBeforeLazy = globalThis.__exclusiveStarts
  const lazySession = await make(a)
  await delay(40)
  assert.equal(globalThis.__exclusiveStarts, startsBeforeLazy, 'Lazy mode must not start workspace runtime on blank session creation')
  llmRequests.length = 0
  lazySession.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'wake lazy' }], source: { kind: 'user' } }))
  await lazySession.agent.whenIdle()
  assert.equal(globalThis.__exclusiveStarts, startsBeforeLazy + 1)
  assert.ok(llmRequests[0].tools.includes('exclusive_tool'))

  patch('- insert: [{id: broken_bg, name: ./missing.mjs}]')
  const brokenSession = await make(a)
  let reportedError
  ctx.once('agent/error', ({ agent, error }) => {
    if (agent === brokenSession.agent) reportedError = error
  })
  brokenSession.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'trigger error' }], source: { kind: 'user' } }))
  await brokenSession.agent.whenIdle()
  assert.match(reportedError?.message ?? '', /Project plugins failed \[broken_bg\]/)

  patch(`- insert:
    - id: excl
      name: ./exclusive.mjs
      config:
        key: !!js workspace.root
        value: recovered
`)
  brokenSession.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'retry after fix' }], source: { kind: 'user' } }))
  await brokenSession.agent.whenIdle()
  assert.match(await callTool(brokenSession, 'exclusive_tool'), /recovered/)

  await lazyHost.dispose()
  assert.match(await callTool(lazySession, 'exclusive_tool'), /UNKNOWN_TOOL/)
  await lazySession.dispose()
  await brokenSession.dispose()
  console.log('PASS lazy mode, turn error reporting, live recovery after patch fix, and unload')
} finally {
  server.close()
  await ctx.fiber.dispose()
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}
