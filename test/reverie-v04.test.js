import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { createMempipeRuntime } from '../src/server/mempipe-runtime.js'
import { scopeKeyForSessionId, scopeKeyForWorkspacePath } from '../src/server/reverie-recent.js'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite')
const plugin = await import('../lib/index.js')

const GC_TARBALL_CANDIDATES = [
  process.env.REVERIE_GC_TARBALL || '',
  resolve(process.cwd(), 'test/fixtures/gc-checkpoint-v030.tgz'),
].filter(Boolean)
const GC_TARBALL = GC_TARBALL_CANDIDATES.find((p) => existsSync(p)) || ''
const ROLLBACK_SCRIPT = resolve(process.cwd(), 'scripts/rollback-to-v022.mjs')

async function callRoute(handler, method, body = null, { query = '', headers = {}, peer = undefined } = {}) {
  let statusCode = 200
  const chunks = []
  const req = {
    method,
    url: '/route' + query,
    headers: Object.assign({ host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080' }, headers),
    async *[Symbol.asyncIterator]() {
      if (body !== null) yield Buffer.from(JSON.stringify(body), 'utf8')
    },
  }
  const res = {
    get statusCode() { return statusCode },
    set statusCode(v) { statusCode = v },
    setHeader() {},
    end(payload) { if (payload) chunks.push(Buffer.from(String(payload))) },
  }
  await handler(req, res, peer)
  const text = Buffer.concat(chunks).toString('utf8')
  return { status: statusCode, text, json: text ? JSON.parse(text) : null }
}

test('D3: memory_search ranked/literal, subagent cross-project denial, memory_read cold persistence & timeout degradation, owner-only reindex', async () => {
  const prevHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'rv-v04-host-'))
  process.env.DSH_HOME = tempHome
  const routes = {}
  const tools = {}
  const disposers = []

  const coldSession = {
    inheritedEventCount: 2,
    async read(offset, length, opts) {
      if (opts && opts.signal && opts.signal.aborted) throw new DOMException('Aborted', 'AbortError')
      if (offset === 2) {
        return {
          eventState: 'ok',
          events: [
            { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: 'COLD_EVENT_QUOTE_5512' }] } },
          ],
        }
      }
      return { eventState: 'ok', events: [] }
    },
    async close() {},
  }
  const slowSession = {
    inheritedEventCount: 0,
    async read(_offset, _len, opts) {
      await new Promise((resolveDone, rejectDone) => {
        const t = setTimeout(resolveDone, 10_000)
        if (opts && opts.signal) {
          opts.signal.addEventListener('abort', () => {
            clearTimeout(t)
            rejectDone(new DOMException('Timed out', 'TimeoutError'))
          }, { once: true })
        }
      })
      return { eventState: 'ok', events: [] }
    },
    async close() {},
  }

  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    inject(deps, cb) {
      const k = deps[0]
      if (k === 'webServer') cb({ effect: (fn) => void fn(), webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } } })
      if (k === 'tools') cb({ effect: (fn) => void fn(), tools: { register: (spec) => { tools[spec.name] = spec; return () => {} } } })
      if (k === 'sessionPersistence') {
        cb({
          sessionPersistence: {
            async open(id) {
              if (id === 'ses-cold-ok') return coldSession
              if (id === 'ses-cold-slow') return slowSession
              return null
            },
          },
        })
      }
      if (k === 'workspaceRegistry') {
        cb({
          workspaceRegistry: {
            list: () => [{ id: 'wd3', title: 'proj-d3', path: join(tempHome, 'proj-d3'), sessionIds: ['main-1', 'ses-cold-ok'] }],
            get: (id) => (id === 'wd3' ? { id: 'wd3', title: 'proj-d3', path: join(tempHome, 'proj-d3'), sessionIds: ['main-1', 'ses-cold-ok'] } : undefined),
          },
        })
      }
    },
  })

  try {
    // Subagent MUST be denied cross-project memory_search
    const subDeny = await tools.memory_search.execute(
      { query: 'port', scope: 'all_authorized' },
      { agent: { id: 'sub-1', session: { header: { origin: 'subagent', delegationDepth: 1 } } }, callId: 'c1' },
    )
    assert.equal(subDeny.ok, false)
    assert.equal(subDeny.error, 'subagent_forbidden')

    // Owner-only reindex route rejects non-owner peer
    const nonOwner = await callRoute(
      routes['/plugins/immersive-companion/memory/reindex'],
      'POST',
      {},
      { peer: { principal: { kind: 'guest' } } },
    )
    assert.equal(nonOwner.status, 403)

    const ownerReindex = await callRoute(
      routes['/plugins/immersive-companion/memory/reindex'],
      'POST',
      {},
      { peer: { principal: { kind: 'owner' } } },
    )
    assert.equal(ownerReindex.status, 200)
    assert.equal(ownerReindex.json.ok, true)

    // Cold evidence lookup via sessionPersistence respecting inheritedEventCount
    const coldOk = await tools.memory_read.execute(
      { evidence_ref: 'ses-cold-ok:2' },
      { agent: { id: 'main-1', session: { header: { cwd: join(tempHome, 'proj-d3') } } }, callId: 'c2' },
    )
    assert.equal(coldOk.ok, true)
    assert.equal(coldOk.provenance_level, 'raw_event')
    assert.equal(coldOk.content, 'COLD_EVENT_QUOTE_5512')

    // Verify timeout degrades cleanly to summary_only via runtime helper
    const rt = createMempipeRuntime({
      homeDir: join(tempHome, 'rt-timeout'),
      loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
      getLlm: () => null,
    })
    try {
      const timedOut = await rt.readColdEvidenceFromPersistence(
        { async open() { return slowSession } },
        'ses-cold-slow',
        1,
        { timeoutMs: 80 },
      )
      assert.equal(timedOut.ok, false)
      assert.equal(timedOut.provenance_level, 'summary_only')
      assert.equal(timedOut.reason, 'timeout')
    } finally {
      await rt.close()
    }
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})
test('D5: bidirectional anti-resurrection rollback (D->C read+write+return to D & D->v0.2.2)', async () => {
  const work = mkdtempSync(join(tmpdir(), 'rv-v04-rb-'))
  try {
    let gcWorker = resolve(process.cwd(), 'lib', 'mempipe-worker.py')
    let gcMempipe = resolve(process.cwd(), 'lib', 'mempipe')
    if (GC_TARBALL) {
      const gcExtract = join(work, 'gc-pkg')
      mkdirSync(gcExtract, { recursive: true })
      const tarRes = spawnSync('tar', ['-xzf', GC_TARBALL, '-C', gcExtract], { encoding: 'utf8' })
      assert.equal(tarRes.status, 0, tarRes.stderr)
      gcWorker = join(gcExtract, 'package', 'lib', 'mempipe-worker.py')
      gcMempipe = join(gcExtract, 'package', 'lib', 'mempipe')
      assert.ok(existsSync(gcWorker))
    }

    // Seed GD home with v0.4.0 additive tables + index.sqlite + deleted session S1 + surviving S2
    const dshHome = join(work, 'dsh-home')
    const memHome = join(dshHome, 'storages', 'immersive-companion', 'memory')
    const nextRoot = join(memHome, 'next')
    const scopeKey = 'ws_1234567890abcdef'
    const scopeHome = join(nextRoot, 'scopes', scopeKey)
    mkdirSync(scopeHome, { recursive: true })
    mkdirSync(join(scopeHome, 'memories_v2', 'rollout_summaries'), { recursive: true })
    mkdirSync(join(nextRoot, 'backups', 'pre-v030'), { recursive: true })
    mkdirSync(join(memHome, 'memories_v2'), { recursive: true })
    writeFileSync(
      join(scopeHome, 'memories_v2', 'rollout_summaries', '1970-01-01T00-00-10-kMi9-s1_gd_dead.md'),
      'thread_id: s1-gd-dead\n\nGD_DEAD_SECRET_9001\n',
      'utf8',
    )
    writeFileSync(
      join(scopeHome, 'memories_v2', 'rollout_summaries', '1970-01-01T00-00-20-H0iz-s2_gd_keep.md'),
      'thread_id: s2-gd-keep\n\nGD_KEEP_SURVIVOR_9002\n',
      'utf8',
    )

    const rt = createMempipeRuntime({
      homeDir: memHome,
      loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
      getLlm: () => null,
    })
    try {
      // Seed legacy v0.2.2 DB + backup DB with S1 (to be deleted) and S2 (survivor)
      const seedLegacy = (p) => {
        const d = new DatabaseSync(p)
        d.exec(`
          CREATE TABLE stage1_outputs(thread_id TEXT PRIMARY KEY, source_updated_at INTEGER, raw_memory TEXT, rollout_summary TEXT, rollout_slug TEXT, generated_at INTEGER, usage_count INTEGER, last_usage INTEGER, selected_for_phase2 INTEGER, selected_for_phase2_source_updated_at INTEGER);
          INSERT INTO stage1_outputs VALUES('s1-gd-dead', 10, '', 'GD_DEAD_SECRET_9001', 's1-gd-dead', 10, 0, NULL, 0, NULL);
          INSERT INTO stage1_outputs VALUES('s2-gd-keep', 20, '', 'GD_KEEP_SURVIVOR_9002', 's2-gd-keep', 20, 0, NULL, 0, NULL);
        `)
        d.close()
      }
      seedLegacy(join(memHome, 'memories_v2_1.sqlite'))
      seedLegacy(join(nextRoot, 'backups', 'pre-v030', 'memories_v2_1.sqlite'))
      writeFileSync(join(memHome, 'memories_v2', 'memory_summary.md'), 'v1\n\n## User Profile\n- GD_DEAD_SECRET_9001\n- GD_KEEP_SURVIVOR_9002\n', 'utf8')

      // Seed GD scope DB including evidence_spans + verified_facts
      const scDb = new DatabaseSync(join(scopeHome, 'memories_v2_1.sqlite'))
      scDb.exec(`
        CREATE TABLE stage1_outputs(thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL, raw_memory TEXT NOT NULL, rollout_summary TEXT NOT NULL, rollout_slug TEXT, generated_at INTEGER NOT NULL, usage_count INTEGER, last_usage INTEGER, selected_for_phase2 INTEGER NOT NULL DEFAULT 0, selected_for_phase2_source_updated_at INTEGER, needs_sync INTEGER NOT NULL DEFAULT 0, sync_cwd TEXT NOT NULL DEFAULT '', sync_rollout_path TEXT NOT NULL DEFAULT '', output_gen INTEGER NOT NULL DEFAULT 1, retention_state TEXT NOT NULL DEFAULT 'active', scope_key TEXT NOT NULL DEFAULT '', archived_at INTEGER, taint_reextract_pending INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE thread_state(thread_id TEXT PRIMARY KEY, memory_mode TEXT NOT NULL);
        CREATE TABLE stage1_cursors(thread_id TEXT PRIMARY KEY, input_sec INTEGER NOT NULL DEFAULT -1, input_ms INTEGER NOT NULL DEFAULT -1, input_seq INTEGER NOT NULL DEFAULT 0, last_success_sec INTEGER NOT NULL DEFAULT 0, last_success_ms INTEGER NOT NULL DEFAULT 0, last_success_seq INTEGER NOT NULL DEFAULT 0, processed_item_count INTEGER NOT NULL DEFAULT 0, processed_item_offset INTEGER NOT NULL DEFAULT 0, has_more INTEGER NOT NULL DEFAULT 0, cursor_schema_v INTEGER NOT NULL DEFAULT 2);
        CREATE TABLE stage1_output_gens(thread_id TEXT PRIMARY KEY, last_gen INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE rv_deny(kind TEXT NOT NULL, target_id TEXT NOT NULL, denied_at_ms INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT 'user_delete', PRIMARY KEY(kind, target_id));
        CREATE TABLE rv_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE evidence_spans(span_id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe_key TEXT NOT NULL UNIQUE, scope_key TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER, role TEXT NOT NULL, ts_ms INTEGER NOT NULL, text TEXT NOT NULL, content_hash TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active');
        CREATE TABLE verified_facts(fact_id INTEGER PRIMARY KEY AUTOINCREMENT, scope_key TEXT NOT NULL, subject_norm TEXT NOT NULL, subject_display TEXT NOT NULL, attribute_norm TEXT NOT NULL, value_text TEXT NOT NULL, value_norm TEXT NOT NULL, status TEXT NOT NULL, authority TEXT NOT NULL, source_session_id TEXT NOT NULL, source_seq INTEGER, source_ts_ms INTEGER NOT NULL, confirmed_by_seq INTEGER, quote TEXT NOT NULL, superseded_by INTEGER, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
        INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at, scope_key) VALUES('s1-gd-dead', 10, '', 'GD_DEAD_SECRET_9001', 's1-gd-dead', 10, '${scopeKey}');
        INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at, scope_key) VALUES('s2-gd-keep', 20, '', 'GD_KEEP_SURVIVOR_9002', 's2-gd-keep', 20, '${scopeKey}');
        INSERT INTO evidence_spans(dedupe_key, scope_key, session_id, seq, role, ts_ms, text, content_hash) VALUES('d1', '${scopeKey}', 's1-gd-dead', 1, 'user', 1000, 'GD_DEAD_SECRET_9001', 'h1');
        INSERT INTO evidence_spans(dedupe_key, scope_key, session_id, seq, role, ts_ms, text, content_hash) VALUES('d2', '${scopeKey}', 's2-gd-keep', 1, 'user', 2000, 'GD_KEEP_SURVIVOR_9002', 'h2');
      `)
      scDb.close()

      const ctrl = new DatabaseSync(join(nextRoot, 'control.sqlite'))
      ctrl.exec(`
        CREATE TABLE rv_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE rv_deny(kind TEXT NOT NULL, target_id TEXT NOT NULL, scope_key TEXT, denied_at_ms INTEGER NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(kind, target_id));
        INSERT INTO rv_meta VALUES('pre_v030_thread_ids', '["s1-gd-dead","s2-gd-keep"]');
        INSERT INTO rv_deny VALUES('session', 's1-gd-dead', '${scopeKey}', 1000, 'user_delete');
      `)
      ctrl.close()

      // Rebuild GD index, then delete S1 across GD scope + legacy root
      await rt.rebuildIndex(scopeKey)
      await rt.deleteSession({ scopeKey, threadId: 's1-gd-dead', isPreV030: true, extraSecrets: ['GD_DEAD_SECRET_9001'] })

      // Verify GD ranked search has 0 matches for deleted S1 and keeps S2
      const gdSearchDead = await rt.searchRanked({ scope_key: scopeKey, query: 'GD_DEAD_SECRET_9001' })
      assert.equal(gdSearchDead.matches.length, 0)
      const gdSearchKeep = await rt.searchRanked({ scope_key: scopeKey, query: 'GD_KEEP_SURVIVOR_9002' })
      assert.ok(gdSearchKeep.matches.length >= 1)
    } finally {
      await rt.close()
    }

    // D -> C rollback: launch worker read+write against GD scope DB, mutate via C write, then verify D preserves it!
    const gcProc = spawn('python3', ['-B', gcWorker, '--mempipe-dir', gcMempipe, '--role', 'write'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { PYTHONDONTWRITEBYTECODE: '1' }),
    })
    const replies = []
    gcProc.stdout.setEncoding('utf8')
    gcProc.stdout.on('data', (chunk) => {
      for (const ln of chunk.split('\n')) if (ln.trim()) replies.push(JSON.parse(ln))
    })
    const sendRpc = (id, method, params) => {
      gcProc.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    }
    sendRpc(1, 'init', { home: memHome, version: 'v2', read_only: false, base_url: 'http://127.0.0.1:1/v1', api_key: 'k', extract_model: 'm', consolidation_model: 'm' })
    sendRpc(2, 'status', { scope_key: scopeKey })
    sendRpc(3, 'search', { scope_key: scopeKey, queries: ['GD_DEAD_SECRET_9001'] })
    sendRpc(4, 'search', { scope_key: scopeKey, queries: ['GD_KEEP_SURVIVOR_9002'] })
    sendRpc(5, 'flush_usage', { scope_key: scopeKey, events: [{ ack_id: 'c-ack-1', thread_id: 's2-gd-keep', ts_sec: 1000 }] })
    sendRpc(6, 'close', {})
    await new Promise((r) => gcProc.once('close', r))
    assert.equal(replies.length, 6)
    assert.equal(replies[0].ok, true)
    assert.equal(replies[1].result.stage1_rows, 1)
    assert.equal(replies[2].result.matches.length, 0, 'D->C must not resurrect deleted S1')
    assert.ok(replies[3].result.matches.length >= 1, 'D->C must preserve surviving S2')
    assert.deepEqual(replies[4].result.committed_ack_ids, ['c-ack-1'])

    // Return to D: verify C write survived and deleted S1 stays absent after reindex.
    const rtReturn = createMempipeRuntime({
      homeDir: memHome,
      loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
      getLlm: () => null,
    })
    try {
      await rtReturn.rebuildIndex(scopeKey)
      assert.equal((await rtReturn.searchRanked({ scope_key: scopeKey, query: 'GD_DEAD_SECRET_9001' })).matches.length, 0)
      assert.ok((await rtReturn.searchRanked({ scope_key: scopeKey, query: 'GD_KEEP_SURVIVOR_9002' })).matches.length >= 1)
    } finally {
      await rtReturn.close()
    }

    // D -> v0.2.2 rollback via scripts/rollback-to-v022.mjs
    const rb = spawnSync(process.execPath, [ROLLBACK_SCRIPT, '--dsh-home', dshHome], { encoding: 'utf8' })
    assert.equal(rb.status, 0, rb.stderr)
    const rootBytes = readFileSync(join(memHome, 'memories_v2_1.sqlite'))
    assert.equal(rootBytes.includes(Buffer.from('GD_DEAD_SECRET_9001')), false)
    assert.equal(rootBytes.includes(Buffer.from('GD_KEEP_SURVIVOR_9002')), true)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('RV-008/021/032/040/041: delayed open timeout, empty event rejected, readEvents error boundary, capability negotiation', async () => {
  const work = mkdtempSync(join(tmpdir(), 'rv-v04-rt-'))
  const rt = createMempipeRuntime({
    homeDir: join(work, 'mem'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => null,
  })
  try {
    // RV-032: delayed open() must respect end-to-end deadline (~50ms, not 200ms+)
    const t0 = Date.now()
    const slowOpenRes = await rt.readColdEvidenceFromPersistence(
      {
        open() {
          return new Promise((r) => {
            const tm = setTimeout(() => r({ read: async () => ({ events: [] }), close: async () => {} }), 500)
            tm.unref?.()
          })
        },
      },
      'ses-slow-open',
      1,
      { timeoutMs: 50 },
    )
    const elapsed = Date.now() - t0
    assert.equal(slowOpenRes.ok, false)
    assert.equal(slowOpenRes.reason, 'timeout')
    assert.ok(elapsed < 220, `delayed open took too long: ${elapsed}ms`)

    // RV-032: empty event must NOT be labeled raw_event
    const emptyEvRes = await rt.readColdEvidenceFromPersistence(
      {
        async open() {
          return {
            inheritedEventCount: 0,
            async read() { return { events: [{ seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } }] } },
            async close() {},
          }
        },
      },
      'ses-empty',
      1,
    )
    assert.equal(emptyEvRes.ok, false)
    assert.equal(emptyEvRes.provenance_level, 'summary_only')
    assert.equal(emptyEvRes.reason, 'empty_event')

    // RV-041: rejected readEvents() stays inside error boundary (returns outcome: 'error')
    const errRes = await rt.recordDshSession({
      id: 'ses-rej',
      header: { id: 'ses-rej' },
      readEvents: async () => { throw new Error('disk_gone') },
    })
    assert.equal(errRes.outcome, 'error')
  } finally {
    await rt.close()
    rmSync(work, { recursive: true, force: true })
  }

  // RV-040: Stage-C-only mock worker advertising no fts5_v1 capability degrades searchRanked cleanly
  const mockWork = mkdtempSync(join(tmpdir(), 'rv-v04-cap-'))
  const mockWorker = join(mockWork, 'mock-worker.py')
  writeFileSync(
    mockWorker,
    [
      'import json, sys',
      'for line in sys.stdin:',
      '  req = json.loads(line)',
      '  m = req.get("method")',
      '  if m == "init":',
      '    out = {"id": req["id"], "ok": True, "result": {"protocol_version": 1, "capabilities": ["scopes_v1"]}}',
      '  elif m == "close":',
      '    print(json.dumps({"id": req["id"], "ok": True, "result": {"closed": True}}), flush=True); break',
      '  elif m == "search_ranked":',
      '    out = {"id": req["id"], "ok": False, "code": "worker_error", "error": "should_not_be_called"}',
      '  else:',
      '    out = {"id": req["id"], "ok": True, "result": {"matches": []}}',
      '  print(json.dumps(out), flush=True)',
    ].join('\n'),
    'utf8',
  )
  const capRt = createMempipeRuntime({
    homeDir: join(mockWork, 'mem'),
    spawnFn: (bin, _args, opts) => spawn(bin, [mockWorker], opts),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => null,
  })
  try {
    const degraded = await capRt.searchRanked({ query: 'anything' })
    assert.equal(degraded.degraded, true)
    assert.equal(degraded.degraded_reason, 'worker_capability_missing')
  } finally {
    await capRt.close()
    rmSync(mockWork, { recursive: true, force: true })
  }

  // RV-021: concurrent consolidations in distinct scopes get independent promises & RPC results
  const concWork = mkdtempSync(join(tmpdir(), 'rv-v04-conc-'))
  const concWorker = join(concWork, 'conc-worker.py')
  writeFileSync(
    concWorker,
    [
      'import json, sys, time',
      'for line in sys.stdin:',
      '  req = json.loads(line)',
      '  m = req.get("method")',
      '  p = req.get("params") or {}',
      '  if m == "init":',
      '    out = {"id": req["id"], "ok": True, "result": {"protocol_version": 1, "capabilities": ["scopes_v1"]}}',
      '  elif m == "consolidate":',
      '    sk = p.get("scope_key", "")',
      '    time.sleep(0.05 if sk.endswith("1") else 0.01)',
      '    out = {"id": req["id"], "ok": True, "result": {"exit_code": 0, "status": "completed", "reason": "ok", "echo_scope": sk}}',
      '  elif m == "close":',
      '    print(json.dumps({"id": req["id"], "ok": True, "result": {"closed": True}}), flush=True); break',
      '  else:',
      '    out = {"id": req["id"], "ok": True, "result": {}}',
      '  print(json.dumps(out), flush=True)',
    ].join('\n'),
    'utf8',
  )
  const concRt = createMempipeRuntime({
    homeDir: join(concWork, 'mem'),
    spawnFn: (bin, _args, opts) => spawn(bin, [concWorker], opts),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => ({ stream: async function* () {} }),
  })
  try {
    const scope1 = 'ws_0000000000000001'
    const scope2 = 'ws_0000000000000002'
    const p1 = concRt.triggerConsolidate({ scopeKey: scope1 })
    const p2 = concRt.triggerConsolidate({ scopeKey: scope2 })
    assert.notEqual(p1, p2, 'distinct scopes must not share consolidatingPromise')
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.echo_scope, scope1)
    assert.equal(r2.echo_scope, scope2)
  } finally {
    await concRt.close()
    rmSync(concWork, { recursive: true, force: true })
  }

  // RV-008: manual consolidate route groups 2 active sessions by scopeKey without writing legacy root
  const prevHome = process.env.DSH_HOME
  const routeHome = mkdtempSync(join(tmpdir(), 'rv-v04-rv008-'))
  process.env.DSH_HOME = routeHome
  const routes = {}
  const disposers = []
  const dirA = join(routeHome, 'proj-a')
  const dirB = join(routeHome, 'proj-b')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  const sesA = { id: 'ses-rv008-a', header: { id: 'ses-rv008-a', cwd: dirA }, log: [] }
  const sesB = { id: 'ses-rv008-b', header: { id: 'ses-rv008-b', cwd: dirB }, log: [] }
  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    inject(deps, cb) {
      const k = deps[0]
      if (k === 'webServer') cb({ effect: (fn) => void fn(), webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } } })
      if (k === 'sessions') cb({ on: () => {}, sessions: { list: () => [sesA, sesB], get: (id) => (id === sesA.id ? sesA : id === sesB.id ? sesB : null) } })
    },
  })
  try {
    const res = await callRoute(routes['/plugins/immersive-companion/memory/consolidate'], 'POST', {})
    assert.ok(res.json && res.json.scopeResults && typeof res.json.scopeResults === 'object')
    const keys = Object.keys(res.json.scopeResults)
    assert.equal(keys.length, 2, `expected 2 distinct scopes, got ${keys.join(',')}`)
    assert.equal(keys.includes('legacy'), false, 'scoped sessions must not consolidate into legacy root')
    assert.ok(keys.every((k) => k.startsWith('ws_')))
    assert.equal(existsSync(join(routeHome, 'storages', 'immersive-companion', 'memory', 'memories_v2_1.sqlite')), false)
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(routeHome, { recursive: true, force: true })
  }
})

