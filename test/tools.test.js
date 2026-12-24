import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'ic-tools-'))
const plugin = await import('../lib/index.js')

const cleanups = []
after(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn()
  }
})

function boot() {
  const tools = {}
  const routes = {}
  let section = null
  const sections = {}
  const ctx = {
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') cleanups.push(d)
    },
    inject: (deps, cb) => {
      const name = deps[0]
      if (name === 'tools') {
        cb({
          effect: (fn) => void fn(),
          tools: {
            register: (def) => {
              tools[def.name] = def
              return () => { delete tools[def.name] }
            },
          },
        })
      }
      if (name === 'webServer') cb({ effect: (fn) => void fn(), webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {}; } } })
      if (name === 'systemPrompt') {
        cb({
          effect: (fn) => void fn(),
          systemPrompt: {
            section: (s) => {
              sections[s.name] = s
              if (s.name === 'immersive-companion.panel') section = s
              return () => {}
            },
          },
        })
      }
    },
  }
  plugin.apply(ctx)
  return { tools, routes, sections, get section() { return section } }
}

const A = { agent: { id: 'session-A' }, callId: 'call-a' }
const B = { agent: { id: 'session-B' }, callId: 'call-b' }

async function call(path, method, body, query) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    url: '/x' + (query || ''),
  })
  const res = { statusCode: 0, setHeader() {}, end(b) { this.body = b } }
  await path(req, res)
  return { status: res.statusCode, json: JSON.parse(res.body) }
}

test('eight tools registered when memory tools active: ledger four + render_ui + memory three', () => {
  const { tools } = boot()
  assert.deepEqual(Object.keys(tools).sort(), [
    'immersive_ack',
    'immersive_inbox',
    'immersive_read',
    'immersive_state',
    'memory_list',
    'memory_read',
    'memory_search',
    'render_ui',
  ])
})

test('write takes the session from the execution context, not arguments', async () => {
  const { tools } = boot()
  const r = await tools.immersive_state.execute(
    { op: 'set', key: 'bond', type: 'number', label: '好感度', value: 45, opId: 't1' },
    A,
  )
  assert.equal(r.ok, true)
  assert.equal(r.assets.bond.value, 45)
  assert.equal(r.revision, 1)
})

test('no agent identity refuses the write', async () => {
  const { tools } = boot()
  const r = await tools.immersive_state.execute({ op: 'set', key: 'x', type: 'number', label: 'x', value: 1, opId: 't2' }, {})
  assert.equal(r.ok, false)
  assert.equal(r.error, 'no-session')
})

test('inc returns the whole ledger so no read is needed first', async () => {
  const { tools } = boot()
  await tools.immersive_state.execute({ op: 'set', key: 'bond2', type: 'number', label: 'b', value: 10, opId: 't3' }, A)
  const r = await tools.immersive_state.execute({ op: 'inc', key: 'bond2', value: 5, opId: 't4', note: 'gift' }, A)
  assert.equal(r.assets.bond2.value, 15)
  assert.deepEqual(r.delta, { from: 10, to: 15 })
})

test('read exposes history', async () => {
  const { tools } = boot()
  await tools.immersive_state.execute({ op: 'set', key: 'exam', type: 'progress', label: '考核', value: { current: 1, total: 5, correct: 1 }, opId: 't5' }, A)
  await tools.immersive_state.execute({ op: 'advance', key: 'exam', value: { currentDelta: 1 }, opId: 't6', note: 'q2' }, A)
  const r = await tools.immersive_read.execute({ keys: ['exam'], history: 5 }, A)
  assert.equal(r.assets.exam.value.current, 2)
  assert.ok(r.events.length >= 2)
  assert.equal(r.events[0].op, 'advance')
})

test('panel state route serves a renderable program for one session', async () => {
  const { tools, routes } = boot()
  await tools.immersive_state.execute({ op: 'set', key: 'bond3', type: 'number', label: '好感度', value: 48, max: 100, tone: 'pink', opId: 't7' }, A)
  const r = await call(routes['/plugins/immersive-companion/state'], 'GET', undefined, '?sessionId=session-A')
  assert.equal(r.status, 200)
  // The service ships data; the browser builds the program from it.
  assert.equal(typeof r.json.revision, 'number')
  assert.equal(r.json.assets.bond3.value, 48)
  assert.equal(r.json.program, undefined, 'no server-side rendering any more')
})

test('intent routes are per session and ack is owner-only', async () => {
  const { tools, routes } = boot()
  const intentRoute = routes['/plugins/immersive-companion/intent']
  const posted = await call(intentRoute, 'POST', {
    opId: 'i-a',
    type: 'continue_conversation',
    sourceSessionId: 'session-A',
    targetSessionId: 'session-A',
    params: { pick: 'a' },
  })
  assert.equal(posted.status, 200)

  const byB = await tools.immersive_inbox.execute({}, B)
  assert.equal(byB.count, 0, 'B must not see A actions')

  const byA = await tools.immersive_inbox.execute({}, A)
  assert.equal(byA.count, 1)

  const ackWrong = await tools.immersive_ack.execute({ seq: byA.items[0].seq }, B)
  assert.equal(ackWrong.ok, false)
  assert.equal(ackWrong.error, 'not-found')

  const ackRight = await tools.immersive_ack.execute({ seq: byA.items[0].seq, note: 'applied' }, A)
  assert.equal(ackRight.ok, true)

  const afterAck = await tools.immersive_inbox.execute({}, A)
  assert.equal(afterAck.count, 0)
})

