import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildCrossProjectProfile,
  DEFAULT_GLOBAL_PROFILE_MAX_BYTES,
  stripCodeAndSecretDetails,
} from '../src/server/reverie-profile.js'
import { scopeKeyForWorkspacePath } from '../src/server/reverie-recent.js'
import { projectMemorySnapshotToAssets } from '../src/server/memory-provider.js'
import { buildProgram } from '../src/view.js'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite')
const plugin = await import('../lib/index.js')

function seedScope(nextRoot, scopeKey, summaryMd, { pubEpoch = 1, mtimeSec = Math.floor(Date.now() / 1000), threadId = 't-1' } = {}) {
  const scDir = join(nextRoot, 'scopes', scopeKey)
  mkdirSync(join(scDir, 'memories_v2', 'rollout_summaries'), { recursive: true })
  const mdPath = join(scDir, 'memories_v2', 'memory_summary.md')
  writeFileSync(mdPath, summaryMd, 'utf8')
  const dt = new Date(mtimeSec * 1000)
  utimesSync(mdPath, dt, dt)

  const db = new DatabaseSync(join(scDir, 'memories_v2_1.sqlite'))
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS stage1_outputs(
        thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL,
        raw_memory TEXT NOT NULL, rollout_summary TEXT NOT NULL, rollout_slug TEXT,
        generated_at INTEGER NOT NULL, usage_count INTEGER, last_usage INTEGER,
        selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
        selected_for_phase2_source_updated_at INTEGER,
        needs_sync INTEGER NOT NULL DEFAULT 0, sync_cwd TEXT NOT NULL DEFAULT '',
        sync_rollout_path TEXT NOT NULL DEFAULT '', output_gen INTEGER NOT NULL DEFAULT 1,
        retention_state TEXT NOT NULL DEFAULT 'active', scope_key TEXT NOT NULL DEFAULT '',
        archived_at INTEGER, taint_reextract_pending INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS l2_publications(
        pub_epoch INTEGER PRIMARY KEY AUTOINCREMENT,
        pub_digest TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS l2_source_lineage(
        thread_id TEXT PRIMARY KEY,
        first_pub_epoch INTEGER NOT NULL,
        removed_pub_epoch INTEGER
      );
      CREATE TABLE IF NOT EXISTS rv_deny(
        kind TEXT NOT NULL, target_id TEXT NOT NULL,
        denied_at_ms INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT 'user_delete',
        PRIMARY KEY(kind, target_id)
      );
    `)
    db.prepare(
      'INSERT OR REPLACE INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at, scope_key) VALUES(?,?,?,?,?,?,?)',
    ).run(threadId, mtimeSec, '', 'summary text', 'slug-1', mtimeSec, scopeKey)
    db.prepare('INSERT INTO l2_publications(pub_epoch, pub_digest, created_at_ms) VALUES(?, ?, ?)').run(
      pubEpoch,
      'digest-' + pubEpoch,
      mtimeSec * 1000,
    )
    db.prepare('INSERT OR REPLACE INTO l2_source_lineage(thread_id, first_pub_epoch, removed_pub_epoch) VALUES(?, ?, NULL)').run(
      threadId,
      pubEpoch,
    )
  } finally {
    db.close()
  }
}

async function callRoute(handler, method, body = null, { query = '', headers = {}, peer = undefined } = {}) {
  let statusCode = 200
  let raw = ''
  const req = {
    method,
    url: 'http://127.0.0.1/test' + query,
    headers: Object.assign({ host: '127.0.0.1' }, headers),
    async *[Symbol.asyncIterator]() {
      if (body !== null) yield Buffer.from(JSON.stringify(body), 'utf8')
    },
  }
  const res = {
    statusCode: 200,
    setHeader() {},
    getHeader() { return undefined },
    writeHead(code) { statusCode = code; this.statusCode = code },
    end(chunk) { raw = chunk ? String(chunk) : '' },
  }
  await handler(req, res, peer)
  return { status: statusCode, json: raw ? JSON.parse(raw) : null }
}

test('stripCodeAndSecretDetails scrubs paths, filenames, ports, CLI flags, secrets, and rollout noise', () => {
  const dirty =
    'rollout_summaries/2026-12-25T01-02-03-abcd-demo.md — 目标：用 `dil-vdom.js` 和 `server.mjs` 复刻智能 UI，目录 `/Users/alice/dev/app`，本地 `http://127.0.0.1:8787/healthz`，读取 `OPENCODE_API_KEY` sk-1234567890abcdef --proxy-mode fast，并运行 `./test-all.sh`；thread_id=session-1234'
  const clean = stripCodeAndSecretDetails(dirty)
  assert.ok(clean.includes('目标：') && clean.includes('复刻智能 UI'), 'keeps high-level intent: ' + clean)
  for (const forbidden of [
    'rollout_summaries/',
    'dil-vdom.js',
    'server.mjs',
    '/Users/alice',
    '127.0.0.1',
    '8787',
    'OPENCODE_API_KEY',
    'sk-1234567890abcdef',
    '--proxy-mode',
    'test-all.sh',
    'thread_id=',
  ]) {
    assert.equal(clean.includes(forbidden), false, `must scrub ${forbidden} from: ${clean}`)
  }

  // Pure empty-memory notice drops to ''
  assert.equal(stripCodeAndSecretDetails('身份查询时记忆库没有真实姓名、学校、专业等档案。'), '')
})

test('buildCrossProjectProfile aggregates 2 workspaces, ignores tips/sub-bullets/legacy/ses, and enforces budget', () => {
  const work = mkdtempSync(join(tmpdir(), 'rv-prof-unit-'))
  try {
    const nextRoot = join(work, 'next')
    const wsADir = join(work, 'alpha')
    const wsBDir = join(work, 'beta')
    mkdirSync(wsADir, { recursive: true })
    mkdirSync(wsBDir, { recursive: true })
    const wsAKey = scopeKeyForWorkspacePath(wsADir)
    const wsBKey = scopeKeyForWorkspacePath(wsBDir)
    const nowSec = Math.floor(Date.now() / 1000)

    seedScope(
      nextRoot,
      wsAKey,
      [
        'v1',
        '',
        '## User Profile',
        '- 用户使用中文交流。',
        '- 长期开发 ChatGPT 风格智能 UI 项目并推进 Android 实装。',
        '',
        '## User preferences',
        '- 这台 Mac 内存吃紧，避免重型反编译任务。',
        '',
        '## General Tips',
        '- SECRET_TIPS_SHOULD_NEVER_LEAK=1; run `node server.mjs` at 127.0.0.1:8787',
        '',
        "## What's in Memory",
        '- rollout_summaries/2026-12-25T00-00-00-AAAA-ui.md — 完成流式组件移植与阶段收尾; thread_id=session-a1',
        '  - SUB_BULLET_CODE_DETAIL dil-mdx.js port 8787',
      ].join('\n'),
      { pubEpoch: 3, mtimeSec: nowSec - 10, threadId: 'session-a1' },
    )

    seedScope(
      nextRoot,
      wsBKey,
      [
        'v1',
        '',
        '## User Profile',
        '- 在 macOS 上使用 Google Colab 做个人推理任务。',
        '',
        '## User preferences',
        '- 倾向先确认可行性方案再动手执行。',
        '',
        '## General Tips',
        '- TIPS_B_FORBIDDEN ~/.colab-cli-oauth-config.json',
        '',
        "## What's in Memory",
        '- rollout_summaries/2026-12-24T00-00-00-BBBB-colab.md — 确认推理环境与挂载方案; thread_id=session-b1',
        '  - SUB_BULLET_B_FORBIDDEN automation.py',
      ].join('\n'),
      { pubEpoch: 2, mtimeSec: nowSec - 60, threadId: 'session-b1' },
    )

    // Ignored scopes: _legacy_unassigned and ses_*
    seedScope(nextRoot, '_legacy_unassigned', 'v1\n\n## User Profile\n- LEGACY_FORBIDDEN\n', { mtimeSec: nowSec })
    seedScope(nextRoot, 'ses_1111222233334444', 'v1\n\n## User Profile\n- SES_FORBIDDEN\n', { mtimeSec: nowSec })

    const fakeRegistry = {
      list: () => [
        { id: 'id-a', title: 'alpha', path: wsADir },
        { id: 'id-b', title: 'beta', path: wsBDir },
      ],
    }
    const fakeLedger = {
      snapshotOf: (lid) =>
        lid === 'project:id-a'
          ? { assets: { p: { type: 'progress', label: '交付进度', value: { current: 4, total: 6 } }, f: { type: 'text', label: '当前焦点', value: '完成最终视觉验收' } } }
          : { assets: {} },
    }

    // 1. Full profile (excludeCurrentScope: false) -> includes both workspaces & ledger progress
    const full = buildCrossProjectProfile({
      nextRootDir: nextRoot,
      currentScopeKey: wsAKey,
      excludeCurrentScope: false,
      workspaceRegistry: fakeRegistry,
      ledger: fakeLedger,
      maxBytes: DEFAULT_GLOBAL_PROFILE_MAX_BYTES,
      persist: true,
    })
    assert.ok(full.text.includes('中文交流'))
    assert.ok(full.text.includes('Mac 内存吃紧'))
    assert.ok(full.text.includes('先确认可行性方案'))
    assert.ok(full.text.includes('alpha'))
    assert.ok(full.text.includes('进度 4/6'))
    assert.ok(full.text.includes('beta'))
    assert.equal(full.contributingScopes.length, 2)
    assert.ok(Buffer.byteLength(full.text, 'utf8') <= DEFAULT_GLOBAL_PROFILE_MAX_BYTES)
    for (const bad of ['SECRET_TIPS_SHOULD_NEVER_LEAK', 'SUB_BULLET_CODE_DETAIL', 'TIPS_B_FORBIDDEN', 'SUB_BULLET_B_FORBIDDEN', 'LEGACY_FORBIDDEN', 'SES_FORBIDDEN', 'dil-mdx.js', 'server.mjs', '8787', 'automation.py']) {
      assert.equal(full.text.includes(bad), false, `must exclude ${bad}`)
    }
    assert.equal(existsSync(join(nextRoot, 'global_profile.md')), true)

    // 2. excludeCurrentScope: true -> skips wsA, keeps wsB only
    const otherOnly = buildCrossProjectProfile({
      nextRootDir: nextRoot,
      currentScopeKey: wsAKey,
      excludeCurrentScope: true,
      workspaceRegistry: fakeRegistry,
      ledger: fakeLedger,
    })
    assert.ok(otherOnly.text.includes('beta'))
    assert.equal(otherOnly.text.includes('alpha ('), false)
    assert.equal(otherOnly.contributingScopes.length, 1)
    assert.equal(otherOnly.contributingScopes[0].scopeKey, wsBKey)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('reverie-profile host integration: injects once, respects toggles/session mode, and B11 delete sweeps cross-workspace session', async () => {
  const prevHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'rv-prof-host-'))
  const storage = join(tempHome, 'storages', 'immersive-companion')
  const nextRoot = join(storage, 'memory', 'next')
  const wsADir = join(tempHome, 'proj-a')
  const wsBDir = join(tempHome, 'proj-b')
  mkdirSync(storage, { recursive: true })
  mkdirSync(wsADir, { recursive: true })
  mkdirSync(wsBDir, { recursive: true })
  writeFileSync(join(storage, 'settings.json'), JSON.stringify({ memoryBoardEnabled: true, memoryGlobalProfileEnabled: true, memoryScopeMode: 'project' }), 'utf8')

  const wsAKey = scopeKeyForWorkspacePath(wsADir)
  const wsBKey = scopeKeyForWorkspacePath(wsBDir)
  seedScope(
    nextRoot,
    wsAKey,
    'v1\n\n## User Profile\n- 用户偏好中文并正在推进 ALPHA_PROJECT_SENTINEL 项目。\n\n## User preferences\n- 偏好先确认方案再执行。\n',
    { pubEpoch: 1, threadId: 'ses-a-src' },
  )

  const eventsB = []
  const sessionB = {
    id: 'ses-b-target',
    header: { id: 'ses-b-target', cwd: wsBDir },
    surface: { nodes: [] },
    log: eventsB,
    isOwnSeq: () => true,
    readEvents: async (from = 0, to = eventsB.length) => eventsB.slice(from, to),
    append(type, data, opts = {}) {
      const seq = eventsB.length
      const ev = { type, seq, time: Date.now(), data }
      eventsB.push(ev)
      if (opts && opts.surfaceOp === 'append') {
        sessionB.surface.nodes.push(seq)
      } else if (opts && opts.surfaceOp && opts.surfaceOp.op === 'replace') {
        const idx = sessionB.surface.nodes.indexOf(opts.surfaceOp.startSeq)
        if (idx >= 0) sessionB.surface.nodes.splice(idx, 1, seq)
      }
      if (listeners['session/event']) listeners['session/event'](sessionB, ev)
      return ev
    },
  }

  const routes = {}
  const listeners = {}
  const disposers = []
  process.env.DSH_HOME = tempHome

  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    on(name, fn) {
      listeners[name] = fn
      return () => {}
    },
    inject(deps, cb) {
      const k = deps[0]
      if (k === 'webServer') cb({ effect: (fn) => void fn(), webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } } })
      if (k === 'sessions') cb({ on: (name, fn) => { listeners[name] = fn }, sessions: { list: () => [sessionB], get: (id) => (id === sessionB.id ? sessionB : null) } })
      if (k === 'workspaceRegistry') {
        cb({
          workspaceRegistry: {
            list: () => [
              { id: 'wa', title: 'alpha', path: wsADir, sessionIds: ['ses-a-src'] },
              { id: 'wb', title: 'beta', path: wsBDir, sessionIds: ['ses-b-target'] },
            ],
            get: () => undefined,
          },
        })
      }
    },
  })

  try {
    // 1. Pre-step on Workspace B receives reverie-profile from Workspace A
    const d1 = await listeners['agent/pre-step'](
      { agent: { id: sessionB.id, session: sessionB }, signal: new AbortController().signal },
      async () => ({
        kind: 'enter',
        messages: [{ role: 'user', content: [{ type: 'text', text: '开始做 beta 项目' }], source: { kind: 'user' } }],
      }),
    )
    const profMsg = d1.messages.find((m) => m && m.source && m.source.kind === 'reverie-profile')
    assert.ok(profMsg, 'expected reverie-profile notice injected into Workspace B')
    assert.ok(profMsg.content[0].text.includes('ALPHA_PROJECT_SENTINEL'))

    // Persist injected notice into sessionB so delivery tracking & sweep work end-to-end
    sessionB.append('user/message', profMsg, { surfaceOp: 'append' })
    const profSeq = sessionB.surface.nodes[0]

    // Second pre-step does NOT re-inject the profile
    const d2 = await listeners['agent/pre-step'](
      { agent: { id: sessionB.id, session: sessionB }, signal: new AbortController().signal },
      async () => ({
        kind: 'enter',
        messages: [{ role: 'user', content: [{ type: 'text', text: '继续下一步' }], source: { kind: 'user' } }],
      }),
    )
    assert.equal(d2.messages.some((m) => m && m.source && m.source.kind === 'reverie-profile'), false)

    // 2. Toggle OFF stops injection on a fresh session
    await callRoute(routes['/plugins/immersive-companion/settings'], 'PUT', { memoryGlobalProfileEnabled: false })
    const dOff = await listeners['agent/pre-step'](
      { agent: { id: 'ses-fresh-off', session: { id: 'ses-fresh-off', header: { id: 'ses-fresh-off', cwd: wsBDir } } }, signal: new AbortController().signal },
      async () => ({
        kind: 'enter',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello beta' }], source: { kind: 'user' } }],
      }),
    )
    assert.equal(dOff.messages.some((m) => m && m.source && m.source.kind === 'reverie-profile'), false)

    // Session scope mode also disables cross-project profile injection even when toggle is ON
    await callRoute(routes['/plugins/immersive-companion/settings'], 'PUT', { memoryGlobalProfileEnabled: true, memoryScopeMode: 'session' })
    const dSessMode = await listeners['agent/pre-step'](
      { agent: { id: 'ses-fresh-mode', session: { id: 'ses-fresh-mode', header: { id: 'ses-fresh-mode', cwd: wsBDir } } }, signal: new AbortController().signal },
      async () => ({
        kind: 'enter',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello again' }], source: { kind: 'user' } }],
      }),
    )
    assert.equal(dSessMode.messages.some((m) => m && m.source && m.source.kind === 'reverie-profile'), false)

    // Restore project mode and test B11 delete sweep across workspaces
    await callRoute(routes['/plugins/immersive-companion/settings'], 'PUT', { memoryScopeMode: 'project' })
    const delRes = await callRoute(routes['/plugins/immersive-companion/memory/session'], 'DELETE', {
      sessionId: 'ses-a-src',
      scopeKey: wsAKey,
    })
    assert.equal(delRes.status, 200)
    assert.equal(sessionB.surface.nodes.includes(profSeq), false, 'deleted wsA source must sweep wsB reverie-profile node')
    const replacement = eventsB[sessionB.surface.nodes[0]]
    assert.equal(replacement.data.content[0].text, '[memory removed]')
    const cachedProfile = readFileSync(join(nextRoot, 'global_profile.md'), 'utf8')
    assert.equal(cachedProfile.includes('ALPHA_PROJECT_SENTINEL'), false, 'global_profile.md must purge deleted content')

    // Board projection with scopeName & crossProjectItems stays clean in English
    const boardAssets = projectMemorySnapshotToAssets({
      enabled: true,
      useMemories: true,
      updateMemories: true,
      summaryText: 'User Profile：中文交流',
      sections: [{ id: 'sec_1', title: 'User Profile', items: ['中文交流'] }],
      scopeName: 'alpha',
      crossProjectItems: ['beta (12/24): 个人推理调研'],
      stats: { total: 2, rollouts: 1, lastConsolidatedAt: new Date().toISOString() },
    })
    assert.ok(boardAssets.mem_cross_project)
    const enBoard = buildProgram({ revision: 1, assets: boardAssets }, { locale: 'en', readOnly: true })
    assert.ok(enBoard.includes('Project · alpha'))
    assert.ok(enBoard.includes('Cross-Project Profile'))
    assert.ok(enBoard.includes('SegmentedControl($tab,'))
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('PR2-4: offline recipient B sweeps tainted profile from deleted A on session/created and first pre-step without touching local B L2 node', async () => {
  const prevHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'rv-pr2-4-'))
  const storage = join(tempHome, 'storages', 'immersive-companion')
  const nextRoot = join(storage, 'memory', 'next')
  const wsADir = join(tempHome, 'proj-a')
  const wsBDir = join(tempHome, 'proj-b')
  mkdirSync(storage, { recursive: true })
  mkdirSync(wsADir, { recursive: true })
  mkdirSync(wsBDir, { recursive: true })
  writeFileSync(join(storage, 'settings.json'), JSON.stringify({ memoryBoardEnabled: true, memoryGlobalProfileEnabled: true, memoryScopeMode: 'project' }), 'utf8')

  const wsAKey = scopeKeyForWorkspacePath(wsADir)
  const wsBKey = scopeKeyForWorkspacePath(wsBDir)
  const summaryA = 'v1\n\n## User Profile\n- 用户正在推进 ALPHA_PROJECT_SENTINEL 项目。\n'
  const summaryB = 'v1\n\n## User Profile\n- 本地项目内容 BETA_LOCAL_SENTINEL。\n'
  seedScope(nextRoot, wsAKey, summaryA, { pubEpoch: 1, threadId: 'ses-a-src' })
  seedScope(nextRoot, wsBKey, summaryB, { pubEpoch: 1, threadId: 'ses-b-local' })
  const { createHash } = await import('node:crypto')
  for (const [sk, md] of [[wsAKey, summaryA], [wsBKey, summaryB]]) {
    const db = new DatabaseSync(join(nextRoot, 'scopes', sk, 'memories_v2_1.sqlite'))
    try {
      db.prepare('UPDATE l2_publications SET pub_digest = ? WHERE pub_epoch = 1').run(
        createHash('sha256').update(md, 'utf8').digest('hex'),
      )
    } finally {
      db.close()
    }
  }

  let activeMap = new Map()
  const routes = {}
  const listeners = {}
  const disposers = []

  const makeOfflineSession = (id) => {
    const events = []
    const sess = {
      id,
      header: { id, cwd: wsBDir },
      surface: { nodes: [] },
      log: events,
      isOwnSeq: () => true,
      readEvents: async (from = 0, to = events.length) => events.slice(from, to),
      append(type, data, opts = {}) {
        const seq = events.length
        const ev = { type, seq, time: Date.now(), data }
        events.push(ev)
        if (opts && opts.surfaceOp === 'append') {
          sess.surface.nodes.push(seq)
        } else if (opts && opts.surfaceOp && opts.surfaceOp.op === 'replace') {
          const idx = sess.surface.nodes.indexOf(opts.surfaceOp.startSeq)
          if (idx >= 0) sess.surface.nodes.splice(idx, 1, seq)
        }
        if (listeners['session/event']) listeners['session/event'](sess, ev)
        return ev
      },
    }
    return sess
  }

  const sessB1 = makeOfflineSession('ses-b1-created')
  const sessB2 = makeOfflineSession('ses-b2-prestep')
  activeMap.set(sessB1.id, sessB1)
  activeMap.set(sessB2.id, sessB2)

  process.env.DSH_HOME = tempHome
  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    on(name, fn) { listeners[name] = fn; return () => {} },
    inject(deps, cb) {
      const k = deps[0]
      if (k === 'webServer') cb({ effect: (fn) => void fn(), webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } } })
      if (k === 'sessions') cb({ on: (name, fn) => { listeners[name] = fn }, sessions: { list: () => Array.from(activeMap.values()), get: (id) => activeMap.get(id) || null } })
      if (k === 'workspaceRegistry') {
        cb({
          workspaceRegistry: {
            list: () => [
              { id: 'wa', title: 'alpha', path: wsADir, sessionIds: ['ses-a-src'] },
              { id: 'wb', title: 'beta', path: wsBDir, sessionIds: [sessB1.id, sessB2.id, 'ses-b-local'] },
            ],
            get: () => undefined,
          },
        })
      }
    },
  })

  try {
    // Inject and persist BOTH wsA profile (epoch 1) AND wsB local L2 (epoch 1) on BOTH B1 and B2!
    const profSeqs = {}
    const localSeqs = {}
    for (const s of [sessB1, sessB2]) {
      const dInit = await listeners['agent/pre-step'](
        { agent: { id: s.id, session: s }, signal: new AbortController().signal },
        async () => ({
          kind: 'enter',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'start beta' }], source: { kind: 'user' } }],
        }),
      )
      const l2Msg = dInit.messages.find((m) => m && m.source && m.source.kind === 'reverie-memory')
      const profMsg = dInit.messages.find((m) => m && m.source && m.source.kind === 'reverie-profile')
      assert.ok(l2Msg && l2Msg.content[0].text.includes('BETA_LOCAL_SENTINEL'))
      assert.ok(profMsg && profMsg.content[0].text.includes('ALPHA_PROJECT_SENTINEL'))
      const evL2 = s.append('user/message', l2Msg, { surfaceOp: 'append' })
      const evProf = s.append('user/message', profMsg, { surfaceOp: 'append' })
      localSeqs[s.id] = evL2.seq
      profSeqs[s.id] = evProf.seq
    }

    // Close BOTH B1 and B2 so sessions.list() and get() hide them completely!
    activeMap.clear()

    // Delete A's source while B1 and B2 are offline.
    const delRes = await callRoute(routes['/plugins/immersive-companion/memory/session'], 'DELETE', {
      sessionId: 'ses-a-src',
      scopeKey: wsAKey,
    })
    assert.equal(delRes.status, 200)
    assert.equal(sessB1.surface.nodes.includes(profSeqs[sessB1.id]), true, 'still offline before restore')
    assert.equal(sessB2.surface.nodes.includes(profSeqs[sessB2.id]), true, 'still offline before restore')

    // (a) Restore B1 via session/created
    activeMap.set(sessB1.id, sessB1)
    listeners['session/created'](sessB1)
    for (let i = 0; i < 30 && sessB1.surface.nodes.includes(profSeqs[sessB1.id]); i += 1) {
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.equal(sessB1.surface.nodes.includes(profSeqs[sessB1.id]), false, 'B1 profile node from A must be swept on session/created')
    assert.equal(sessB1.surface.nodes.includes(localSeqs[sessB1.id]), true, 'B1 local wsB epoch 1 L2 node must stay intact')
    const b1LogLenAfter = sessB1.log.length
    listeners['session/created'](sessB1)
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(sessB1.log.length, b1LogLenAfter, 'second session/created must not duplicate replacement')

    // (b) Restore B2 directly via first agent/pre-step (NO session/created!)
    activeMap.set(sessB2.id, sessB2)
    const staleProfEvent = sessB2.log[profSeqs[sessB2.id]]
    const dRecover = await listeners['agent/pre-step'](
      { agent: { id: sessB2.id, session: sessB2 }, signal: new AbortController().signal },
      async () => ({
        kind: 'enter',
        messages: [
          sessB2.log[localSeqs[sessB2.id]].data,
          staleProfEvent.data,
          { role: 'user', content: [{ type: 'text', text: 'after restore' }], source: { kind: 'user' } },
        ],
      }),
    )
    assert.equal(sessB2.surface.nodes.includes(profSeqs[sessB2.id]), false, 'B2 profile node from A must be swept on first pre-step')
    assert.equal(sessB2.surface.nodes.includes(localSeqs[sessB2.id]), true, 'B2 local wsB epoch 1 L2 node must stay intact')
    const combinedFirstTurn = dRecover.messages.map((m) => (m && m.content && m.content[0] && m.content[0].text) || '').join('\n')
    assert.equal(combinedFirstTurn.includes('ALPHA_PROJECT_SENTINEL'), false, 'first-turn context after restore must NOT carry ALPHA_PROJECT_SENTINEL')
    assert.equal(combinedFirstTurn.includes('BETA_LOCAL_SENTINEL'), true, 'local wsB L2 must remain in context')
    const b2LogLenAfter = sessB2.log.length
    await listeners['agent/pre-step'](
      { agent: { id: sessB2.id, session: sessB2 }, signal: new AbortController().signal },
      async () => ({
        kind: 'enter',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'second turn' }], source: { kind: 'user' } }],
      }),
    )
    assert.equal(sessB2.log.length, b2LogLenAfter, 'second pre-step must not duplicate replacement')
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})
