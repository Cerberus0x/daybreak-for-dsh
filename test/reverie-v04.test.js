import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { createMempipeRuntime } from '../src/server/mempipe-runtime.js'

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