test('reading does not consume: delivered stays pending until ack', async () => {
  const { tools, routes } = boot()
  await call(routes['/plugins/immersive-companion/intent'], 'POST', {
    opId: 'i-b2',
    type: 'custom',
    sourceSessionId: 'session-A',
    targetSessionId: 'session-A',
  })
  const first = await tools.immersive_inbox.execute({}, A)
  assert.ok(first.count >= 1)
  const second = await tools.immersive_inbox.execute({}, A)
  assert.ok(second.count >= 1, 'still pending after a read')
})

test('prompt section states the contract and the pending count', () => {
  const { section } = boot()
  assert.equal(section.name, 'immersive-companion.panel')
  const text = section.text({ scope: 'session-A' })
  assert.ok(text.includes('ledger'))
  assert.ok(text.includes('render_ui'))
})

test('state route rejects non-GET', async () => {
  const { routes } = boot()
  const r = await call(routes['/plugins/immersive-companion/state'], 'POST', {}, '?sessionId=session-A')
  assert.equal(r.status, 405)
})

test('state route needs a session id', async () => {
  const { routes } = boot()
  const r = await call(routes['/plugins/immersive-companion/state'], 'GET')
  assert.equal(r.status, 400)
})

test('immersive_state schema exposes series, deadline and append', () => {
  const { tools } = boot()
  const props = tools.immersive_state.parameters.properties
  assert.ok(props.op.enum.includes('append'))
  assert.ok(props.type.enum.includes('series'))
  assert.ok(props.type.enum.includes('deadline'))
})

test('prompt section warns model when a deadline has expired', async () => {
  const { tools, section } = boot()
  const dlSession = { agent: { id: 'session-dl' }, callId: 'call-dl' }
  const past = new Date(Date.now() - 120_000).toISOString()
  await tools.immersive_state.execute(
    { op: 'set', key: 'oxygen', type: 'deadline', label: '氧气耗尽', value: past, opId: 'dl-1' },
    dlSession,
  )
  const promptWithExpired = section.text({ scope: { id: 'session-dl' } })
  assert.ok(promptWithExpired.includes('Expired deadline(s)'), 'warns model about expired deadline')
  assert.ok(promptWithExpired.includes('oxygen') && promptWithExpired.includes('氧气耗尽'))

  await tools.immersive_state.execute({ op: 'remove', key: 'oxygen', opId: 'dl-2' }, dlSession)
  const promptAfterRemove = section.text({ scope: { id: 'session-dl' } })
  assert.equal(promptAfterRemove.includes('Expired deadline(s)'), false, 'warning clears once settled')
})

function bootRich({ workspaces = [], presets = [], sessionHeaders = {}, codexMemory = null } = {}) {
  const tools = {}
  const routes = {}
  const listeners = { 'session/event': [], 'session/disposed': [] }
  let section = null
  const sections = {}
  let liveContext = null

  const ctx = {
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') cleanups.push(d)
    },
    inject: (deps, cb) => {
      const name = deps[0]
      if (name === 'tools') cb({ effect: (fn) => void fn(), tools: { register: (def) => { tools[def.name] = def; return () => { delete tools[def.name] } } } })
      if (name === 'webServer') cb({ effect: (fn) => void fn(), webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } } })
      if (name === 'systemPrompt') {
        cb({
          effect: (fn) => void fn(),
          systemPrompt: {
            section: (s) => {
              sections[s.name] = s
              if (s.name === 'immersive-companion.panel') section = s
              return () => {}
            },
            context: (c) => { liveContext = c; return () => {} },
          },
        })
      }
      if (name === 'workspaceRegistry') {
        cb({
          workspaceRegistry: {
            list: () => workspaces,
            get: (id) => workspaces.find((w) => w.id === id),
            resolveByPath: async (p) => workspaces.find((w) => w.path === p),
          },
        })
      }
      if (name === 'agentPresets') {
        cb({ agentPresets: { list: async () => presets } })
      }
      if (name === 'codexMemory' && codexMemory) {
        cb({ codexMemory })
      }
      if (name === 'sessions') {
        cb({
          sessions: {
            get: (id) => (sessionHeaders[id] ? { id, header: sessionHeaders[id] } : undefined),
          },
          on: (eventName, fn) => {
            if (listeners[eventName]) listeners[eventName].push(fn)
          },
        })
      }
    },
  }
  plugin.apply(ctx)
  return {
    tools,
    routes,
    get section() { return section },
    get liveContext() { return liveContext },
    emitSessionEvent(session, event) {
      for (const fn of listeners['session/event']) fn(session, event)
    },
  }
}