function seedScopeWithIndex(nextRoot, scopeKey, { threadId, summary, slug, fact = null }) {
  const py = `
import json, sys, time
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(resolve(process.cwd(), 'src/server/mempipe'))})
import engine, mempipe, fact_governance as fg
home = Path(sys.argv[1])
skey = sys.argv[2]
tid = sys.argv[3]
summary = sys.argv[4]
slug = sys.argv[5]
fact = json.loads(sys.argv[6]) if sys.argv[6] else None
now = int(time.time())
eng = engine.MemoryEngine(home=home, base_url="http://127.0.0.1:1/v1", api_key="k", extract_model="m", consolidation_model="m", scope_key=skey)
try:
    tok = mempipe.claim_stage1(eng.conn, tid, now)[1]
    mempipe.mark_stage1_succeeded(eng.conn, tid, tok, now, "", summary, slug)
    with mempipe.tx(eng.conn):
        eng.conn.execute("UPDATE stage1_outputs SET scope_key=? WHERE thread_id=?", (skey, tid))
        if fact:
            items = [{"type": "message", "role": "user", "seq": 1, "ts_ms": now * 1000, "content": [{"type": "input_text", "text": fact["quote"]}]}]
            fg.apply_fact_claims(eng.conn, skey, tid, [fact], items, now_ms=now * 1000)
    mempipe.sync_workspace(eng.cfg, mempipe.select_phase2_inputs(eng.conn, eng.cfg), conn=eng.conn)
    mempipe.rebuild_catalog(eng.cfg, eng.conn, skey)
finally:
    eng.close()
`
  const r = spawnSync('python3', ['-B', '-c', py, join(nextRoot, 'scopes', scopeKey), scopeKey, threadId, summary, slug, fact ? JSON.stringify(fact) : ''], { encoding: 'utf8' })
  assert.equal(r.status, 0, 'seedScopeWithIndex failed: ' + r.stderr)
}