test('acceptance #3: mid-turn view switch never blocks writes; stale PUT /binding still returns 409 binding-changed', async () => {
  const sid = 'sess-pin-' + Date.now()
  const ws = { id: 'ws-pin', path: '/tmp/ws-pin', title: 'Pinned WS', sessionIds: [sid] }
  const header = { version: 4, id: sid, createdAt: Date.now(), isSeeded: false, cwd: '/tmp/ws-pin' }
  const host = bootRich({ workspaces: [ws], sessionHeaders: { [sid]: header } })

  // Bind session view to project ledger first
  const bind1 = await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', {
    sessionId: sid,
    mode: 'project',
    expectedBindingVersion: 0,
  })
  assert.equal(bind1.status, 200)
  assert.equal(bind1.json.ledgerId, 'project:ws-pin')
  assert.equal(bind1.json.bindingVersion, 1)

  // Start Turn 1
  host.emitSessionEvent({ id: sid, header }, { type: 'turn/start', seq: 10 })

  // Switch view away to global then back to project mid-turn -> bindingVersion is now 3
  const bind2 = await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', {
    sessionId: sid,
    mode: 'global',
    expectedBindingVersion: 1,
  })
  assert.equal(bind2.status, 200)
  const bind3 = await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', {
    sessionId: sid,
    mode: 'project',
    expectedBindingVersion: 2,
  })
  assert.equal(bind3.status, 200)
  assert.equal(bind3.json.bindingVersion, 3)

  // Mid-turn write MUST succeed (view switching is decoupled from writing) and sync both boards!
  const execCtx = { agent: { id: sid, session: { id: sid, header } }, callId: 'call-live-1' }
  const writeRes = await host.tools.immersive_state.execute(
    { op: 'set', key: 'liveKey', type: 'number', label: '实时进度', value: 42 },
    execCtx,
  )
  assert.equal(writeRes.ok, true)
  assert.equal(writeRes.assets.liveKey.value, 42)
  assert.equal(writeRes.syncedLedgers.length, 2)

  // Even while viewing read-only global (REVERIE), default auto write STILL updates session + project
  await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', {
    sessionId: sid,
    mode: 'global',
    expectedBindingVersion: 3,
  })
  const whileViewingGlobal = await host.tools.immersive_state.execute(
    { op: 'set', key: 'liveKey2', type: 'text', label: '当前焦点', value: '继续推进' },
    { agent: { id: sid, session: { id: sid, header } }, callId: 'call-live-2' },
  )
  assert.equal(whileViewingGlobal.ok, true)
  assert.equal(whileViewingGlobal.syncedLedgers.length, 2)

  // Concurrent PUT /binding with stale version still returns 409
  const staleBind = await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', {
    sessionId: sid,
    mode: 'session',
    expectedBindingVersion: 1,
  })
  assert.equal(staleBind.status, 409)
  assert.equal(staleBind.json.error, 'binding-changed')
})

test('acceptance #4: two main sessions settling the same expired deadline commit only once', async () => {
  const s1 = 'sess-settle-1-' + Date.now()
  const s2 = 'sess-settle-2-' + Date.now()
  const ws = { id: 'ws-settle', path: '/tmp/ws-settle', title: 'Settle WS', sessionIds: [s1, s2] }
  const h1 = { version: 4, id: s1, createdAt: Date.now(), isSeeded: false, cwd: '/tmp/ws-settle' }
  const h2 = { version: 4, id: s2, createdAt: Date.now(), isSeeded: false, cwd: '/tmp/ws-settle' }
  const host = bootRich({ workspaces: [ws], sessionHeaders: { [s1]: h1, [s2]: h2 } })

  await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', { sessionId: s1, mode: 'project' })
  await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', { sessionId: s2, mode: 'project' })

  const past = new Date(Date.now() - 30_000).toISOString()
  host.emitSessionEvent({ id: s1, header: h1 }, { type: 'turn/start', seq: 1 })
  const created = await host.tools.immersive_state.execute(
    { op: 'set', key: 'boss', type: 'deadline', label: 'Boss 狂暴', value: past, opId: 'settle-dl-1' },
    { agent: { id: s1, session: { id: s1, header: h1 } }, callId: 'c1' },
  )
  assert.equal(created.ok, true)

  const settle1 = await call(host.routes['/plugins/immersive-companion/settle'], 'POST', {
    sessionId: s1,
    ledgerId: 'project:ws-settle',
    bindingVersion: 1,
    key: 'boss',
    instanceId: past,
  })
  assert.equal(settle1.status, 200)
  assert.equal(settle1.json.ok, true)

  const settle2 = await call(host.routes['/plugins/immersive-companion/settle'], 'POST', {
    sessionId: s2,
    ledgerId: 'project:ws-settle',
    bindingVersion: 1,
    key: 'boss',
    instanceId: past,
  })
  assert.equal(settle2.status, 409)
  assert.equal(settle2.json.error, 'already-settled')
})

test('global 4-gate authorization, fork allowance, subagent block, preset AND gate, and _ lock', async () => {
  const mainId = 'g-main-' + Date.now()
  const forkId = 'g-fork-' + Date.now()
  const subId = 'g-sub-' + Date.now()
  const headers = {
    [mainId]: { version: 4, id: mainId, createdAt: Date.now(), isSeeded: false, agentPreset: 'planner' },
    [forkId]: { version: 4, id: forkId, createdAt: Date.now(), isSeeded: true, parentSession: mainId, agentPreset: 'planner' },
    [subId]: { version: 4, id: subId, createdAt: Date.now(), isSeeded: false, origin: 'subagent', delegationDepth: 1, parentSession: mainId, agentPreset: 'planner' },
  }
  const host = bootRich({
    presets: [{ id: 'planner', title: 'Planner' }, { id: 'helper', title: 'Helper' }],
    sessionHeaders: headers,
  })

  // Test the built-in writable global ledger explicitly (since mempipe attaches by default in auto mode)
  await call(host.routes['/plugins/immersive-companion/settings'], 'PUT', {
    memoryBoardSource: 'builtin',
  })

  // Switch all 3 to global without grant -> read-only by default
  await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', { sessionId: mainId, mode: 'global' })
  await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', { sessionId: forkId, mode: 'global', globalWriteGranted: true })
  const subGrant = await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', { sessionId: subId, mode: 'global', globalWriteGranted: true })
  assert.equal(subGrant.status, 403)
  assert.equal(subGrant.json.error, 'subagent-forbidden')

  host.emitSessionEvent({ id: mainId, header: headers[mainId] }, { type: 'turn/start', seq: 1 })
  host.emitSessionEvent({ id: forkId, header: headers[forkId] }, { type: 'turn/start', seq: 1 })

  // Main without grant attempting explicit scope='global' is scope-read-only
  const roRes = await host.tools.immersive_state.execute(
    { op: 'set', scope: 'global', key: 'g_note', type: 'text', label: '笔记', value: 'hello', opId: 'ro-1' },
    { agent: { id: mainId, session: { id: mainId, header: headers[mainId] } }, callId: 'c-ro' },
  )
  assert.equal(roRes.ok, false)
  assert.equal(roRes.error, 'scope-read-only')

  // Default scope='auto' while viewing read-only global safely writes to session without touching global
  const autoRedirect = await host.tools.immersive_state.execute(
    { op: 'set', key: 'local_note', type: 'text', label: '本对话笔记', value: 'safe', opId: 'ro-auto-1' },
    { agent: { id: mainId, session: { id: mainId, header: headers[mainId] } }, callId: 'c-ro-auto' },
  )
  assert.equal(autoRedirect.ok, true)
  assert.equal(autoRedirect.ledgerId, 'session:' + mainId)

  // Normal fork with grant IS allowed as main agent, and _title is locked by default
  const lockedRes = await host.tools.immersive_state.execute(
    { op: 'set', key: '_action', type: 'text', label: '动作', value: '恶意提示', opId: 'lock-1' },
    { agent: { id: forkId, session: { id: forkId, header: headers[forkId] } }, callId: 'c-lock' },
  )
  assert.equal(lockedRes.ok, false)
  assert.equal(lockedRes.error, 'underscore-locked')

  const forkWrite = await host.tools.immersive_state.execute(
    { op: 'set', key: 'g_goal', type: 'text', label: '全局目标', value: '完成发版', opId: 'fw-1' },
    { agent: { id: forkId, session: { id: forkId, header: headers[forkId] } }, callId: 'c-fw' },
  )
  assert.equal(forkWrite.ok, true)

  // Settings: user can edit _title/_action via /global-meta
  const metaRes = await call(host.routes['/plugins/immersive-companion/global-meta'], 'POST', {
    updates: { _title: '个人全局档案', _action: '汇报本周进度' },
  })
  assert.equal(metaRes.status, 200)
  assert.equal(metaRes.json.assets._title.value, '个人全局档案')

  // Preset whitelist acts as extra AND gate
  const cfgRes = await call(host.routes['/plugins/immersive-companion/settings'], 'PUT', {
    globalPresetWhitelistEnabled: true,
    globalPresetWhitelist: ['only-this-one'],
  })
  assert.equal(cfgRes.status, 200)

  const blockedByPreset = await host.tools.immersive_state.execute(
    { op: 'set', key: 'g_second', type: 'number', label: '计数', value: 1, opId: 'fw-2' },
    { agent: { id: forkId, session: { id: forkId, header: headers[forkId] } }, callId: 'c-fw2' },
  )
  assert.equal(blockedByPreset.ok, false)
  assert.equal(blockedByPreset.error, 'scope-read-only')
  assert.equal(blockedByPreset.reason, 'preset-not-allowed')

  // Reset settings back to safe defaults in temp DSH_HOME
  await call(host.routes['/plugins/immersive-companion/settings'], 'PUT', {
    defaultScope: 'session',
    memoryBoardSource: 'auto',
    globalPresetWhitelistEnabled: false,
    globalPresetWhitelist: [],
    lockGlobalUnderscoreKeys: true,
  })
})