test('PR2-9: cross-project doc_ref reads true source scope and never falls back to same doc_id in caller scope', async () => {
  const prevHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'rv-pr2-9-'))
  const storage = join(tempHome, 'storages', 'immersive-companion')
  const nextRoot = join(storage, 'memory', 'next')
  const wsADir = join(tempHome, 'proj-a')
  const wsBDir = join(tempHome, 'proj-b')
  mkdirSync(storage, { recursive: true })
  mkdirSync(wsADir, { recursive: true })
  mkdirSync(wsBDir, { recursive: true })
  writeFileSync(join(storage, 'settings.json'), JSON.stringify({ memoryBoardEnabled: true, memoryScopeMode: 'project' }), 'utf8')

  const wsA = scopeKeyForWorkspacePath(wsADir)
  const wsB = scopeKeyForWorkspacePath(wsBDir)
  seedScopeWithIndex(nextRoot, wsA, { threadId: 'tid-a1', summary: 'sharedkw alpha_unique_doc A_ONLY_CONTENT', slug: 'a-doc' })
  seedScopeWithIndex(nextRoot, wsB, { threadId: 'tid-b1', summary: 'sharedkw beta_doc B_ONLY_CONTENT', slug: 'b-doc' })

  const tools = {}
  const routes = {}
  const listeners = {}
  const disposers = []
  const sessB = {
    id: 'ses-b-reader',
    header: { id: 'ses-b-reader', cwd: wsBDir },
    surface: { nodes: [] },
    log: [],
    append(type, data) {
      const seq = sessB.log.length
      const ev = { type, seq, time: Date.now(), data }
      sessB.log.push(ev)
      if (listeners['session/event']) listeners['session/event'](sessB, ev)
      return ev
    },
  }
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
      if (k === 'tools') cb({ effect: (fn) => void fn(), tools: { register: (spec) => { tools[spec.name] = spec; return () => {} } } })
      if (k === 'sessions') cb({ on: (name, fn) => { listeners[name] = fn }, sessions: { list: () => [sessB], get: (id) => (id === sessB.id ? sessB : null) } })
      if (k === 'workspaceRegistry') {
        cb({
          workspaceRegistry: {
            list: () => [
              { id: 'wa', title: 'alpha', path: wsADir, sessionIds: ['tid-a1'] },
              { id: 'wb', title: 'beta', path: wsBDir, sessionIds: ['tid-b1', sessB.id] },
            ],
            get: () => undefined,
          },
        })
      }
    },
  })

  try {
    // Register both scopes in control.sqlite via search seed.
    const ctrlDbPath = join(nextRoot, 'control.sqlite')
    for (let i = 0; i < 20 && !existsSync(ctrlDbPath); i += 1) await new Promise((r) => setTimeout(r, 30))
    const cdb = new DatabaseSync(ctrlDbPath)
    try {
      cdb.prepare("INSERT OR REPLACE INTO scopes(scope_key, kind, root_path, display_name, created_at_ms, updated_at_ms) VALUES(?, 'workspace', ?, 'alpha', ?, ?)").run(wsA, wsADir, Date.now(), Date.now())
      cdb.prepare("INSERT OR REPLACE INTO scopes(scope_key, kind, root_path, display_name, created_at_ms, updated_at_ms) VALUES(?, 'workspace', ?, 'beta', ?, ?)").run(wsB, wsBDir, Date.now(), Date.now())
    } finally {
      cdb.close()
    }

    const sRes = await tools.memory_search.execute(
      { query: 'alpha_unique_doc', scope: 'all_authorized', mode: 'ranked' },
      { agent: { id: sessB.id, session: sessB }, callId: 'call-s1' },
    )
    assert.equal(sRes.ok, true)
    const hitA = (sRes.matches || []).find((m) => m.source_id === 'tid-a1')
    assert.ok(hitA, 'cross-project search must find A doc')
    assert.equal(hitA.doc_id, 1)
    assert.ok(typeof hitA.doc_ref === 'string' && hitA.doc_ref.includes(wsA), `expected doc_ref bound to ${wsA}, got ${hitA.doc_ref}`)

    // Read via doc_ref -> MUST return A_ONLY_CONTENT and record delivery source as wsA.
    const readRef = await tools.memory_read.execute(
      { doc_ref: hitA.doc_ref },
      { agent: { id: sessB.id, session: sessB }, callId: 'call-r1' },
    )
    assert.equal(readRef.ok, true)
    assert.ok(readRef.content.includes('A_ONLY_CONTENT'), 'doc_ref read must return A_ONLY_CONTENT, got: ' + readRef.content)
    assert.equal(readRef.content.includes('B_ONLY_CONTENT'), false)
    sessB.append('tool/result', { message: { toolCallId: 'call-r1', content: [{ type: 'text', text: readRef.content }] } })
    const cdbChk = new DatabaseSync(ctrlDbPath, { readOnly: true })
    try {
      const dRow = cdbChk.prepare("SELECT scope_key, source_ref FROM turn_deliveries WHERE target_session_id = ? AND delivery_kind = 'tool' ORDER BY delivery_id DESC LIMIT 1").get(sessB.id)
      assert.equal(dRow && dRow.scope_key, wsA, 'delivery source scope_key must be wsA')
      assert.equal(dRow && dRow.source_ref, 'tid-a1')
    } finally {
      cdbChk.close()
    }

    // Bare doc_id=1 still resolves to caller scope (wsB -> B_ONLY_CONTENT).
    const readBare = await tools.memory_read.execute(
      { doc_id: 1 },
      { agent: { id: sessB.id, session: sessB }, callId: 'call-r-bare' },
    )
    assert.equal(readBare.ok, true)
    assert.ok(readBare.content.includes('B_ONLY_CONTENT'))

    // Conflicting doc_ref + doc_id, malformed doc_ref, subagent scope narrowing must fail cleanly (never return B_ONLY_CONTENT).
    const conflict = await tools.memory_read.execute(
      { doc_ref: hitA.doc_ref, doc_id: 999 },
      { agent: { id: sessB.id, session: sessB }, callId: 'call-bad-1' },
    )
    assert.equal(conflict.ok, false)

    const malformed = await tools.memory_read.execute(
      { doc_ref: '../bad#doc:1' },
      { agent: { id: sessB.id, session: sessB }, callId: 'call-bad-2' },
    )
    assert.equal(malformed.ok, false)

    const subDeny = await tools.memory_read.execute(
      { doc_ref: hitA.doc_ref },
      { agent: { id: 'sub-reader', session: { id: 'sub-reader', header: { origin: 'subagent', delegationDepth: 1, cwd: wsBDir } } }, callId: 'call-bad-3' },
    )
    assert.equal(subDeny.ok, false)

    // Delete A's record and reuse original doc_ref -> must fail unavailable, never return B_ONLY_CONTENT!
    await callRoute(routes['/plugins/immersive-companion/memory/session'], 'DELETE', { sessionId: 'tid-a1', scopeKey: wsA })
    const afterDel = await tools.memory_read.execute(
      { doc_ref: hitA.doc_ref },
      { agent: { id: sessB.id, session: sessB }, callId: 'call-bad-4' },
    )
    assert.equal(afterDel.ok, false)
    assert.equal(String(afterDel.content || '').includes('B_ONLY_CONTENT'), false)
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})
test('PR2-10: session memoryScopeMode blocks cross-session and workspace search, facts, deliveries, and pre-existing doc_ref', async () => {
  const prevHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'rv-pr2-10-'))
  const storage = join(tempHome, 'storages', 'immersive-companion')
  const nextRoot = join(storage, 'memory', 'next')
  const wsDir = join(tempHome, 'proj-w')
  mkdirSync(storage, { recursive: true })
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(join(storage, 'settings.json'), JSON.stringify({ memoryBoardEnabled: true, memoryScopeMode: 'project' }), 'utf8')

  const skS1 = scopeKeyForSessionId('ses-one')
  const skS2 = scopeKeyForSessionId('ses-two')
  const skWs = scopeKeyForWorkspacePath(wsDir)
  seedScopeWithIndex(nextRoot, skS1, {
    threadId: 'ses-one',
    summary: 'sharedtok MARK_S1',
    slug: 's1',
    fact: { subject: 'cfg', attribute: 'sharedtok', value: 'MARK_S1', quote: 'cfg sharedtok is MARK_S1.', source_seq: 1, authority: 'user_explicit', operation: 'assert', confirmed_by_seq: null },
  })
  seedScopeWithIndex(nextRoot, skS2, {
    threadId: 'ses-two',
    summary: 'sharedtok MARK_S2',
    slug: 's2',
    fact: { subject: 'cfg', attribute: 'sharedtok', value: 'MARK_S2', quote: 'cfg sharedtok is MARK_S2.', source_seq: 1, authority: 'user_explicit', operation: 'assert', confirmed_by_seq: null },
  })
  seedScopeWithIndex(nextRoot, skWs, {
    threadId: 'tid-ws',
    summary: 'sharedtok MARK_WS',
    slug: 'ws',
    fact: { subject: 'cfg', attribute: 'sharedtok', value: 'MARK_WS', quote: 'cfg sharedtok is MARK_WS.', source_seq: 1, authority: 'user_explicit', operation: 'assert', confirmed_by_seq: null },
  })

  const tools = {}
  const routes = {}
  const disposers = []
  const sess1 = { id: 'ses-one', header: { id: 'ses-one', cwd: wsDir }, surface: { nodes: [] }, log: [] }
  process.env.DSH_HOME = tempHome
  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    inject(deps, cb) {
      const k = deps[0]
      if (k === 'webServer') cb({ effect: (fn) => void fn(), webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } } })
      if (k === 'tools') cb({ effect: (fn) => void fn(), tools: { register: (spec) => { tools[spec.name] = spec; return () => {} } } })
      if (k === 'sessions') cb({ on: () => {}, sessions: { list: () => [sess1], get: (id) => (id === sess1.id ? sess1 : null) } })
    },
  })

  try {
    const ctrlDbPath = join(nextRoot, 'control.sqlite')
    for (let i = 0; i < 20 && !existsSync(ctrlDbPath); i += 1) await new Promise((r) => setTimeout(r, 30))
    const cdb = new DatabaseSync(ctrlDbPath)
    try {
      for (const [k, kind] of [[skS1, 'session'], [skS2, 'session'], [skWs, 'workspace']]) {
        cdb.prepare("INSERT OR REPLACE INTO scopes(scope_key, kind, root_path, display_name, created_at_ms, updated_at_ms) VALUES(?, ?, NULL, ?, ?, ?)").run(k, kind, k, Date.now(), Date.now())
      }
    } finally {
      cdb.close()
    }

    // Grab an external doc_ref while still in project mode.
    const projRes = await tools.memory_search.execute(
      { query: 'sharedtok', scope: 'all_authorized', mode: 'ranked' },
      { agent: { id: sess1.id, session: sess1 }, callId: 'p-1' },
    )
    const wsHit = (projRes.matches || []).find((m) => m.source_id === 'tid-ws')
    assert.ok(wsHit && wsHit.doc_ref)

    // Switch to session-only mode!
    await callRoute(routes['/plugins/immersive-companion/settings'], 'PUT', { memoryScopeMode: 'session' })
    for (const reqScope of ['current', 'all_authorized']) {
      for (const mode of ['ranked', 'literal']) {
        const res = await tools.memory_search.execute(
          mode === 'ranked' ? { query: 'sharedtok', scope: reqScope, mode } : { queries: ['sharedtok'], scope: reqScope, mode },
          { agent: { id: sess1.id, session: sess1 }, callId: `s-${reqScope}-${mode}` },
        )
        assert.equal(res.ok, true, `${reqScope}/${mode} should succeed for S1`)
        const blob = JSON.stringify(res)
        assert.equal(blob.includes('MARK_S2'), false, `${reqScope}/${mode} must not leak S2`)
        assert.equal(blob.includes('MARK_WS'), false, `${reqScope}/${mode} must not leak workspace`)
        assert.equal(blob.includes('MARK_S1'), true, `${reqScope}/${mode} must return S1`)
      }
    }

    // Missing callerSid in session mode must fail closed.
    const noSid = await tools.memory_search.execute(
      { query: 'sharedtok', scope: 'all_authorized', mode: 'ranked' },
      { agent: {}, callId: 's-nosid' },
    )
    assert.equal(noSid.ok, false)

    // Pre-existing external doc_ref from project mode must be rejected in session mode.
    const oldRef = await tools.memory_read.execute(
      { doc_ref: wsHit.doc_ref },
      { agent: { id: sess1.id, session: sess1 }, callId: 's-oldref' },
    )
    assert.equal(oldRef.ok, false)

    // Switching back to project mode re-enables authorized cross-project queries.
    await callRoute(routes['/plugins/immersive-companion/settings'], 'PUT', { memoryScopeMode: 'project' })
    const backProj = await tools.memory_search.execute(
      { query: 'sharedtok', scope: 'all_authorized', mode: 'ranked' },
      { agent: { id: sess1.id, session: sess1 }, callId: 'p-back' },
    )
    assert.equal(JSON.stringify(backProj).includes('MARK_S2'), true)
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})
test('PR2-11: cold evidence read enforces max_tokens UTF-8 safe byte budget and truncated flag', async () => {
  const prevHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'rv-pr2-11-'))
  const storage = join(tempHome, 'storages', 'immersive-companion')
  const nextRoot = join(storage, 'memory', 'next')
  const wsDir = join(tempHome, 'proj-11')
  mkdirSync(storage, { recursive: true })
  mkdirSync(wsDir, { recursive: true })
  const wsKey = scopeKeyForWorkspacePath(wsDir)
  // Seed sessions: short summary (truncated=false), long summary (truncated=true when max_tokens=2 -> 8 bytes), and long timeout summary.
  seedScopeWithIndex(nextRoot, wsKey, { threadId: 'ses-short', summary: 'hi', slug: 'short' })
  seedScopeWithIndex(nextRoot, wsKey, { threadId: 'ses-long', summary: 'LONG_SUMMARY_OVER_EIGHT_BYTES_123456', slug: 'long' })
  seedScopeWithIndex(nextRoot, wsKey, { threadId: 'ses-long-timeout', summary: 'LONG_SUMMARY_TIMEOUT_BYTES_123456789', slug: 'long-timeout' })
  seedScopeWithIndex(nextRoot, wsKey, { threadId: 'ses-exact', summary: 'exact', slug: 'exact' })

  const coldTexts = {
    'ses-short': '中文🙂', // 3 + 3 + 4 = 10 bytes -> truncates to '中文' (6 bytes), truncated=true
    'ses-long': 'OK',       // 2 bytes -> full 'OK', truncated=false (overrides long summary truncated=true)
    'ses-exact': '🙂🙂',    // 8 bytes -> full '🙂🙂', truncated=false
  }
  const tools = {}
  const disposers = []
  process.env.DSH_HOME = tempHome
  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    inject(deps, cb) {
      const k = deps[0]
      if (k === 'tools') cb({ effect: (fn) => void fn(), tools: { register: (spec) => { tools[spec.name] = spec; return () => {} } } })
      if (k === 'sessionPersistence') {
        cb({
          sessionPersistence: {
            async open(id) {
              if (id === 'ses-long-timeout') {
                throw new Error('disk_offline')
              }
              if (id === 'ses-timeout') {
                return {
                  inheritedEventCount: 0,
                  async read(_o, _l, opts) {
                    await new Promise((_res, rej) => {
                      const t = setTimeout(() => rej(new DOMException('Timeout', 'TimeoutError')), 6000)
                      opts?.signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('Timeout', 'TimeoutError')) }, { once: true })
                    })
                  },
                  async close() {},
                }
              }
              const txt = coldTexts[id]
              if (!txt) return null
              return {
                inheritedEventCount: 0,
                async read() { return { events: [{ seq: 9, type: 'user/message', data: { content: [{ type: 'text', text: txt }] } }] } },
                async close() {},
              }
            },
          },
        })
      }
    },
  })

  try {
    const exec = { agent: { id: 'main-11', session: { header: { cwd: wsDir } } }, callId: 'c11' }
    // 1. Short summary + 10-byte cold '中文🙂' with max_tokens=2 (8 bytes)
    const r1 = await tools.memory_read.execute({ evidence_ref: 'ses-short:9', max_tokens: 2 }, exec)
    assert.equal(r1.ok, true)
    assert.equal(r1.content, '中文')
    assert.equal(r1.truncated, true)
    assert.equal(r1.content.includes('\uFFFD'), false)

    // 2. Long truncated summary + 2-byte cold 'OK'
    const r2 = await tools.memory_read.execute({ evidence_ref: 'ses-long:9', max_tokens: 2 }, exec)
    assert.equal(r2.ok, true)
    assert.equal(r2.content, 'OK')
    assert.equal(r2.truncated, false)

    // 3. Exact 8-byte '🙂🙂'
    const r3 = await tools.memory_read.execute({ evidence_ref: 'ses-exact:9', max_tokens: 2 }, exec)
    assert.equal(r3.ok, true)
    assert.equal(r3.content, '🙂🙂')
    assert.equal(r3.truncated, false)

    // 4. Host path fallback when cold open fails preserves summary_only + truncated=true from summary_fallback!
    const rHostFallback = await tools.memory_read.execute({ evidence_ref: 'ses-long-timeout:9', max_tokens: 2 }, exec)
    assert.equal(rHostFallback.ok, true)
    assert.equal(rHostFallback.provenance_level, 'summary_only')
    assert.equal(rHostFallback.truncated, true)
    assert.ok(Buffer.byteLength(String(rHostFallback.content || ''), 'utf8') <= 8)

    // 5. Runtime helper timeout keeps summary_only; host path preserves summary_fallback truncated=true!
    const rt = createMempipeRuntime({
      homeDir: join(tempHome, 'rt-11'),
      loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
      getLlm: () => null,
    })
    try {
      const r4 = await rt.readColdEvidenceFromPersistence(
        { async open() { return { inheritedEventCount: 0, async read() { return new Promise((r) => setTimeout(() => r({ events: [] }), 200)) }, async close() {} } } },
        'ses-timeout',
        9,
        { timeoutMs: 40, maxTokens: 2 },
      )
      assert.equal(r4.ok, false)
      assert.equal(r4.provenance_level, 'summary_only')
      assert.equal(r4.reason, 'timeout')
    } finally {
      await rt.close()
    }
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('test_memory_read_cold_ref_cannot_escape_scope_or_conflict', async () => {
  const prevHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'rv-pr2r2-1-'))
  const storage = join(tempHome, 'storages', 'immersive-companion')
  const nextRoot = join(storage, 'memory', 'next')
  const wsADir = join(tempHome, 'proj-a')
  const wsBDir = join(tempHome, 'proj-b')
  mkdirSync(storage, { recursive: true })
  mkdirSync(wsADir, { recursive: true })
  mkdirSync(wsBDir, { recursive: true })
  writeFileSync(join(storage, 'settings.json'), JSON.stringify({ memoryBoardEnabled: true, memoryScopeMode: 'project' }), 'utf8')

  const wsA = scopeKeyForWorkspacePath(wsADir)
  const wsB = scopeKeyForWorkspacePath(wsBDir)
  seedScopeWithIndex(nextRoot, wsA, { threadId: 'ses-a-own', summary: 'ALPHA_LOCAL_DOC', slug: 'a-own' })
  seedScopeWithIndex(nextRoot, wsB, { threadId: 'ses-b-priv', summary: 'BETA_PRIV_DOC', slug: 'b-priv' })

  const tools = {}
  const routes = {}
  const listeners = {}
  const disposers = []
  const openedIds = []
  const sessA = {
    id: 'ses-a-own',
    header: { id: 'ses-a-own', cwd: wsADir },
    surface: { nodes: [] },
    log: [],
    append(type, data) {
      const seq = sessA.log.length
      const ev = { type, seq, time: Date.now(), data }
      sessA.log.push(ev)
      if (listeners['session/event']) listeners['session/event'](sessA, ev)
      return ev
    },
  }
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
      if (k === 'tools') cb({ effect: (fn) => void fn(), tools: { register: (spec) => { tools[spec.name] = spec; return () => {} } } })
      if (k === 'sessions') cb({ on: (name, fn) => { listeners[name] = fn }, sessions: { list: () => [sessA], get: (id) => (id === sessA.id ? sessA : null) } })
      if (k === 'sessionPersistence') {
        cb({
          sessionPersistence: {
            async open(id) {
              openedIds.push(id)
              if (id === 'ses-b-priv') {
                return {
                  inheritedEventCount: 0,
                  async read() { return { events: [{ seq: 5, type: 'user/message', data: { content: [{ type: 'text', text: 'BETA_COLD_SECRET_999' }] } }] } },
                  async close() {},
                }
              }
              if (id === 'ses-a-own') {
                return {
                  inheritedEventCount: 0,
                  async read() { return { events: [{ seq: 3, type: 'user/message', data: { content: [{ type: 'text', text: 'ALPHA_LEGAL_COLD_333' }] } }] } },
                  async close() {},
                }
              }
              return null
            },
          },
        })
      }
      if (k === 'workspaceRegistry') {
        cb({
          workspaceRegistry: {
            list: () => [
              { id: 'wa', title: 'alpha', path: wsADir, sessionIds: ['ses-a-own'] },
              { id: 'wb', title: 'beta', path: wsBDir, sessionIds: ['ses-b-priv'] },
            ],
            get: () => undefined,
          },
        })
      }
    },
  })

  try {
    const ctrlDbPath = join(nextRoot, 'control.sqlite')
    for (let i = 0; i < 20 && !existsSync(ctrlDbPath); i += 1) await new Promise((r) => setTimeout(r, 30))

    // 1. Project mode: reading unindexed B session:seq from A MUST be rejected and NOT open persistence or record delivery.
    const projCross = await tools.memory_read.execute(
      { evidence_ref: 'ses-b-priv:5' },
      { agent: { id: sessA.id, session: sessA }, callId: 'c-cross-proj' },
    )
    assert.equal(projCross.ok, false)
    assert.equal(String(projCross.content || '').includes('BETA_COLD_SECRET_999'), false)
    assert.equal(openedIds.includes('ses-b-priv'), false, 'must NOT call sessionPersistence.open for out-of-scope session')

    // 2. Mixed conflicting refs (A doc_ref + B evidence_ref) MUST fail conflict and NOT return B content.
    const mixed = await tools.memory_read.execute(
      { doc_ref: `${wsA}#doc:1`, evidence_ref: 'ses-b-priv:5' },
      { agent: { id: sessA.id, session: sessA }, callId: 'c-mixed' },
    )
    assert.equal(mixed.ok, false)
    assert.equal(mixed.error, 'reference_conflict')
    assert.equal(String(mixed.content || '').includes('BETA_COLD_SECRET_999'), false)

    // 3. Session mode: reading B session:seq MUST also be rejected.
    await callRoute(routes['/plugins/immersive-companion/settings'], 'PUT', { memoryScopeMode: 'session' })
    const sessCross = await tools.memory_read.execute(
      { evidence_ref: 'ses-b-priv:5' },
      { agent: { id: sessA.id, session: sessA }, callId: 'c-cross-sess' },
    )
    assert.equal(sessCross.ok, false)
    assert.equal(openedIds.includes('ses-b-priv'), false)

    // Verify zero deliveries recorded for B.
    const cdb = new DatabaseSync(ctrlDbPath, { readOnly: true })
    try {
      const cnt = cdb.prepare("SELECT COUNT(*) AS c FROM turn_deliveries WHERE source_ref='ses-b-priv'").get().c
      assert.equal(cnt, 0)
    } finally {
      cdb.close()
    }

    // 4. Legal same-session cold read succeeds in both session and project modes.
    const legalSess = await tools.memory_read.execute(
      { evidence_ref: 'ses-a-own:3' },
      { agent: { id: sessA.id, session: sessA }, callId: 'c-legal-sess' },
    )
    assert.equal(legalSess.ok, true)
    assert.equal(legalSess.content, 'ALPHA_LEGAL_COLD_333')
    assert.equal(legalSess.provenance_level, 'raw_event')

    await callRoute(routes['/plugins/immersive-companion/settings'], 'PUT', { memoryScopeMode: 'project' })
    const legalProj = await tools.memory_read.execute(
      { evidence_ref: 'ses-a-own:3' },
      { agent: { id: sessA.id, session: sessA }, callId: 'c-legal-proj' },
    )
    assert.equal(legalProj.ok, true)
    assert.equal(legalProj.content, 'ALPHA_LEGAL_COLD_333')
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('test_all_authorized_literal_search_paginates_across_scope_vector', async () => {
  const prevHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'rv-pr2r2-9-'))
  const storage = join(tempHome, 'storages', 'immersive-companion')
  const nextRoot = join(storage, 'memory', 'next')
  const wsADir = join(tempHome, 'proj-a')
  const wsBDir = join(tempHome, 'proj-b')
  mkdirSync(storage, { recursive: true })
  mkdirSync(wsADir, { recursive: true })
  mkdirSync(wsBDir, { recursive: true })
  writeFileSync(join(storage, 'settings.json'), JSON.stringify({ memoryBoardEnabled: true, memoryScopeMode: 'project' }), 'utf8')

  const wsA = scopeKeyForWorkspacePath(wsADir)
  const wsB = scopeKeyForWorkspacePath(wsBDir)
  // Seed 3 unique lines per scope (6 total) > page limit 2.
  seedScopeWithIndex(nextRoot, wsA, {
    threadId: 'tid-la',
    summary: 'PAGETOK A_ITEM_1\nPAGETOK A_ITEM_2\nPAGETOK A_ITEM_3',
    slug: 'lit-a',
  })
  seedScopeWithIndex(nextRoot, wsB, {
    threadId: 'tid-lb',
    summary: 'PAGETOK B_ITEM_1\nPAGETOK B_ITEM_2\nPAGETOK B_ITEM_3',
    slug: 'lit-b',
  })

  const tools = {}
  const disposers = []
  const sessA = { id: 'ses-lit-reader', header: { id: 'ses-lit-reader', cwd: wsADir }, surface: { nodes: [] }, log: [] }
  process.env.DSH_HOME = tempHome
  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    inject(deps, cb) {
      const k = deps[0]
      if (k === 'tools') cb({ effect: (fn) => void fn(), tools: { register: (spec) => { tools[spec.name] = spec; return () => {} } } })
      if (k === 'sessions') cb({ on: () => {}, sessions: { list: () => [sessA], get: (id) => (id === sessA.id ? sessA : null) } })
      if (k === 'workspaceRegistry') {
        cb({
          workspaceRegistry: {
            list: () => [
              { id: 'wa', title: 'alpha', path: wsADir, sessionIds: ['tid-la', sessA.id] },
              { id: 'wb', title: 'beta', path: wsBDir, sessionIds: ['tid-lb'] },
            ],
            get: () => undefined,
          },
        })
      }
    },
  })

  try {
    const ctrlDbPath = join(nextRoot, 'control.sqlite')
    for (let i = 0; i < 20 && !existsSync(ctrlDbPath); i += 1) await new Promise((r) => setTimeout(r, 30))
    const cdb = new DatabaseSync(ctrlDbPath)
    try {
      cdb.prepare("INSERT OR REPLACE INTO scopes(scope_key, kind, root_path, display_name, created_at_ms, updated_at_ms) VALUES(?, 'workspace', ?, 'alpha', ?, ?)").run(wsA, wsADir, Date.now(), Date.now())
      cdb.prepare("INSERT OR REPLACE INTO scopes(scope_key, kind, root_path, display_name, created_at_ms, updated_at_ms) VALUES(?, 'workspace', ?, 'beta', ?, ?)").run(wsB, wsBDir, Date.now(), Date.now())
    } finally {
      cdb.close()
    }

    const seen = []
    let cursor = undefined
    let pages = 0
    while (true) {
      pages += 1
      assert.ok(pages <= 10, 'pagination must terminate cleanly')
      const res = await tools.memory_search.execute(
        { mode: 'literal', queries: ['PAGETOK'], scope: 'all_authorized', max_results: 2, cursor },
        { agent: { id: sessA.id, session: sessA }, callId: `p-${pages}` },
      )
      assert.equal(res.ok, true)
      assert.ok(res.matches.length > 0, 'must never emit empty trailing page')
      for (const m of res.matches) {
        assert.ok(m.scope_key === wsA || m.scope_key === wsB)
        assert.ok(typeof m.doc_ref === 'string' && m.doc_ref.startsWith(m.scope_key + '#doc:'), `missing scoped doc_ref: ${JSON.stringify(m)}`)
        const tok = /(A_ITEM_\d|B_ITEM_\d)/.exec(m.content || '')
        assert.ok(tok, `expected item token in ${m.content}`)
        seen.push(`${m.scope_key}:${tok[1]}`)
      }
      if (!res.next_cursor) {
        assert.equal(res.truncated, false)
        break
      }
      assert.equal(res.truncated, true)
      assert.ok(String(res.next_cursor).startsWith('mv1:'))
      cursor = res.next_cursor
    }

    assert.equal(pages, 3)
    assert.equal(seen.length, 6)
    assert.equal(new Set(seen).size, 6, 'every match must appear exactly once')
    assert.deepEqual(
      new Set(seen),
      new Set([
        `${wsA}:A_ITEM_1`,
        `${wsA}:A_ITEM_2`,
        `${wsA}:A_ITEM_3`,
        `${wsB}:B_ITEM_1`,
        `${wsB}:B_ITEM_2`,
        `${wsB}:B_ITEM_3`,
      ]),
    )
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('test_memory_read_unscoped_cold_ref_fails_closed', async () => {
  const prevHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'rv-pr2r3-1-'))
  const storage = join(tempHome, 'storages', 'immersive-companion')
  const nextRoot = join(storage, 'memory', 'next')
  const wsADir = join(tempHome, 'proj-a')
  const wsBDir = join(tempHome, 'proj-b')
  mkdirSync(storage, { recursive: true })
  mkdirSync(wsADir, { recursive: true })
  mkdirSync(wsBDir, { recursive: true })
  writeFileSync(join(storage, 'settings.json'), JSON.stringify({ memoryBoardEnabled: true, memoryScopeMode: 'project' }), 'utf8')

  const wsA = scopeKeyForWorkspacePath(wsADir)
  const wsB = scopeKeyForWorkspacePath(wsBDir)
  seedScopeWithIndex(nextRoot, wsA, { threadId: 'ses-a-own', summary: 'ALPHA_LOCAL_DOC', slug: 'a-own' })

  // Seed legacy unscoped rows, a quarantined span, and an excluded seq range inside wsA's DB.
  const dbA = new DatabaseSync(join(nextRoot, 'scopes', wsA, 'memories_v2_1.sqlite'))
  try {
    const nowSec = Math.floor(Date.now() / 1000)
    const nowMs = Date.now()
    dbA.prepare(
      "INSERT INTO stage1_outputs(thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at, scope_key) VALUES('ses-b-legacy', ?, '', 'UNSCOPED_LEGACY_SUMMARY', 'b-leg', ?, '')",
    ).run(nowSec, nowSec)
    dbA.prepare(
      "INSERT INTO evidence_spans(dedupe_key, scope_key, session_id, seq, role, ts_ms, text, content_hash, state) VALUES('dk-leg-span-1', '', 'ses-b-legacy-span', 1, 'user', ?, 'UNSCOPED_SPAN_TEXT', 'h-leg-1', 'active')",
    ).run(nowMs)
    dbA.prepare(
      "INSERT INTO evidence_spans(dedupe_key, scope_key, session_id, seq, role, ts_ms, text, content_hash, state) VALUES('dk-a-q-4', ?, 'ses-a-own', 4, 'user', ?, 'QUARANTINED_EVENT_4', 'h-a-q-4', 'quarantined')",
    ).run(wsA, nowMs)
    dbA.prepare(
      "INSERT OR REPLACE INTO rv_meta(key, value) VALUES('taint_exclude_ranges:ses-a-own', '[[5,5]]')",
    ).run()
  } finally {
    dbA.close()
  }

  const tools = {}
  const disposers = []
  const openCalls = []
  const readCalls = []
  const sessA = {
    id: 'ses-a-own',
    header: { id: 'ses-a-own', cwd: wsADir },
    surface: { nodes: [] },
    log: [],
  }
  process.env.DSH_HOME = tempHome
  plugin.apply({
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    inject(deps, cb) {
      const k = deps[0]
      if (k === 'tools') cb({ effect: (fn) => void fn(), tools: { register: (spec) => { tools[spec.name] = spec; return () => {} } } })
      if (k === 'sessions') cb({ on: () => {}, sessions: { list: () => [sessA], get: (id) => (id === sessA.id ? sessA : null) } })
      if (k === 'sessionPersistence') {
        cb({
          sessionPersistence: {
            async open(id) {
              openCalls.push(id)
              return {
                inheritedEventCount: 0,
                async read(offset, length) {
                  readCalls.push({ id, offset, length })
                  if (id === 'ses-a-own') {
                    return {
                      events: [
                        { seq: 3, type: 'user/message', data: { content: [{ type: 'text', text: 'ALPHA_OWN_COLD_3' }] } },
                        { seq: 4, type: 'user/message', data: { content: [{ type: 'text', text: 'QUARANTINED_EVENT_4' }] } },
                        { seq: 5, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: 'EXCLUDED_TAINT_5' }] } } },
                      ].filter((e) => e.seq >= offset && e.seq < offset + length),
                    }
                  }
                  return {
                    events: [{ seq: 7, type: 'user/message', data: { content: [{ type: 'text', text: 'LEGACY_B_SECRET_7' }] } }],
                  }
                },
                async close() {},
              }
            },
          },
        })
      }
      if (k === 'workspaceRegistry') {
        cb({
          workspaceRegistry: {
            list: () => [
              { id: 'wa', title: 'alpha', path: wsADir, sessionIds: ['ses-a-own'] },
              { id: 'wb', title: 'beta', path: wsBDir, sessionIds: ['ses-b-unindexed', 'ses-b-legacy'] },
            ],
            get: () => undefined,
          },
        })
      }
    },
  })

  try {
    const ctrlDbPath = join(nextRoot, 'control.sqlite')
    for (let i = 0; i < 20 && !existsSync(ctrlDbPath); i += 1) await new Promise((r) => setTimeout(r, 30))
    const cdbWrite = new DatabaseSync(ctrlDbPath)
    try {
      cdbWrite.prepare(
        "INSERT OR REPLACE INTO rv_deny(kind, target_id, scope_key, denied_at_ms, reason) VALUES('session', 'ses-denied', ?, ?, 'user_delete')",
      ).run(wsB, Date.now())
    } finally {
      cdbWrite.close()
    }

    // 1. Completely unindexed cross-project session:seq must fail closed without persistence access.
    const rUnidx = await tools.memory_read.execute(
      { evidence_ref: 'ses-b-unindexed:7' },
      { agent: { id: sessA.id, session: sessA }, callId: 'u-1' },
    )
    assert.equal(rUnidx.ok, false)
    assert.equal(rUnidx.error, 'scope_forbidden')
    assert.equal(String(rUnidx.content || '').includes('LEGACY_B_SECRET_7'), false)

    // 2. Legacy stage1_outputs row with empty scope_key in A's DB must fail closed without leaking summary or opening persistence.
    const rLegS1 = await tools.memory_read.execute(
      { evidence_ref: 'ses-b-legacy:7' },
      { agent: { id: sessA.id, session: sessA }, callId: 'u-2' },
    )
    assert.equal(rLegS1.ok, false)
    assert.equal(rLegS1.error, 'scope_forbidden')
    assert.equal(String(rLegS1.content || '').includes('UNSCOPED_LEGACY_SUMMARY'), false)
    assert.equal(String(rLegS1.content || '').includes('LEGACY_B_SECRET_7'), false)

    // 3. Legacy evidence_spans row with empty scope_key in A's DB must fail closed without opening persistence.
    const rLegSp = await tools.memory_read.execute(
      { evidence_ref: 'ses-b-legacy-span:9' },
      { agent: { id: sessA.id, session: sessA }, callId: 'u-3' },
    )
    assert.equal(rLegSp.ok, false)
    assert.equal(rLegSp.error, 'scope_forbidden')

    // 4. Denied session must fail closed without opening persistence.
    const rDenied = await tools.memory_read.execute(
      { evidence_ref: 'ses-denied:1' },
      { agent: { id: sessA.id, session: sessA }, callId: 'u-4' },
    )
    assert.equal(rDenied.ok, false)

    assert.equal(openCalls.length, 0, 'persistence open must NOT be called for rejected refs')
    assert.equal(readCalls.length, 0, 'persistence read must NOT be called for rejected refs')

    const cdb = new DatabaseSync(ctrlDbPath, { readOnly: true })
    try {
      const badCnt = cdb.prepare(
        "SELECT COUNT(*) AS c FROM turn_deliveries WHERE source_ref IN ('ses-b-unindexed', 'ses-b-legacy', 'ses-b-legacy-span', 'ses-denied')",
      ).get().c
      assert.equal(badCnt, 0, 'must NOT create deliveries for rejected cold refs')
    } finally {
      cdb.close()
    }

    // 5. Positive control: A's own legal cold ref succeeds.
    const rOwn = await tools.memory_read.execute(
      { evidence_ref: 'ses-a-own:3' },
      { agent: { id: sessA.id, session: sessA }, callId: 'u-5' },
    )
    assert.equal(rOwn.ok, true)
    assert.equal(rOwn.content, 'ALPHA_OWN_COLD_3')
    assert.equal(rOwn.provenance_level, 'raw_event')

    // 6. Quarantined seq in A's own session must stay rejected without falling back to cold read.
    const readsBeforeQ = readCalls.length
    const rQuar = await tools.memory_read.execute(
      { evidence_ref: 'ses-a-own:4' },
      { agent: { id: sessA.id, session: sessA }, callId: 'u-6' },
    )
    assert.equal(rQuar.ok, false)
    assert.equal(String(rQuar.content || '').includes('QUARANTINED_EVENT_4'), false)
    assert.equal(readCalls.length, readsBeforeQ, 'quarantined seq must NOT fall back to cold persistence read')

    // 7. Excluded taint range seq in A's own session must fail closed.
    const rExcl = await tools.memory_read.execute(
      { evidence_ref: 'ses-a-own:5' },
      { agent: { id: sessA.id, session: sessA }, callId: 'u-7' },
    )
    assert.equal(rExcl.ok, false)
    assert.equal(rExcl.error, 'evidence_excluded')
    assert.equal(String(rExcl.content || '').includes('EXCLUDED_TAINT_5'), false)
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})