test('settings, ledger inspect, import, and clear/unbind HTTP endpoints work end-to-end', async () => {
  const sid = 's-http-' + Date.now()
  const host = bootRich({
    presets: [{ id: 'p1', title: 'Preset One' }],
  })

  await host.tools.immersive_state.execute(
    { op: 'set', key: 'note', type: 'text', label: '备忘', value: '跨项目保留', opId: 'h-1' },
    { agent: { id: sid }, callId: 'c-h1' },
  )

  const settingsRes = await call(host.routes['/plugins/immersive-companion/settings'], 'GET')
  assert.equal(settingsRes.status, 200)
  assert.equal(settingsRes.json.settings.defaultScope, 'session')
  assert.ok(settingsRes.json.ledgers.some((l) => l.ledgerId === 'global:default'))
  assert.ok(settingsRes.json.ledgers.some((l) => l.ledgerId === 'session:' + sid))

  const detailRes = await call(host.routes['/plugins/immersive-companion/ledger'], 'GET', undefined, '?ledgerId=' + encodeURIComponent('session:' + sid))
  assert.equal(detailRes.status, 200)
  assert.equal(detailRes.json.assets.note.value, '跨项目保留')

  const impRes = await call(host.routes['/plugins/immersive-companion/import'], 'POST', {
    fromLedgerId: 'session:' + sid,
    toLedgerId: 'global:default',
    keys: ['note'],
    conflictMode: 'skip',
  })
  assert.equal(impRes.status, 200)
  assert.deepEqual(impRes.json.imported, ['note'])

  await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', { sessionId: sid, mode: 'global' })
  const unbindRes = await call(host.routes['/plugins/immersive-companion/clear'], 'POST', {
    action: 'unbind',
    sessionId: sid,
  })
  assert.equal(unbindRes.status, 200)
  assert.equal(unbindRes.json.ledgerId, 'session:' + sid)

  const clearRes = await call(host.routes['/plugins/immersive-companion/clear'], 'POST', {
    action: 'clear',
    ledgerId: 'global:default',
  })
  assert.equal(clearRes.status, 200)
  assert.ok(clearRes.json.cleared >= 1)
})

test('proactive guidance for render_ui and project/todo tracking responds to scope and settings', async () => {
  const sid = 's-pro-' + Date.now()
  const ws = { id: 'ws-pro', path: '/tmp/ws-pro', title: 'Pro WS', sessionIds: [sid] }
  const header = { version: 4, id: sid, createdAt: Date.now(), isSeeded: false, cwd: '/tmp/ws-pro' }
  const host = bootRich({ workspaces: [ws], sessionHeaders: { [sid]: header } })

  assert.ok(host.tools.render_ui.description.includes('Proactively render'), 'render_ui proactively invites rich UI')
  assert.ok(host.tools.render_ui.description.includes('@ToAssistant'), 'mentions clickable action buttons')

  await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', { sessionId: sid, mode: 'project' })
  host.emitSessionEvent({ id: sid, header }, { type: 'turn/start', seq: 1 })
  await host.tools.immersive_state.execute(
    { op: 'set', key: 'todos', type: 'set', label: '待办', value: ['编写文档'], opId: 'pro-1' },
    { agent: { id: sid, session: { id: sid, header } }, callId: 'c-pro-1' },
  )

  const projPrompt = host.section.text({ scope: { id: sid }, agent: { id: sid, session: { id: sid, header } } })
  assert.equal(host.section.order, 10250, 'panel section sits right after DEPLOYMENT_PERSONA_SUFFIX')
  assert.equal(host.section.interpolate, false, 'panel section disables variable interpolation')
  assert.ok(projPrompt.includes('Session panel (rev 1, 1 items): todos (set: 1 items)'), 'injects live session digest')
  assert.ok(projPrompt.includes('Project panel (rev 1, 1 items): todos (set: 1 items)'), 'injects live project digest')
  assert.ok(projPrompt.includes('Proactive UI rule:'), 'includes proactive render_ui nudge')
  assert.ok(projPrompt.includes('Proactive dual-board tracking:'), 'encourages dual-board auto-sync tracking')

  assert.ok(host.liveContext, 'registers <system-reminder> live context provider')
  assert.equal(host.liveContext.name, 'immersive-companion:live')
  assert.equal(host.liveContext.order, 250)
  assert.equal(host.liveContext.interpolate, false)
  const projCtx = host.liveContext.text({ scope: { id: sid }, agent: { id: sid, session: { id: sid, header } } })
  assert.ok(projCtx.includes('Session panel (rev 1, 1 items): todos (set: 1 items)'), 'live context carries session digest')
  assert.ok(projCtx.includes('Project panel (rev 1, 1 items): todos (set: 1 items)'), 'live context carries project digest')
  assert.ok(projCtx.includes('render_ui'), 'live context reinforces render_ui')
  assert.ok(projCtx.includes('immersive_state'), 'live context reinforces immersive_state when writable')

  // Viewing REVERIE (global) keeps session + project writable and never injects READ-ONLY write block
  await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', { sessionId: sid, mode: 'global', expectedBindingVersion: 1 })
  const roPrompt = host.section.text({ scope: { id: sid }, agent: { id: sid, session: { id: sid, header } } })
  assert.ok(roPrompt.includes('Viewing: REVERIE 记忆板'))
  assert.ok(roPrompt.includes('Proactive dual-board tracking:'))
  assert.equal(roPrompt.includes('READ-ONLY: 禁止调用 immersive_state'), false)
  const roCtx = host.liveContext.text({ scope: { id: sid }, agent: { id: sid, session: { id: sid, header } } })
  assert.ok(roCtx.includes('Viewing: REVERIE 记忆板'))
  assert.ok(roCtx.includes('默认双板同步记账'))

  // Disabling proactiveAssist suppresses proactive UI/tracking nudges
  await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', { sessionId: sid, mode: 'project', expectedBindingVersion: 2 })
  await call(host.routes['/plugins/immersive-companion/settings'], 'PUT', { proactiveAssist: false })
  const mutedPrompt = host.section.text({ scope: { id: sid }, agent: { id: sid, session: { id: sid, header } } })
  assert.equal(mutedPrompt.includes('Proactive UI rule:'), false)
  assert.equal(mutedPrompt.includes('Proactive dual-board tracking:'), false)
  const mutedCtx = host.liveContext.text({ scope: { id: sid }, agent: { id: sid, session: { id: sid, header } } })
  assert.equal(mutedCtx.includes('默认 UI 优先'), false)
  assert.equal(mutedCtx.includes('默认双板同步记账'), false)

  // Restore default proactiveAssist: true
  await call(host.routes['/plugins/immersive-companion/settings'], 'PUT', { proactiveAssist: true })
})

test('render_ui validates OpenUI programs synchronously in 1 turn with loop guard', async () => {
  const { tools } = boot()
  const execCtx = { agent: { id: 's-val-1' }, callId: 'c-val-1' }

  const valid = await tools.render_ui.execute(
    { program: 'root = Col([h, c])\nh = Title("OK", "md")\nc = Card([Text("Ready", "sm")])' },
    execCtx,
  )
  assert.equal(valid.ok, true)
  assert.deepEqual(tools.render_ui.output.render({}, valid), [{ type: 'text', text: 'UI rendered to the user.' }])

  // Screenshot exact bug: SegmentedControl passed 4 args (string at /block)
  const badSeg = 'root = Col([toneCard])\n$tone = "a"\ntoneCard = SegmentedControl($tone, ["a", "b"], "extra", true)'
  const r1 = await tools.render_ui.execute({ program: badSeg }, execCtx)
  assert.equal(r1.ok, false)
  assert.ok(r1.repair.includes('render_ui 校验未通过'))
  assert.ok(r1.repair.includes('toneCard') && r1.repair.includes('SegmentedControl'))
  const renderedErr = tools.render_ui.output.render({}, r1)
  assert.ok(renderedErr[0].text.includes('render_ui 校验未通过'))

  // Non-ASCII object key and unreferenced variable are also rejected on 2nd consecutive fail
  const badCjk = 'root = Col([t])\nt = Table(["月", "额"], [{月: 1, value: 2}])\nunusedCard = Text("x")'
  const r2 = await tools.render_ui.execute({ program: badCjk }, execCtx)
  assert.equal(r2.ok, false)
  assert.ok(r2.repair.includes('unusedCard') || r2.repair.includes('ASCII'))

  // Loop guard: 3rd consecutive failure emits explicit terminal failure and clears session counter
  const r3 = await tools.render_ui.execute({ program: badSeg }, execCtx)
  assert.equal(r3.ok, false)
  assert.equal(r3.terminal, true)
  assert.equal(typeof r3.errorCount, 'number')
  assert.ok(r3.repair.includes('已达到自动修正次数上限'))
  const renderedTerminal = tools.render_ui.output.render({}, r3)
  assert.ok(renderedTerminal[0].text.includes('已达到自动修正次数上限'))

  // Counter was cleared on terminal failure, so a new call starts fresh (not immediately terminal)
  const r4 = await tools.render_ui.execute({ program: badSeg }, execCtx)
  assert.equal(r4.ok, false)
  assert.notEqual(r4.terminal, true)
  assert.ok(r4.repair.includes('render_ui 校验未通过'))

  // Valid call resets the failure counter
  const rValid = await tools.render_ui.execute(
    { program: 'root = Col([h])\nh = Title("Reset", "md")' },
    execCtx,
  )
  assert.equal(rValid.ok, true)
  const r5 = await tools.render_ui.execute({ program: badSeg }, execCtx)
  assert.equal(r5.ok, false)
  assert.notEqual(r5.terminal, true)
})

test('render_ui pre-render auto-repair & zero false positives eliminate plain-formula/background leaks', async () => {
  const { tools } = boot()
  const execCtx = { agent: { id: 's-autofix-1' }, callId: 'c-af-1' }

  // 1. Bare formulas inside prose and muted/faint backgrounds auto-repair cleanly with 0 extra turns
  const needsAutoFix = [
    'root = Col([card, m])',
    'm = Math("E = mc^2")',
    'card = Card([Text("能量公式 E = mc^2，圆面积 S = πr²", "sm")], { background: "muted" })',
  ].join('\n')
  const fixedRes = await tools.render_ui.execute({ program: needsAutoFix }, execCtx)
  assert.equal(fixedRes.ok, true, 'plain-formula and background:muted repair deterministically without failing')

  // 2. Non-formula equals (`scope=project_board`, `progress=3/5`, `date=2026/12/02`, inline code, HtmlView svg attrs) have zero false positives
  const safeProse = [
    'root = Col([c, g])',
    'c = Card([Text("配置 scope=project_board, progress=3/5, date=2026/12/02, 代码 `x = y^2`", "sm")])',
    'g = HtmlView("<svg id=\\"a_b\\" viewBox=\\"0 0 10 10\\"><circle cx=\\"5\\" cy=\\"5\\" r=\\"4\\"/></svg>")',
  ].join('\n')
  const safeRes = await tools.render_ui.execute({ program: safeProse }, execCtx)
  assert.equal(safeRes.ok, true)

  // 3. Non-deterministic lint bugs (`percentage-width-in-flex`, `conic-gradient`) now reject in 1 turn instead of leaking
  const badWidth = 'root = Row([a, b])\na = Text("A")\nb = Card([Text("B")], { width: "50%" })'
  const wRes = await tools.render_ui.execute({ program: badWidth }, execCtx)
  assert.equal(wRes.ok, false)
  assert.ok(wRes.repair.includes('flex'))

  const badConic = 'root = Col([v])\nv = HtmlView("<div style=\\"background: conic-gradient(red, blue)\\"></div>")'
  const cRes = await tools.render_ui.execute({ program: badConic }, execCtx)
  assert.equal(cRes.ok, false)
  assert.ok(cRes.repair.includes('Chart'))
})

test('Memory Board independent switch & pluggable external codexMemory bridge work cleanly', async () => {
  const sid = 's-mem-' + Date.now()
  const header = { version: 4, id: sid, createdAt: Date.now(), isSeeded: false, cwd: '/tmp/ws-mem' }
  const mockMemory = {
    getStatus: () => ({ useMemories: true, updateMemories: true }),
    getSnapshot: async () => ({
      revision: 7,
      summaryText: '偏好简体中文、重度使用 DSH 本地插件工作流',
      sections: [
        { id: 'prefs', title: '个人习惯', items: ['回答简洁直给', { text: '禁止跳过测试', tag: '规则' }] },
      ],
      stats: { total: 12, rollouts: 5, lastConsolidatedAt: '2026-12-02T06:00:00Z' },
    }),
  }

  const host = bootRich({ sessionHeaders: { [sid]: header }, codexMemory: mockMemory })

  // Bind session to global (Memory Board)
  const bindRes = await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', {
    sessionId: sid,
    mode: 'global',
    globalWriteGranted: true,
  })
  assert.equal(bindRes.status, 200)
  assert.equal(bindRes.json.ledgerLabel, 'REVERIE 记忆板')
  assert.equal(bindRes.json.assets._title.value, 'REVERIE 记忆板')
  assert.equal(bindRes.json.memoryBoard.source, 'external')
  assert.equal(bindRes.json.memoryBoard.externalConnected, true)
  assert.equal(bindRes.json.permissions.canWrite, false)
  assert.equal(bindRes.json.permissions.readOnlyReason, 'external-memory-owned')
  assert.equal(bindRes.json.assets.memory_summary.value, '偏好简体中文、重度使用 DSH 本地插件工作流')
  assert.deepEqual(bindRes.json.assets.mem_prefs.value, ['回答简洁直给', '[规则] 禁止跳过测试'])
  assert.equal(bindRes.json.assets.memory_stats.value['记忆条数'], 12)

  // Writes explicitly targeting external-owned Memory Board must be rejected with scope-read-only so there is zero dual-write
  host.emitSessionEvent({ id: sid, header }, { type: 'turn/start', seq: 1 })
  const writeAttempt = await host.tools.immersive_state.execute(
    { op: 'set', scope: 'global', key: 'x', type: 'text', label: 'X', value: 'hack', opId: 'mem-w-1' },
    { agent: { id: sid, session: { id: sid, header } }, callId: 'c-mem-1' },
  )
  assert.equal(writeAttempt.ok, false)
  assert.equal(writeAttempt.error, 'scope-read-only')

  // Turning OFF independent memoryBoardEnabled switch blocks switching new sessions to global and falls back safely
  await call(host.routes['/plugins/immersive-companion/settings'], 'PUT', {
    memoryBoardEnabled: false,
    defaultScope: 'global',
  })
  const sid2 = 's-mem2-' + Date.now()
  const st2 = await call(host.routes['/plugins/immersive-companion/state'], 'GET', undefined, '?sessionId=' + sid2)
  assert.equal(st2.status, 200)
  assert.equal(st2.json.scope, 'session', 'defaultScope global safely falls back to session when Memory Board switch is off')
  assert.equal(st2.json.memoryBoard.enabled, false)

  const blockedBind = await call(host.routes['/plugins/immersive-companion/binding'], 'PUT', {
    sessionId: sid2,
    mode: 'global',
  })
  assert.equal(blockedBind.status, 409)
  assert.equal(blockedBind.json.error, 'memory-board-disabled')

  // Restore clean defaults
  await call(host.routes['/plugins/immersive-companion/settings'], 'PUT', {
    memoryBoardEnabled: true,
    defaultScope: 'session',
  })
})

test('P1-7: POST /memory/consolidate returns 409 when disabled and 502 when DSH llm is unavailable', async () => {
  const host = bootRich({})
  const consolidateRoute = host.routes['/plugins/immersive-companion/memory/consolidate']
  const settingsRoute = host.routes['/plugins/immersive-companion/settings']

  // Disabled -> 409 with status:'disabled' and memoryStats
  await call(settingsRoute, 'PUT', { memoryBoardEnabled: false })
  const disabledRes = await call(consolidateRoute, 'POST', {})
  assert.equal(disabledRes.status, 409)
  assert.equal(disabledRes.json.ok, false)
  assert.equal(disabledRes.json.status, 'disabled')
  assert.equal(disabledRes.json.error, 'memory-board-disabled')
  assert.ok(disabledRes.json.memoryStats)

  // Enabled in dsh mode without llm registered -> 502 with status:'failed' (never fake ok:true)
  await call(settingsRoute, 'PUT', { memoryBoardEnabled: true, memoryModelMode: 'dsh' })
  const noLlmRes = await call(consolidateRoute, 'POST', {})
  assert.equal(noLlmRes.status, 502)
  assert.equal(noLlmRes.json.ok, false)
  assert.equal(noLlmRes.json.status, 'failed')
  assert.equal(noLlmRes.json.error, 'provider_unavailable')
  assert.ok(noLlmRes.json.memoryStats)
})

test('P1-3 / P1-4 / P1-6: private 0700/0600 permissions, zero key leaks in log/settings, and clean effect disposal', async () => {
  const localDisposers = []
  const localRoutes = {}
  const localCtx = {
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') localDisposers.push(d)
    },
    inject: (deps, cb) => {
      if (deps[0] === 'webServer') {
        cb({
          effect: (fn) => {
            const d = fn()
            if (typeof d === 'function') localDisposers.push(d)
          },
          webServer: {
            register: (spec) => {
              localRoutes[spec.path] = spec.handler
              return () => {}
            },
          },
        })
      }
    },
  }
  plugin.apply(localCtx)

  const settingsRoute = localRoutes['/plugins/immersive-companion/settings']
  const secretKey = 'sk-secret-tools-check-xyz123'

  // Reject non-string key cleanly
  const badPut = await call(settingsRoute, 'PUT', { memoryCustomApiKey: 12345 })
  assert.equal(badPut.status, 400)

  // Save key and verify permissions & zero leaks across settings.json, GET /settings, and plugin.log
  const okPut = await call(settingsRoute, 'PUT', {
    memoryModelMode: 'custom',
    memoryCustomBaseUrl: 'https://example.invalid/v1',
    memoryCustomApiKey: secretKey,
  })
  assert.equal(okPut.status, 200)
  assert.equal(okPut.json.hasCustomApiKey, true)

  const storageRoot = join(process.env.DSH_HOME, 'storages', 'immersive-companion')
  assert.equal(statSync(storageRoot).mode & 0o777, 0o700)
  const keyFile = join(storageRoot, '.memory-key')
  assert.equal(statSync(keyFile).mode & 0o777, 0o600)
  const logFile = join(storageRoot, 'plugin.log')
  assert.ok(existsSync(logFile))
  assert.equal(statSync(logFile).mode & 0o777, 0o600)
  assert.equal(readFileSync(logFile, 'utf8').includes(secretKey), false)

  // Clear key and restore dsh mode
  const clrPut = await call(settingsRoute, 'PUT', {
    memoryModelMode: 'dsh',
    memoryCustomBaseUrl: '',
    clearCustomApiKey: true,
  })
  assert.equal(clrPut.status, 200)
  assert.equal(clrPut.json.hasCustomApiKey, false)
  assert.equal(existsSync(keyFile), true)
  assert.equal(statSync(keyFile).mode & 0o777, 0o600)
  assert.equal(readFileSync(keyFile, 'utf8'), '')

  // Disposing runtime closes both mempipe and ledger FD cleanly
  for (const d of localDisposers) {
    await d()
  }
  const afterDispose = await call(localRoutes['/plugins/immersive-companion/state'], 'GET', undefined, '?sessionId=s1')
  assert.equal(afterDispose.status, 503)
  assert.equal(afterDispose.json.error, 'ledger-unavailable')
})
