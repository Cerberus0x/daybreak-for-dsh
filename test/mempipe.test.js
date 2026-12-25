/**
 * End-to-end verification of INTEGRATION.md §10 (9 checklist items) +
 * DSH registered model loopback bridge + dynamic tool gating + non-fatal
 * error handling + single-thread queue safety against real `mempipe`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import {
  createMempipeRuntime,
  createWorkerClient,
  isReadableRegularFile,
  resolveMempipeDir,
  validateCustomEndpointUrl,
} from '../src/server/mempipe-runtime.js'
import { loadSettings, validateCustomEndpointUrl as validateSettingsCustomEndpointUrl } from '../src/server/settings.js'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite')

const tempHome = mkdtempSync(join(tmpdir(), 'ic-mempipe-e2e-'))
process.env.DSH_HOME = tempHome
const plugin = await import('../lib/index.js')

async function callRoute(handler, method, body, query) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    url: '/x' + (query || ''),
  })
  const res = { statusCode: 0, setHeader() {}, end(b) { this.body = b } }
  await handler(req, res)
  return { status: res.statusCode, json: JSON.parse(res.body) }
}

function makeFakeLlm({ failMode = false } = {}) {
  const calls = []
  return {
    calls,
    listProviders: () => [{ id: 'dsh-mock', name: 'DSH Mock Provider' }],
    listModels: async () => [{ id: 'mock-fast', name: 'Mock Fast Model' }],
    async *stream(opts) {
      calls.push({ provider: opts.provider, model: opts.model, system: opts.system })
      if (failMode) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'mock endpoint down', code: 'UPSTREAM_DOWN' } } }
        return
      }
      const sys = String(opts.system || '')
      if (sys.includes('"rollout_summary"')) {
        // Phase-1 extraction JSON response
        const extracted = {
          raw_memory: '用户明确要求：本仓库代码检索统一用 rg 不用 grep。',
          rollout_summary: '- 偏好约定：本仓库用 rg 不用 grep\n- 工作区：/tmp/ws-rg',
          rollout_slug: 'rg-over-grep',
        }
        yield { type: 'text-delta', text: JSON.stringify(extracted) }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      // Phase-2 consolidation JSON action protocol (`mempipe/agent.py` ACTION_SCHEMA)
      const userText = String(opts.messages?.[0]?.content?.[0]?.text || '')
      if (!userText.includes('产物已成功写入')) {
        const writeAct = {
          thought: 'Write consolidated memory_summary.md',
          action: 'write',
          path: 'memory_summary.md',
          content: [
            'v1',
            '',
            '## User Profile',
            '- 开发者，在 DSH 工作区开发插件与工具。',
            '',
            '## User preferences',
            '- 代码检索：本仓库检索代码一律使用 `rg`，不使用 `grep`。',
            '',
            '## General Tips',
            '- 遵循 mempipe 记忆约定。',
            '',
            "## What's in Memory",
            '- rollout_summaries/rg-over-grep.md: 本仓库用 rg 不用 grep',
            '',
          ].join('\n'),
        }
        yield { type: 'text-delta', text: JSON.stringify(writeAct) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else {
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            thought: 'Consolidation complete',
            action: 'done',
            path: null,
            content: null,
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    },
  }
}

test('mempipe §10 checklist: loopback LLM, watermark, consolidation, injection, tools, path guard, crash recovery', async () => {
  const memHome = join(tempHome, 'runtime-test-home')
  let failLlm = false
  const llm = makeFakeLlm({ get failMode() { return failLlm } })
  // Allow toggling failure dynamically
  const dynamicLlm = {
    listProviders: llm.listProviders,
    listModels: llm.listModels,
    async *stream(opts) {
      if (failLlm) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'mock down', code: 'DOWN' } } }
        return
      }
      for await (const c of llm.stream(opts)) yield c
    },
  }

  let settingsState = {
    memoryBoardEnabled: true,
    memoryToolsEnabled: true,
    memoryModelMode: 'dsh',
    memoryExtractProvider: 'dsh-mock',
    memoryExtractModel: 'mock-fast',
    memoryConsolidateProvider: 'dsh-mock',
    memoryConsolidateModel: 'mock-fast',
  }

  const runtime = createMempipeRuntime({
    homeDir: memHome,
    keyFilePath: join(tempHome, '.key'),
    loadSettings: () => settingsState,
    getLlm: () => dynamicLlm,
  })

  try {
    // 1. MemoryEngine creates directory cleanly; empty memory returns "" (no empty header!)
    assert.equal(runtime.injectBlockSync(2500), '')

    const dshEvents = [
      { type: 'session', id: 'sess-rg-1', cwd: '/tmp/ws-rg', createdAt: 1796180000000 },
      {
        type: 'user/message',
        time: 1796180100000,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：本仓库用 rg 不用 grep' }] },
      },
      {
        type: 'assistant/message',
        time: 1796180105000,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '明白，本仓库统一使用 rg。' }] } },
      },
    ]

    // 2. Concurrent record() calls serialize cleanly on 1 thread (NO check_same_thread) -> Claimed + SkippedUpToDate
    const [r1, r2] = await Promise.all([
      runtime.recordDshSession({ id: 'sess-rg-1', header: { id: 'sess-rg-1', cwd: '/tmp/ws-rg' }, log: dshEvents }),
      runtime.recordDshSession({ id: 'sess-rg-1', header: { id: 'sess-rg-1', cwd: '/tmp/ws-rg' }, log: dshEvents }),
    ])
    assert.equal(r1.outcome, 'Claimed')
    assert.equal(r2.outcome, 'SkippedUpToDate')

    // 3. Consolidation writes memory_summary.md via loopback DSH-LLM bridge
    const cons = await runtime.triggerConsolidate()
    assert.equal(cons.exit_code, 0)
    const summaryFile = join(memHome, 'memories_v2', 'memory_summary.md')
    assert.ok(existsSync(summaryFile))
    assert.ok(readFileSync(summaryFile, 'utf8').includes('rg'))

    // 4. injectBlockSync returns "## Agent memory (long-term)" with real preference
    const block = runtime.injectBlockSync(2500)
    assert.ok(block.startsWith('## Agent memory (long-term)'))
    assert.ok(block.includes('rg'))

    // 5. list / read / search hit rollout sidecars & memory_summary.md
    const listed = await runtime.list({})
    assert.ok(listed.entries.some((e) => e.path === 'memory_summary.md'))
    const searched = await runtime.search({ queries: ['rg'] })
    assert.ok(searched.matches.length >= 1)
    const readBack = await runtime.read({ path: 'memory_summary.md' })
    assert.ok(readBack.content.includes('rg'))

    // 6. Path guard rejects traversal cleanly with retrieval_error
    await assert.rejects(() => runtime.read({ path: '../etc/passwd' }), (err) => err.code === 'retrieval_error')

    // 7. Failing upstream returns outcome='error' non-fatally without crashing
    failLlm = true
    const errRes = await runtime.recordDshSession({
      id: 'sess-err-1',
      header: { id: 'sess-err-1', cwd: '/tmp/ws-err' },
      log: [
        { type: 'session', id: 'sess-err-1', cwd: '/tmp/ws-err', createdAt: 1796180200000 },
        { type: 'user/message', time: 1796180201000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '测试断网' }] } },
      ],
    })
    assert.equal(errRes.outcome, 'error')
  } finally {
    await runtime.close()
  }

  // 8. Re-open same home (simulating process kill + restart): existing files & status survive cleanly
  const runtime2 = createMempipeRuntime({
    homeDir: memHome,
    keyFilePath: join(tempHome, '.key'),
    loadSettings: () => settingsState,
    getLlm: () => dynamicLlm,
  })
  try {
    assert.ok(runtime2.injectBlockSync(2500).includes('rg'))
    const hits = await runtime2.search({ queries: ['rg'] })
    assert.ok(hits.matches.length >= 1)
  } finally {
    await runtime2.close()
  }
})

test('plugin host wiring: order 10280 section + DSH llm models + tandem tool gating + zero leaked secrets', async () => {
  const tools = {}
  const routes = {}
  const sections = {}
  const disposers = []
  const ctx = {
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject: (deps, cb) => {
      const name = deps[0]
      if (name === 'tools') {
        cb({
          effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
          tools: {
            register: (def) => {
              tools[def.name] = def
              return () => { delete tools[def.name] }
            },
          },
        })
      }
      if (name === 'webServer') cb({ effect: (fn) => void fn(), webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } } })
      if (name === 'systemPrompt') {
        cb({
          effect: (fn) => void fn(),
          systemPrompt: {
            section: (s) => { sections[s.name] = s; return () => {} },
            context: () => () => {},
          },
        })
      }
      if (name === 'llm') {
        cb({
          llm: {
            listProviders: () => [{ id: 'p1', name: 'Provider One' }],
            listModels: async () => [{ id: 'm-flash', name: 'Flash Model' }],
            async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } },
          },
        })
      }
    },
  }

  plugin.apply(ctx)

  try {
    // Seed a real memory_summary.md in plugin's $DSH_HOME/storages/immersive-companion/memory/memories_v2/
    const memV2 = join(tempHome, 'storages', 'immersive-companion', 'memory', 'memories_v2')
    mkdirSync(memV2, { recursive: true })
    writeFileSync(join(memV2, 'memory_summary.md'), '## 偏好\n- 本仓库用 rg 不用 grep\n', 'utf8')

    // Injection section exists at order 10280 with interpolate: false
    const memSection = sections['immersive-companion.memory']
    assert.ok(memSection)
    assert.equal(memSection.order, 10280)
    assert.equal(memSection.interpolate, false)
    assert.ok(memSection.text().includes('REVERIE Memory Rules'))
    assert.equal(memSection.text().includes('本仓库用 rg 不用 grep'), false)

    // Path traversal through memory_read tool returns safe error object (never crashes)
    const traversal = await tools.memory_read.execute({ path: '../etc/passwd' })
    assert.equal(traversal.ok, false)
    assert.equal(traversal.error, 'retrieval_error')

    // DSH registered models appear in GET /settings, and saving custom key never leaks into settings.json
    const secretVal = 'sk-super-secret-do-not-leak-999'
    const putSecret = await callRoute(routes['/plugins/immersive-companion/settings'], 'PUT', {
      memoryModelMode: 'custom',
      memoryCustomApiKey: secretVal,
    })
    assert.equal(putSecret.status, 200)
    assert.equal(putSecret.json.hasCustomApiKey, true)
    const settingsFile = readFileSync(join(tempHome, 'storages', 'immersive-companion', 'settings.json'), 'utf8')
    assert.equal(settingsFile.includes(secretVal), false)

    const getSettings = await callRoute(routes['/plugins/immersive-companion/settings'], 'GET')
    assert.equal(getSettings.status, 200)
    assert.equal(getSettings.json.llmModels[0].value, 'p1::m-flash')
    assert.equal(JSON.stringify(getSettings.json).includes(secretVal), false)

    // Tandem switch: disabling memoryBoardEnabled hides BOTH injection and all 3 memory_* tools
    await callRoute(routes['/plugins/immersive-companion/settings'], 'PUT', { memoryBoardEnabled: false })
    assert.equal(memSection.text(), '')
    assert.equal(tools.memory_list, undefined)
    assert.equal(tools.memory_read, undefined)
    assert.equal(tools.memory_search, undefined)

    // Re-enable master switch restores injection and all 3 tools
    await callRoute(routes['/plugins/immersive-companion/settings'], 'PUT', { memoryBoardEnabled: true, memoryToolsEnabled: true, memoryModelMode: 'dsh' })
    assert.ok(memSection.text().includes('REVERIE Memory Rules'))
    assert.equal(memSection.text().includes('rg'), false)
    assert.ok(tools.memory_search)
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
  }
})

test('P0-1 & P0-2: resolveMempipeDir has no hardcoded paths, incomplete MEMPIPE_DIR fails closed, and dsh/custom/readOnly routing is strict', async () => {
  const defaultDir = resolveMempipeDir()
  assert.ok(defaultDir && defaultDir.length > 0)
  assert.equal(/\/(?:Users|home)\/[A-Za-z0-9._-]+\/|C:\\Users\\[A-Za-z0-9._-]+\\/.test(readFileSync(new URL('../src/server/mempipe-runtime.js', import.meta.url), 'utf8')), false)

  // P0-2: incomplete explicit MEMPIPE_DIR fails closed without silently falling back
  const incompleteDir = mkdtempSync(join(tmpdir(), 'ic-incomplete-mp-'))
  writeFileSync(join(incompleteDir, 'adapter.py'), '# incomplete\n')
  const prevEnvDir = process.env.MEMPIPE_DIR
  process.env.MEMPIPE_DIR = incompleteDir
  try {
    assert.equal(resolveMempipeDir(), null)
    const badRt = createMempipeRuntime({
      homeDir: join(incompleteDir, 'home'),
      keyFilePath: join(incompleteDir, '.key'),
      loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
      getLlm: () => null,
    })
    assert.equal(badRt.available, false)
    assert.equal(badRt.unavailableReason, 'mempipe-incomplete')
    assert.ok(badRt.getStatsSync().missingFiles.includes('mempipe.py'))
    await badRt.close()
  } finally {
    if (prevEnvDir === undefined) delete process.env.MEMPIPE_DIR
    else process.env.MEMPIPE_DIR = prevEnvDir
  }

  // P0-1: dsh without getLlm(), custom with empty/bad/credential URLs, and read_only retrieval isolation
  assert.equal(validateCustomEndpointUrl('').ok, false)
  assert.equal(validateCustomEndpointUrl('file:///etc/passwd').ok, false)
  assert.equal(validateCustomEndpointUrl('https://user:pass@api.example.com/v1').ok, false)
  assert.equal(validateCustomEndpointUrl('https://api.example.com/v1').ok, true)

  const home = mkdtempSync(join(tmpdir(), 'ic-p01-home-'))
  const memV2 = join(home, 'memories_v2')
  mkdirSync(memV2, { recursive: true })
  writeFileSync(join(memV2, 'memory_summary.md'), '## Tips\n- Offline readable summary\n', 'utf8')

  let modeSettings = { memoryBoardEnabled: true, memoryModelMode: 'dsh' }
  const rt = createMempipeRuntime({
    homeDir: home,
    keyFilePath: join(home, '.key'),
    loadSettings: () => modeSettings,
    getLlm: () => null,
  })
  try {
    const dshCfg = await rt.resolveEngineConfig()
    assert.deepEqual(dshCfg, { available: false, reason: 'provider_unavailable' })

    const skippedRec = await rt.recordDshSession({
      id: 's-no-llm',
      header: { id: 's-no-llm', cwd: '/tmp/ws' },
      log: [{ type: 'user/message', time: 1796180000000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }],
    })
    assert.deepEqual(skippedRec, { outcome: 'skipped', reason: 'provider_unavailable' })

    const skippedCons = await rt.consolidateNow([])
    assert.equal(skippedCons.ok, false)
    assert.equal(skippedCons.status, 'failed')
    assert.equal(skippedCons.error, 'provider_unavailable')

    const prevEnvBaseUrl = process.env.MEMPIPE_BASE_URL
    try {
      process.env.MEMPIPE_BASE_URL = 'https://env-must-not-leak.example/v1'
      modeSettings = { memoryBoardEnabled: true, memoryModelMode: 'custom', memoryCustomBaseUrl: '' }
      assert.deepEqual(await rt.resolveEngineConfig(), { available: false, reason: 'custom_endpoint_missing' })
    } finally {
      if (prevEnvBaseUrl === undefined) delete process.env.MEMPIPE_BASE_URL
      else process.env.MEMPIPE_BASE_URL = prevEnvBaseUrl
    }

    for (const badUrl of ['ftp://example.com/v1', 'https://u:p@example.com/v1']) {
      modeSettings = { memoryBoardEnabled: true, memoryModelMode: 'custom', memoryCustomBaseUrl: badUrl }
      assert.deepEqual(await rt.resolveEngineConfig(), { available: false, reason: 'invalid_custom_endpoint' })
    }

    // readWorker initializes with read_only=true and still reads local summaries without any LLM or valid custom URL
    const listed = await rt.list({})
    assert.ok(listed.entries.some((e) => e.path === 'memory_summary.md'))
    const readRes = await rt.read({ path: 'memory_summary.md' })
    assert.ok(readRes.content.includes('Offline readable summary'))
  } finally {
    await rt.close()
  }
})

test('P0-3: missing python3 is non-fatal, and worker bad-JSON / timeout / mismatch recover without deadlock or orphan processes', async () => {
  // 1. Missing python binary
  const missingHome = mkdtempSync(join(tmpdir(), 'ic-no-py-'))
  const missingRt = createMempipeRuntime({
    homeDir: missingHome,
    keyFilePath: join(missingHome, '.key'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => makeFakeLlm(),
    pythonBin: '/nonexistent/python3-not-installed',
  })
  try {
    const rec = await missingRt.recordDshSession({
      id: 's-nopy',
      header: { id: 's-nopy' },
      log: [{ type: 'user/message', time: 1796180000000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }],
    })
    assert.deepEqual(rec, { outcome: 'unavailable', reason: 'python-missing' })
    await assert.rejects(() => missingRt.list({}), (err) => err.code === 'python-missing')
    assert.equal(missingRt.getStatsSync().reason, 'python-missing')
    assert.equal(missingRt.asProvider().getStatus().reason, 'python-missing')
    const cons = await missingRt.consolidateNow([])
    assert.equal(cons.ok, false)
    assert.equal(cons.reason, 'python-missing')
  } finally {
    await missingRt.close()
  }

  // 2. Fake worker script testing: (a) bad JSON -> protocol_error + queue recovery, (b) timeout -> kill & reap, (c) close() clean exit
  const fakeDir = mkdtempSync(join(tmpdir(), 'ic-fake-worker-'))
  const countFile = join(fakeDir, 'count.txt')
  const pidFile = join(fakeDir, 'pids.txt')
  const modeFile = join(fakeDir, 'mode.txt')
  const fakeBin = join(fakeDir, 'fake-python.py')
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env python3
import json
import os
import sys
import time

count_path = ${JSON.stringify(countFile)}
pid_path = ${JSON.stringify(pidFile)}
mode_path = ${JSON.stringify(modeFile)}

n = 0
try:
    with open(count_path, "r", encoding="utf-8") as fh:
        n = int(fh.read().strip() or "0")
except OSError:
    pass
n += 1
with open(count_path, "w", encoding="utf-8") as fh:
    fh.write(str(n))
with open(pid_path, "a", encoding="utf-8") as fh:
    fh.write(str(os.getpid()) + "\\n")
mode = "bad-json-once"
if os.path.exists(mode_path):
    with open(mode_path, "r", encoding="utf-8") as fh:
        mode = fh.read().strip()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    method = req.get("method")
    req_id = req.get("id")
    if method == "init":
        pv = 99 if mode == "bad-proto" else 1
        sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"protocol_version": pv, "read_only": True}}) + "\\n")
        sys.stdout.flush()
    elif method == "close":
        sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"closed": True}}) + "\\n")
        sys.stdout.flush()
        break
    elif mode == "bad-json-once" and n == 1:
        sys.stdout.write("NOT_VALID_JSON\\n")
        sys.stdout.flush()
    elif mode == "hang-once" and n == 1:
        time.sleep(10)
    else:
        sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"entries": [{"path": "ok.md"}]}}) + "\\n")
        sys.stdout.flush()
`,
    { mode: 0o755 },
  )

  // (a) Bad JSON on 1st worker recovers cleanly on 2nd worker
  writeFileSync(modeFile, 'bad-json-once')
  const rtBad = createMempipeRuntime({
    homeDir: join(fakeDir, 'h1'),
    keyFilePath: join(fakeDir, '.key1'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => null,
    pythonBin: fakeBin,
    timeouts: { read: 2000, close: 1000 },
  })
  try {
    await assert.rejects(() => rtBad.list({}), (err) => err.code === 'protocol_error')
    const recovered = await rtBad.list({})
    assert.equal(recovered.entries[0].path, 'ok.md')
  } finally {
    await rtBad.close()
  }

  // (b) Timeout kills hung worker (no orphan PID) and recovers on next request
  rmSync(countFile, { force: true })
  rmSync(pidFile, { force: true })
  writeFileSync(modeFile, 'hang-once')
  const rtHang = createMempipeRuntime({
    homeDir: join(fakeDir, 'h2'),
    keyFilePath: join(fakeDir, '.key2'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => null,
    pythonBin: fakeBin,
    timeouts: { read: 400, close: 500 },
  })
  try {
    await assert.rejects(() => rtHang.list({}), (err) => err.code === 'worker_timeout')
    const recovered = await rtHang.list({})
    assert.equal(recovered.entries[0].path, 'ok.md')
  } finally {
    await rtHang.close()
  }
  await new Promise((r) => setTimeout(r, 250))
  const pids = readFileSync(pidFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number)
  assert.ok(pids.length >= 2)
  for (const pid of pids) {
    assert.throws(() => process.kill(pid, 0), /ESRCH/, `worker pid ${pid} must be reaped`)
  }

  // (c) Protocol version mismatch is rejected
  rmSync(countFile, { force: true })
  writeFileSync(modeFile, 'bad-proto')
  const rtProto = createMempipeRuntime({
    homeDir: join(fakeDir, 'h3'),
    keyFilePath: join(fakeDir, '.key3'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => null,
    pythonBin: fakeBin,
    timeouts: { read: 2000, close: 500 },
  })
  try {
    await assert.rejects(() => rtProto.list({}), (err) => err.code === 'protocol_version_mismatch')
  } finally {
    await rtProto.close()
    rmSync(fakeDir, { recursive: true, force: true })
  }
})

test('P0-5: pre-existing non-REVERIE .git directory under memories_v2 is preserved untouched', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ic-git-guard-'))
  const foreignGit = join(home, 'memories_v2', '.git')
  mkdirSync(foreignGit, { recursive: true })
  writeFileSync(join(foreignGit, 'HEAD'), 'ref: refs/heads/custom\n', 'utf8')
  writeFileSync(join(foreignGit, 'do-not-delete.txt'), 'precious user repo\n', 'utf8')

  const llm = makeFakeLlm()
  const rt = createMempipeRuntime({
    homeDir: home,
    keyFilePath: join(home, '.key'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => llm,
  })
  try {
    const res = await rt.recordDshSession({
      id: 's-git',
      header: { id: 's-git', cwd: '/tmp/ws' },
      log: [
        { type: 'user/message', time: 1796180000000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
      ],
    })
    assert.equal(res.outcome, 'error')
    assert.equal(res.code, 'config_error')
    assert.equal(readFileSync(join(foreignGit, 'do-not-delete.txt'), 'utf8'), 'precious user repo\n')
    assert.equal(readFileSync(join(foreignGit, 'HEAD'), 'utf8'), 'ref: refs/heads/custom\n')
  } finally {
    await rt.close()
  }
})

test('P1-3, P1-4, P1-7: .memory-key 0700/0600, live A->B rotation, unreadable key fail-closed, log redaction, and disabled consolidate guard', async () => {
  const seenAuth = []
  const logs = []
  const server = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization || '')
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const payload = JSON.stringify({
        raw_memory: 'PRIVATE_MEMORY_PROSE_DO_NOT_LOG',
        rollout_summary: '- PRIVATE_MEMORY_PROSE_DO_NOT_LOG',
        rollout_slug: 'key-rot',
      })
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: payload }) + '\n\n')
      res.write('data: ' + JSON.stringify({ type: 'response.completed', response: { output_text: payload } }) + '\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const baseDir = mkdtempSync(join(tmpdir(), 'ic-key-rot-'))
  const keyDir = join(baseDir, 'secret-dir')
  const keyPath = join(keyDir, '.memory-key')
  const home = join(baseDir, 'mem-home')
  let settingsState = {
    memoryBoardEnabled: true,
    memoryModelMode: 'custom',
    memoryCustomBaseUrl: `http://127.0.0.1:${port}/v1`,
    memoryCustomExtractModel: 'mock-m',
    memoryCustomConsolidateModel: 'mock-m',
  }

  const rt = createMempipeRuntime({
    homeDir: home,
    keyFilePath: keyPath,
    loadSettings: () => settingsState,
    getLlm: () => null,
    noteLine: (line) => logs.push(line),
  })

  const prevEnvKey = process.env.MEMPIPE_API_KEY
  try {
    const keyA = 'sk-alpha-secret-111'
    const keyB = 'sk-beta-secret-222'
    rt.saveCustomApiKey(keyA)
    assert.equal(statSync(keyDir).mode & 0o777, 0o700)
    assert.equal(statSync(keyPath).mode & 0o777, 0o600)

    const rA = await rt.recordDshSession({
      id: 'sess-rot-a',
      header: { id: 'sess-rot-a', cwd: '/tmp/ws' },
      log: [{ type: 'user/message', time: 1796181000000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'turn A' }] } }],
    })
    assert.equal(rA.outcome, 'Claimed')
    assert.equal(seenAuth[0], 'Bearer ' + keyA)

    // Rotate A -> B without recreating runtime: configGeneration triggers worker re-init
    rt.saveCustomApiKey(keyB)
    const rB = await rt.recordDshSession({
      id: 'sess-rot-b',
      header: { id: 'sess-rot-b', cwd: '/tmp/ws' },
      log: [{ type: 'user/message', time: 1796181010000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'turn B' }] } }],
    })
    assert.equal(rB.outcome, 'Claimed')
    assert.equal(seenAuth[1], 'Bearer ' + keyB)

    // Unreadable .memory-key must fail closed and never fall back to MEMPIPE_API_KEY
    process.env.MEMPIPE_API_KEY = 'sk-env-fallback-forbidden'
    chmodSync(keyPath, 0o000)
    const errCfg = await rt.resolveEngineConfig()
    assert.equal(errCfg.available, false)
    assert.ok(errCfg.reason === 'EACCES' || errCfg.reason === 'key_read_error')
    chmodSync(keyPath, 0o600)

    // Disabled switch cancels debounce captures and makes consolidateNow return disabled
    rt.scheduleSessionCapture({
      id: 'sess-debounced',
      header: { id: 'sess-debounced' },
      log: [{ type: 'user/message', time: 1796181020000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'wait' }] } }],
    })
    settingsState = Object.assign({}, settingsState, { memoryBoardEnabled: false })
    const disCons = await rt.consolidateNow([])
    assert.deepEqual(disCons, { ok: false, status: 'disabled', error: 'memory-board-disabled' })

    // Verify logs never contain API keys or memory prose
    const joinedLogs = logs.join('\n')
    assert.equal(joinedLogs.includes(keyA), false)
    assert.equal(joinedLogs.includes(keyB), false)
    assert.equal(joinedLogs.includes('PRIVATE_MEMORY_PROSE_DO_NOT_LOG'), false)
  } finally {
    try { chmodSync(keyPath, 0o600) } catch {}
    if (prevEnvKey === undefined) delete process.env.MEMPIPE_API_KEY
    else process.env.MEMPIPE_API_KEY = prevEnvKey
    await rt.close()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('P1-5: loopback bridge enforces bearer 401, body cap 413, concurrency cap 429, response cap 502, and client-abort signal propagation', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ic-loopback-'))
  let streamControl = 'normal'
  let holdResolve = null
  const abortObserved = []

  const llm = {
    listProviders: () => [{ id: 'p1', name: 'P1' }],
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    async *stream(opts) {
      if (opts.signal) {
        opts.signal.addEventListener('abort', () => abortObserved.push(streamControl), { once: true })
      }
      if (streamControl === 'hold') {
        await new Promise((resolve) => {
          holdResolve = resolve
          if (opts.signal) opts.signal.addEventListener('abort', resolve, { once: true })
        })
        return
      }
      if (streamControl === 'oversized') {
        yield { type: 'text-delta', text: 'x'.repeat(2048) }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }

  const rt = createMempipeRuntime({
    homeDir: home,
    keyFilePath: join(home, '.key'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => llm,
    bridgeLimits: { maxRequestBytes: 1024, maxConcurrent: 1, maxResponseBytes: 1024 },
  })

  try {
    const cfg = await rt.resolveEngineConfig()
    assert.equal(cfg.available, true)
    const endpoint = cfg.base_url + '/responses'

    // 401 Unauthorized
    const unauth = await fetch(endpoint, { method: 'POST', body: '{}' })
    assert.equal(unauth.status, 401)

    // 413 Payload Too Large
    const tooBig = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + cfg.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ input: [], pad: 'a'.repeat(2048) }),
    })
    assert.equal(tooBig.status, 413)

    // 429 Too Many Requests when maxConcurrent=1 is occupied, plus client abort signal propagation
    streamControl = 'hold'
    const ac = new AbortController()
    const firstPromise = fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + cfg.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hold' }] }] }),
      signal: ac.signal,
    })
    await new Promise((r) => setTimeout(r, 40))

    const second = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + cfg.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ input: [] }),
    })
    assert.equal(second.status, 429)

    ac.abort()
    await assert.rejects(() => firstPromise)
    await new Promise((r) => setTimeout(r, 40))
    assert.ok(abortObserved.includes('hold'), 'client disconnect must abort llm.stream signal')
    if (holdResolve) holdResolve()

    // 502 response_too_large when stream exceeds maxResponseBytes
    streamControl = 'oversized'
    const tooLargeResp = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + cfg.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'big' }] }] }),
    })
    assert.equal(tooLargeResp.status, 502)
    const bodyJson = await tooLargeResp.json()
    assert.equal(bodyJson.error, 'response_too_large')
    assert.ok(abortObserved.includes('oversized'))
  } finally {
    await rt.close()
  }
})

test('P1-10: same-second incremental events are not skipped and long conversations retain tail preferences', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ic-p110-'))
  const seenExtractPrompts = []
  const llm = {
    listProviders: () => [{ id: 'p1', name: 'P1' }],
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    async *stream(opts) {
      const sys = String(opts.system || '')
      const userPrompt = String(opts.messages?.[0]?.content?.[0]?.text || '')
      if (sys.includes('"rollout_summary"')) {
        seenExtractPrompts.push(userPrompt)
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            raw_memory: 'Tail preference captured',
            rollout_summary: '- Tail preference captured',
            rollout_slug: 'tail-pref',
          }),
        }
      } else {
        yield {
          type: 'text-delta',
          text: JSON.stringify({ thought: 'skip phase2 write', action: 'done', path: null, content: null }),
        }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }

  const rt = createMempipeRuntime({
    homeDir: home,
    keyFilePath: join(home, '.key'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => llm,
  })

  try {
    // 1. Same epoch second (1796190000) with increasing ms / seq
    const baseSecMs = 1796190000000
    const log1 = [
      { type: 'session', id: 'sess-same-sec', cwd: '/tmp/ws', createdAt: baseSecMs },
      { type: 'user/message', seq: 1, time: baseSecMs + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一条同秒消息' }] } },
    ]
    const r1 = await rt.recordDshSession({ id: 'sess-same-sec', header: { id: 'sess-same-sec', cwd: '/tmp/ws' }, log: log1 })
    assert.equal(r1.outcome, 'Claimed')

    const log2 = [
      ...log1,
      { type: 'user/message', seq: 2, time: baseSecMs + 850, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二条同秒新增偏好' }] } },
    ]
    const r2 = await rt.recordDshSession({ id: 'sess-same-sec', header: { id: 'sess-same-sec', cwd: '/tmp/ws' }, log: log2 })
    assert.equal(r2.outcome, 'Claimed', 'same-second increment with higher ms/seq must not be skipped')
    assert.ok(seenExtractPrompts[1].includes('第二条同秒新增偏好'))

    // 2. Oversized conversation (> 600,000 chars budget) auto-continues contiguously window-by-window without skipping middle or losing tail
    const hugeFiller = 'PADDING_CHUNK '.repeat(50_000) // ~700,000 chars > 150,000 * 4
    const tailMarker = '记住：尾部最新偏好是必须使用 bun test'
    const longSession = {
      id: 'sess-long-tail',
      header: { id: 'sess-long-tail', cwd: '/tmp/ws' },
      log: [
        { type: 'session', id: 'sess-long-tail', cwd: '/tmp/ws', createdAt: baseSecMs + 5000 },
        { type: 'user/message', seq: 1, time: baseSecMs + 5100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'HEAD_CONTEXT ' + hugeFiller }] } },
        { type: 'user/message', seq: 2, time: baseSecMs + 5200, data: { source: { kind: 'user' }, content: [{ type: 'text', text: tailMarker }] } },
      ],
    }
    const rLong1 = await rt.recordDshSession(longSession)
    assert.equal(rLong1.outcome, 'Claimed')
    assert.equal(rLong1.has_more, false)
    assert.ok(seenExtractPrompts[2].includes('HEAD_CONTEXT'))
    assert.equal(seenExtractPrompts[2].includes(tailMarker), false, 'window 1 stops at contiguous budget boundary')
    assert.ok(seenExtractPrompts[3].includes(tailMarker), 'window 2 auto-continues contiguously and reaches tail preference')

    const rLong2 = await rt.recordDshSession(longSession)
    assert.equal(rLong2.outcome, 'SkippedUpToDate', 'repeat call is up-to-date only after full contiguous tail coverage')
  } finally {
    await rt.close()
  }
})

test('close-verifier: credential URL PUT 400 + zero audit/settings leak, pre-seeded GET redaction, empty-sentinel vs env, and 000 key guard', async () => {
  const prevDshHome = process.env.DSH_HOME
  const prevEnvKey = process.env.MEMPIPE_API_KEY
  const prevEnvBaseUrl = process.env.MEMPIPE_BASE_URL
  const isolatedHome = mkdtempSync(join(tmpdir(), 'ic-settings-sec-'))
  const storageRoot = join(isolatedHome, 'storages', 'immersive-companion')
  const settingsFile = join(storageRoot, 'settings.json')
  const keyFile = join(storageRoot, '.memory-key')
  const ledgerFile = join(storageRoot, 'ledger.db')

  // Pre-seed dirty legacy settings.json with credential-bearing URL
  mkdirSync(storageRoot, { recursive: true, mode: 0o700 })
  writeFileSync(
    settingsFile,
    JSON.stringify({
      memoryBoardEnabled: true,
      memoryModelMode: 'custom',
      memoryCustomBaseUrl: 'https://legacyUser:legacyPass@dirty-seed.example/v1',
    }),
    'utf8',
  )

  process.env.DSH_HOME = isolatedHome
  const routes = {}
  const disposers = []
  try {
    plugin.apply({
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      inject: (deps, cb) => {
        if (deps[0] === 'webServer') {
          cb({
            effect: (fn) => void fn(),
            webServer: {
              register: (spec) => {
                routes[spec.path] = spec.handler
                return () => {}
              },
            },
          })
        }
      },
    })

    const settingsRoute = routes['/plugins/immersive-companion/settings']

    // 1. First GET on pre-seeded dirty settings.json returns sanitized URL (zero credential leak)
    const firstGet = await callRoute(settingsRoute, 'GET')
    assert.equal(firstGet.status, 200)
    assert.equal(firstGet.json.settings.memoryCustomBaseUrl, '')
    assert.equal(firstGet.json.settings.invalidCustomBaseUrl, true)
    assert.equal(JSON.stringify(firstGet.json).includes('legacyUser'), false)
    assert.equal(JSON.stringify(firstGet.json).includes('legacyPass'), false)
    assert.equal(JSON.stringify(firstGet.json).includes('dirty-seed.example'), false)

    // 2. Save clean custom endpoint & key; verify SQLite audit_log never records URL or key
    const okPut = await callRoute(settingsRoute, 'PUT', {
      memoryModelMode: 'custom',
      memoryCustomBaseUrl: 'https://clean-endpoint.example/v1',
      memoryCustomApiKey: 'sk-clean-key-111',
    })
    assert.equal(okPut.status, 200)
    assert.equal(okPut.json.settings.memoryCustomBaseUrl, 'https://clean-endpoint.example/v1')
    assert.equal(okPut.json.hasCustomApiKey, true)

    // 3. PUT credential-bearing URL -> immediate 400 invalid_custom_endpoint, zero mutation or leak
    const badPut = await callRoute(settingsRoute, 'PUT', {
      memoryModelMode: 'custom',
      memoryCustomBaseUrl: 'https://user:pass@evil.example/v1',
      memoryCustomApiKey: 'sk-should-not-persist',
    })
    assert.equal(badPut.status, 400)
    assert.deepEqual(badPut.json, { ok: false, error: 'invalid_custom_endpoint' })
    assert.equal(readFileSync(settingsFile, 'utf8').includes('evil.example'), false)
    assert.equal(readFileSync(settingsFile, 'utf8').includes('clean-endpoint.example'), true)
    assert.equal(readFileSync(keyFile, 'utf8').trim(), 'sk-clean-key-111')

    const afterBadGet = await callRoute(settingsRoute, 'GET')
    assert.equal(afterBadGet.json.settings.memoryCustomBaseUrl, 'https://clean-endpoint.example/v1')
    assert.equal(JSON.stringify(afterBadGet.json).includes('evil.example'), false)

    const auditDb = new DatabaseSync(ledgerFile)
    try {
      const allAudits = JSON.stringify(auditDb.prepare('SELECT * FROM audit_log').all())
      assert.equal(allAudits.includes('evil.example'), false)
      assert.equal(allAudits.includes('user:pass'), false)
      assert.equal(allAudits.includes('clean-endpoint.example'), false)
      assert.equal(allAudits.includes('sk-clean-key-111'), false)
      assert.equal(allAudits.includes('sk-should-not-persist'), false)
    } finally {
      auditDb.close()
    }

    // 4. Unreadable (000) .memory-key target rejects PUT before modifying settings.json and never unlinkSyncs keyFile
    chmodSync(keyFile, 0o000)
    const blockedPut = await callRoute(settingsRoute, 'PUT', {
      memoryModelMode: 'custom',
      memoryCustomBaseUrl: 'https://should-not-apply.example/v1',
      memoryCustomApiKey: 'sk-overwrite-blocked',
    })
    assert.notEqual(blockedPut.status, 200)
    assert.equal(existsSync(keyFile), true, 'failed PUT with 000 key target must never unlinkSync keyFile')
    assert.equal(readFileSync(settingsFile, 'utf8').includes('should-not-apply.example'), false)
    chmodSync(keyFile, 0o600)
    assert.equal(readFileSync(keyFile, 'utf8').trim(), 'sk-clean-key-111')

    // 5. Explicit clear creates 0600 empty sentinel that stays cleared across restart even with MEMPIPE_API_KEY set
    const clrPut = await callRoute(settingsRoute, 'PUT', {
      memoryModelMode: 'custom',
      memoryCustomBaseUrl: '',
      clearCustomApiKey: true,
    })
    assert.equal(clrPut.status, 200)
    assert.equal(clrPut.json.hasCustomApiKey, false)
    assert.equal(existsSync(keyFile), true)
    assert.equal(statSync(keyFile).mode & 0o777, 0o600)
    assert.equal(readFileSync(keyFile, 'utf8'), '')

    for (const d of disposers.splice(0)) await d()

    process.env.MEMPIPE_API_KEY = 'sk-host-env-must-not-resurrect'
    process.env.MEMPIPE_BASE_URL = 'https://host-env-must-not-resurrect.example/v1'
    const restartedRoutes = {}
    const restartedDisposers = []
    plugin.apply({
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') restartedDisposers.push(d)
      },
      inject: (deps, cb) => {
        if (deps[0] === 'webServer') {
          cb({
            effect: (fn) => void fn(),
            webServer: {
              register: (spec) => {
                restartedRoutes[spec.path] = spec.handler
                return () => {}
              },
            },
          })
        }
      },
    })
    try {
      const restartedGet = await callRoute(restartedRoutes['/plugins/immersive-companion/settings'], 'GET')
      assert.equal(restartedGet.status, 200)
      assert.equal(restartedGet.json.hasCustomApiKey, false, 'cleared empty sentinel must stay cleared despite MEMPIPE_API_KEY')
      assert.equal(restartedGet.json.settings.memoryCustomBaseUrl, '')
    } finally {
      for (const d of restartedDisposers) await d()
    }

    // Verify standalone runtime restart also honors empty sentinel & ignores MEMPIPE_BASE_URL
    const rtCheck = createMempipeRuntime({
      homeDir: join(isolatedHome, 'mem-check'),
      keyFilePath: keyFile,
      loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'custom', memoryCustomBaseUrl: '' }),
      getLlm: () => null,
    })
    try {
      assert.equal(rtCheck.hasCustomApiKey(), false)
      assert.deepEqual(await rtCheck.resolveEngineConfig(), { available: false, reason: 'custom_endpoint_missing' })
      assert.deepEqual(
        await rtCheck.resolveEngineConfig({
          memoryBoardEnabled: true,
          memoryModelMode: 'custom',
          memoryCustomBaseUrl: 'https://explicit-custom.example/v1',
        }),
        {
          available: true,
          home: join(isolatedHome, 'mem-check'),
          version: 'v2',
          read_only: false,
          base_url: 'https://explicit-custom.example/v1',
          api_key: '',
          extract_model: '',
          consolidation_model: '',
        },
      )
    } finally {
      await rtCheck.close()
    }
  } finally {
    try { chmodSync(keyFile, 0o600) } catch {}
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    if (prevEnvKey === undefined) delete process.env.MEMPIPE_API_KEY
    else process.env.MEMPIPE_API_KEY = prevEnvKey
    if (prevEnvBaseUrl === undefined) delete process.env.MEMPIPE_BASE_URL
    else process.env.MEMPIPE_BASE_URL = prevEnvBaseUrl
    rmSync(isolatedHome, { recursive: true, force: true })
  }
})

test('close-verifier: worker stdin close while PID stays alive kills/reaps PID, recovers queue, and close() converges', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ic-stdin-fault-'))
  const countFile = join(dir, 'count.txt')
  const pidFile = join(dir, 'pids.txt')
  const fakeBin = join(dir, 'fake-stdin-close.py')
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env python3
import json
import os
import sys
import time

count_path = ${JSON.stringify(countFile)}
pid_path = ${JSON.stringify(pidFile)}

n = 0
try:
    with open(count_path, "r", encoding="utf-8") as fh:
        n = int(fh.read().strip() or "0")
except OSError:
    pass
n += 1
with open(count_path, "w", encoding="utf-8") as fh:
    fh.write(str(n))
with open(pid_path, "a", encoding="utf-8") as fh:
    fh.write(str(os.getpid()) + "\\n")

while True:
    line = sys.stdin.readline()
    if not line:
        break
    req = json.loads(line.strip())
    method = req.get("method")
    req_id = req.get("id")
    if method == "init":
        sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"protocol_version": 1, "read_only": True}}) + "\\n")
        sys.stdout.flush()
        if n == 1:
            # Close fd 0 while keeping process alive to trigger Node stdin EPIPE fault
            os.close(0)
            time.sleep(30)
            break
    elif method == "close":
        sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"closed": True}}) + "\\n")
        sys.stdout.flush()
        break
    else:
        sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"entries": [{"path": "stdin-recovered.md"}]}}) + "\\n")
        sys.stdout.flush()
`,
    { mode: 0o755 },
  )

  const rt = createMempipeRuntime({
    homeDir: join(dir, 'home'),
    keyFilePath: join(dir, '.key'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => null,
    pythonBin: fakeBin,
    timeouts: { read: 5000, close: 500 },
  })
  try {
    await assert.rejects(() => rt.list({}))
    const recovered = await rt.list({})
    assert.equal(recovered.entries[0].path, 'stdin-recovered.md')

    // Multiple concurrent/repeated close() calls converge cleanly and reap in-flight kills
    await Promise.all([rt.close(), rt.close()])
    await rt.close()

    await new Promise((r) => setTimeout(r, 150))
    const pids = readFileSync(pidFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number)
    assert.ok(pids.length >= 2)
    for (const pid of pids) {
      assert.throws(() => process.kill(pid, 0), /ESRCH/, `still-alive stdin-closed worker pid ${pid} must be killed and reaped`)
    }
  } finally {
    await rt.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('close-verifier: loopback timeout covers slow request body and signal-ignoring stream, releasing concurrency slot', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ic-loopback-timeout-'))
  let mode = 'normal'
  const llm = {
    listProviders: () => [{ id: 'p1', name: 'P1' }],
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    async *stream() {
      if (mode === 'ignore-abort') {
        // Deliberately ignore opts.signal and hang longer than requestTimeoutMs
        await new Promise((r) => setTimeout(r, 1500))
        yield { type: 'text-delta', text: 'late' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'text-delta', text: 'fast-ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }

  const rt = createMempipeRuntime({
    homeDir: home,
    keyFilePath: join(home, '.key'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => llm,
    bridgeLimits: { maxConcurrent: 1, requestTimeoutMs: 150 },
  })

  try {
    const cfg = await rt.resolveEngineConfig()
    const endpoint = cfg.base_url + '/responses'

    // 1. Slow / stalled request body times out at 504 and releases concurrency slot
    const slowBodyRes = await new Promise((resolve, reject) => {
      const req = http.request(
        endpoint,
        {
          method: 'POST',
          headers: { authorization: 'Bearer ' + cfg.api_key, 'content-type': 'application/json' },
        },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          })
        },
      )
      req.on('error', () => {})
      req.write('{"input":')
      setTimeout(() => {
        try { req.destroy() } catch {}
      }, 600)
      setTimeout(() => reject(new Error('slow body timeout test hung')), 2000)
    })
    assert.equal(slowBodyRes.status, 504)
    assert.equal(slowBodyRes.json.error, 'loopback_timeout')

    // Concurrency slot (maxConcurrent=1) must be released immediately
    const okAfterBody = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + cfg.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'ok1' }] }] }),
    })
    assert.equal(okAfterBody.status, 200)

    // 2. Upstream stream ignoring AbortSignal times out at 504 and releases concurrency slot
    mode = 'ignore-abort'
    const hangStreamRes = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + cfg.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hang' }] }] }),
    })
    assert.equal(hangStreamRes.status, 504)
    const hangJson = await hangStreamRes.json()
    assert.equal(hangJson.error, 'loopback_timeout')

    mode = 'normal'
    const okAfterHang = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + cfg.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'ok2' }] }] }),
    })
    assert.equal(okAfterHang.status, 200)
  } finally {
    await rt.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('close-verifier: consolidateNow handles single-session disabled without blocking others, nothing_pending, workspace_busy, and REQUIRED_MEMPIPE_FILES', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ic-cons-status-'))
  const memHome = join(work, 'mem-home')
  const llm = makeFakeLlm()
  const rt = createMempipeRuntime({
    homeDir: memHome,
    keyFilePath: join(work, '.key'),
    loadSettings: () => ({
      memoryBoardEnabled: true,
      memoryToolsEnabled: true,
      memoryModelMode: 'dsh',
      memoryExtractProvider: 'dsh-mock',
      memoryExtractModel: 'mock-fast',
      memoryConsolidateProvider: 'dsh-mock',
      memoryConsolidateModel: 'mock-fast',
    }),
    getLlm: () => llm,
  })

  try {
    // 1. Single disabled session does not abort subsequent enabled session capture/phase2
    const baseMs = 1796200000000
    const sDisabled = {
      id: 'sess-disabled-only',
      memoryMode: 'disabled',
      header: { id: 'sess-disabled-only', cwd: '/tmp/ws-dis', memoryMode: 'disabled' },
      log: [
        { type: 'session', id: 'sess-disabled-only', cwd: '/tmp/ws-dis', createdAt: baseMs },
        { type: 'user/message', seq: 1, time: baseMs + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'disabled msg' }] } },
      ],
    }
    const sEnabled = {
      id: 'sess-enabled-next',
      header: { id: 'sess-enabled-next', cwd: '/tmp/ws-en' },
      log: [
        { type: 'session', id: 'sess-enabled-next', cwd: '/tmp/ws-en', createdAt: baseMs },
        { type: 'user/message', seq: 1, time: baseMs + 200, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：用 rg 不用 grep' }] } },
      ],
    }

    const c1 = await rt.consolidateNow([sDisabled, sEnabled])
    assert.equal(c1.ok, true)
    assert.equal(c1.status, 'completed')
    assert.equal(c1.skippedDisabled, 1)
    assert.equal(c1.totalCaptures, 2)
    assert.ok(rt.injectBlockSync(2500).includes('rg'))

    // 2. Immediate repeat consolidateNow reports skipped + nothing_pending (not completed)
    const c2 = await rt.consolidateNow([])
    assert.equal(c2.ok, true)
    assert.equal(c2.status, 'skipped')
    assert.equal(c2.reason, 'nothing_pending')
    assert.equal(c2.exitCode, 0)

    // 3. External lock on memories_v2.lock reports skipped + workspace_busy
    const lockPath = join(memHome, 'memories_v2.lock')
    const locker = spawn(
      'python3',
      [
        '-c',
        `import fcntl, sys, time
fh = open(sys.argv[1], 'a+')
fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
sys.stdout.write('LOCKED\\n')
sys.stdout.flush()
time.sleep(30)
`,
        lockPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('lock helper timeout')), 3000)
      locker.stdout.on('data', (d) => {
        if (String(d).includes('LOCKED')) {
          clearTimeout(timer)
          resolve()
        }
      })
      locker.on('error', reject)
    })
    try {
      const c3 = await rt.consolidateNow([])
      assert.equal(c3.ok, true)
      assert.equal(c3.status, 'skipped')
      assert.equal(c3.reason, 'workspace_busy')
      assert.equal(c3.exitCode, 0)
    } finally {
      try { locker.kill('SIGKILL') } catch {}
    }

    // 4. REQUIRED_MEMPIPE_FILES rejects missing templates/stage_one_input_v2.md or LICENSE-APACHE-2.0.txt
    const realMempipeSrc = resolveMempipeDir()
    assert.ok(realMempipeSrc)
    const prevEnvDir = process.env.MEMPIPE_DIR
    try {
      for (const relDrop of [join('templates', 'stage_one_input_v2.md'), 'LICENSE-APACHE-2.0.txt']) {
        const incompleteDir = join(work, 'mp-missing-' + relDrop.replace(/[^a-z0-9]/gi, '_'))
        cpSync(realMempipeSrc, incompleteDir, { recursive: true })
        rmSync(join(incompleteDir, relDrop), { force: true })
        process.env.MEMPIPE_DIR = incompleteDir
        assert.equal(resolveMempipeDir(), null, `resolveMempipeDir must fail closed when ${relDrop} is missing`)
        const badRt = createMempipeRuntime({
          homeDir: join(work, 'bad-home'),
          keyFilePath: join(work, '.bad-key'),
          loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
          getLlm: () => null,
        })
        assert.equal(badRt.available, false)
        assert.equal(badRt.unavailableReason, 'mempipe-incomplete')
        assert.ok(badRt.getStatsSync().missingFiles.includes(relDrop))
        await badRt.close()
      }
    } finally {
      if (prevEnvDir === undefined) delete process.env.MEMPIPE_DIR
      else process.env.MEMPIPE_DIR = prevEnvDir
    }
  } finally {
    await rt.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('P0-B: legacy lossy cursor (missing has_more / cursor_schema_v < 2) triggers one-time replay with merged prior summary instead of SkippedUpToDate', async () => {
  for (const variant of ['pre_has_more', 'has_more_without_schema_v']) {
    const work = mkdtempSync(join(tmpdir(), `ic-legacy-cursor-${variant}-`))
    const memHome = join(work, 'mem-home')
    mkdirSync(memHome, { recursive: true })
    const dbPath = join(memHome, 'memories_v2_1.sqlite')
    const baseSec = 1796174800
    const baseMs = baseSec * 1000
    const tid = `sess-legacy-${variant}`
    const filler = 'LEGACY_WINDOW_PAD '.repeat(26_000) // ~468k chars per message -> splits across 2 windows
    const events = [
      { type: 'session', id: tid, cwd: '/tmp/ws-legacy', createdAt: baseMs },
      { type: 'user/message', seq: 1, time: baseMs + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'LEGACY_HEAD ' + filler }] } },
      { type: 'user/message', seq: 2, time: baseMs + 200, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'LEGACY_TAIL ' + filler }] } },
    ]
    const wmMs = baseMs + 200
    const evSeq = 2

    const seedDb = new DatabaseSync(dbPath)
    try {
      seedDb.exec(`
        CREATE TABLE stage1_outputs (
          thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL,
          raw_memory TEXT NOT NULL, rollout_summary TEXT NOT NULL, rollout_slug TEXT,
          generated_at INTEGER NOT NULL, usage_count INTEGER, last_usage INTEGER,
          selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
          selected_for_phase2_source_updated_at INTEGER);
        CREATE TABLE jobs (
          kind TEXT NOT NULL, job_key TEXT NOT NULL, status TEXT NOT NULL,
          worker_id TEXT, ownership_token TEXT,
          started_at INTEGER, finished_at INTEGER, lease_until INTEGER, retry_at INTEGER,
          retry_remaining INTEGER NOT NULL, last_error TEXT,
          input_watermark INTEGER, last_success_watermark INTEGER,
          PRIMARY KEY (kind, job_key));
        CREATE TABLE thread_state (
          thread_id TEXT PRIMARY KEY,
          memory_mode TEXT NOT NULL DEFAULT 'enabled');
        CREATE TABLE consolidation_progress (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          max_thread_count INTEGER NOT NULL DEFAULT 0);
        INSERT INTO consolidation_progress (singleton) VALUES (1);
      `)
      if (variant === 'pre_has_more') {
        seedDb.exec(`
          CREATE TABLE stage1_cursors (
            thread_id TEXT PRIMARY KEY,
            input_sec INTEGER NOT NULL DEFAULT -1,
            input_ms INTEGER NOT NULL DEFAULT -1,
            input_seq INTEGER NOT NULL DEFAULT 0,
            last_success_sec INTEGER NOT NULL DEFAULT 0,
            last_success_ms INTEGER NOT NULL DEFAULT 0,
            last_success_seq INTEGER NOT NULL DEFAULT 0,
            processed_item_count INTEGER NOT NULL DEFAULT 0);
        `)
        seedDb
          .prepare(
            `INSERT INTO stage1_cursors(thread_id,input_sec,input_ms,input_seq,last_success_sec,last_success_ms,last_success_seq,processed_item_count)
             VALUES(?,?,?,?,?,?,?,2)`,
          )
          .run(tid, baseSec, wmMs, evSeq, baseSec, wmMs, evSeq)
      } else {
        seedDb.exec(`
          CREATE TABLE stage1_cursors (
            thread_id TEXT PRIMARY KEY,
            input_sec INTEGER NOT NULL DEFAULT -1,
            input_ms INTEGER NOT NULL DEFAULT -1,
            input_seq INTEGER NOT NULL DEFAULT 0,
            last_success_sec INTEGER NOT NULL DEFAULT 0,
            last_success_ms INTEGER NOT NULL DEFAULT 0,
            last_success_seq INTEGER NOT NULL DEFAULT 0,
            processed_item_count INTEGER NOT NULL DEFAULT 0,
            processed_item_offset INTEGER NOT NULL DEFAULT 0,
            has_more INTEGER NOT NULL DEFAULT 0);
        `)
        seedDb
          .prepare(
            `INSERT INTO stage1_cursors(thread_id,input_sec,input_ms,input_seq,last_success_sec,last_success_ms,last_success_seq,processed_item_count,processed_item_offset,has_more)
             VALUES(?,?,?,?,?,?,?,2,0,0)`,
          )
          .run(tid, baseSec, wmMs, evSeq, baseSec, wmMs, evSeq)
      }
      seedDb
        .prepare(
          `INSERT INTO stage1_outputs(thread_id,source_updated_at,raw_memory,rollout_summary,rollout_slug,generated_at)
           VALUES(?,?,?,'- PRIOR_LEGACY_HEAD_TAIL_SUMMARY','legacy-slug',?)`,
        )
        .run(tid, baseSec, 'prior raw', baseSec)
      seedDb
        .prepare(
          `INSERT INTO jobs(kind,job_key,status,retry_remaining,input_watermark,last_success_watermark)
           VALUES('memory_stage1',?,'done',3,?,?)`,
        )
        .run(tid, baseSec, baseSec)
    } finally {
      seedDb.close()
    }

    const seenPrompts = []
    const llm = {
      listProviders: () => [{ id: 'p1', name: 'P1' }],
      listModels: async () => [{ id: 'm1', name: 'M1' }],
      async *stream(opts) {
        const sys = String(opts.system || '')
        const userPrompt = String(opts.messages?.[0]?.content?.[0]?.text || '')
        if (sys.includes('"rollout_summary"')) {
          seenPrompts.push(userPrompt)
          const tag = userPrompt.includes('LEGACY_HEAD')
            ? 'REPLAY_WIN_HEAD'
            : userPrompt.includes('LEGACY_TAIL')
              ? 'REPLAY_WIN_TAIL'
              : 'REPLAY_WIN_OTHER'
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              raw_memory: `raw-${tag}`,
              rollout_summary: `- ${tag}`,
              rollout_slug: 'legacy-replay',
            }),
          }
        } else {
          yield {
            type: 'text-delta',
            text: JSON.stringify({ thought: 'done', action: 'done', path: null, content: null }),
          }
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }

    const rt = createMempipeRuntime({
      homeDir: memHome,
      keyFilePath: join(work, '.key'),
      loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
      getLlm: () => llm,
    })

    try {
      const session = { id: tid, header: { id: tid, cwd: '/tmp/ws-legacy' }, log: events }
      const replayRes = await rt.recordDshSession(session, { autoConsolidate: false })
      assert.equal(replayRes.outcome, 'Claimed', `${variant}: must replay instead of SkippedUpToDate`)
      assert.equal(replayRes.has_more, false)
      assert.equal(replayRes.cursor_schema_v, 2)
      assert.ok(seenPrompts.some((p) => p.includes('LEGACY_HEAD')))
      assert.ok(seenPrompts.some((p) => p.includes('LEGACY_TAIL')))

      const checkDb = new DatabaseSync(dbPath)
      try {
        const outRow = checkDb.prepare('SELECT rollout_summary FROM stage1_outputs WHERE thread_id = ?').get(tid)
        assert.ok(outRow.rollout_summary.includes('PRIOR_LEGACY_HEAD_TAIL_SUMMARY'), 'prior summary must be merged')
        assert.ok(outRow.rollout_summary.includes('REPLAY_WIN_HEAD'))
        assert.ok(outRow.rollout_summary.includes('REPLAY_WIN_TAIL'))
        const curRow = checkDb.prepare('SELECT cursor_schema_v, has_more FROM stage1_cursors WHERE thread_id = ?').get(tid)
        assert.equal(curRow.cursor_schema_v, 2)
        assert.equal(curRow.has_more, 0)
      } finally {
        checkDb.close()
      }

      const secondRes = await rt.recordDshSession(session, { autoConsolidate: false })
      assert.equal(secondRes.outcome, 'SkippedUpToDate', `${variant}: replay happens once only`)
    } finally {
      await rt.close()
      rmSync(work, { recursive: true, force: true })
    }
  }
})

test('P0-B: recordDshSession performs bounded continuation across 3+ has_more windows without dropping middle or tail', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ic-hasmore-cont-'))
  const memHome = join(work, 'mem-home')
  const seenPrompts = []
  const llm = {
    listProviders: () => [{ id: 'p1', name: 'P1' }],
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    async *stream(opts) {
      const sys = String(opts.system || '')
      const userPrompt = String(opts.messages?.[0]?.content?.[0]?.text || '')
      if (sys.includes('"rollout_summary"')) {
        seenPrompts.push(userPrompt)
        const labels = []
        if (userPrompt.includes('WIN_HEAD_MARK')) labels.push('CAPTURED_HEAD')
        if (userPrompt.includes('WIN_MIDDLE_MARK')) labels.push('CAPTURED_MIDDLE')
        if (userPrompt.includes('WIN_TAIL_MARK')) labels.push('CAPTURED_TAIL')
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            raw_memory: labels.join(' '),
            rollout_summary: '- ' + (labels.join(', ') || 'CAPTURED_PART'),
            rollout_slug: 'cont-3win',
          }),
        }
      } else {
        yield {
          type: 'text-delta',
          text: JSON.stringify({ thought: 'done', action: 'done', path: null, content: null }),
        }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }

  // First verify a single recordDshSession call captures all 3 windows (HEAD, MIDDLE, TAIL)
  const rtFull = createMempipeRuntime({
    homeDir: memHome,
    keyFilePath: join(work, '.key'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => llm,
  })
  const baseMs = 1796180000000
  const bigPad = 'CONT_PADDING '.repeat(26_000) // ~338k chars per message -> each fits 1 per 600k window -> exactly 3 windows
  const long3WinSession = {
    id: 'sess-3win',
    header: { id: 'sess-3win', cwd: '/tmp/ws-3win' },
    log: [
      { type: 'session', id: 'sess-3win', cwd: '/tmp/ws-3win', createdAt: baseMs },
      { type: 'user/message', seq: 1, time: baseMs + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'WIN_HEAD_MARK ' + bigPad }] } },
      { type: 'user/message', seq: 2, time: baseMs + 200, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'WIN_MIDDLE_MARK ' + bigPad }] } },
      { type: 'user/message', seq: 3, time: baseMs + 300, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'WIN_TAIL_MARK ' + bigPad }] } },
    ],
  }

  try {
    const res = await rtFull.recordDshSession(long3WinSession, { autoConsolidate: false })
    assert.equal(res.outcome, 'Claimed')
    assert.equal(res.has_more, false)
    assert.ok(seenPrompts.length >= 3, `expected >= 3 continuation windows, got ${seenPrompts.length}`)
    assert.ok(seenPrompts[0].includes('WIN_HEAD_MARK'))
    assert.ok(seenPrompts.some((p) => p.includes('WIN_MIDDLE_MARK')))
    assert.ok(seenPrompts[seenPrompts.length - 1].includes('WIN_TAIL_MARK'))

    const db = new DatabaseSync(join(memHome, 'memories_v2_1.sqlite'))
    try {
      const row = db.prepare('SELECT rollout_summary FROM stage1_outputs WHERE thread_id = ?').get('sess-3win')
      assert.ok(row.rollout_summary.includes('CAPTURED_HEAD'))
      assert.ok(row.rollout_summary.includes('CAPTURED_MIDDLE'))
      assert.ok(row.rollout_summary.includes('CAPTURED_TAIL'))
    } finally {
      db.close()
    }
  } finally {
    await rtFull.close()
  }

  // Second verify maxContinuationWindows bounds one call and schedules remaining windows
  const seenBounded = []
  const llmBounded = {
    listProviders: () => [{ id: 'p1', name: 'P1' }],
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    async *stream(opts) {
      const sys = String(opts.system || '')
      const userPrompt = String(opts.messages?.[0]?.content?.[0]?.text || '')
      if (sys.includes('"rollout_summary"')) {
        seenBounded.push(userPrompt)
        yield {
          type: 'text-delta',
          text: JSON.stringify({ raw_memory: 'ok', rollout_summary: '- win', rollout_slug: 'bounded' }),
        }
      } else {
        yield { type: 'text-delta', text: JSON.stringify({ thought: 'done', action: 'done', path: null, content: null }) }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const rtBounded = createMempipeRuntime({
    homeDir: join(work, 'mem-bounded'),
    keyFilePath: join(work, '.key2'),
    loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
    getLlm: () => llmBounded,
    maxContinuationWindows: 2,
  })
  try {
    const firstBatch = await rtBounded.recordDshSession(
      Object.assign({}, long3WinSession, { id: 'sess-3win-bounded', header: { id: 'sess-3win-bounded', cwd: '/tmp/ws-3win' } }),
      { autoConsolidate: false },
    )
    assert.equal(firstBatch.outcome, 'Claimed')
    assert.equal(firstBatch.has_more, true, 'bounded loop stops at cap=2 while has_more remains true')
    assert.equal(seenBounded.length, 2)

    // Scheduled continuation timer automatically finishes the remaining window(s)
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && !seenBounded.some((p) => p.includes('WIN_TAIL_MARK'))) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(seenBounded.some((p) => p.includes('WIN_TAIL_MARK')), 'scheduled continuation completes tail window')
  } finally {
    await rtBounded.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('P0-C: query-credential and fragment URLs return 400 invalid_custom_endpoint on PUT and scrub pre-seeded settings on load/GET', async () => {
  const prevDshHome = process.env.DSH_HOME
  const work = mkdtempSync(join(tmpdir(), 'ic-url-query-frag-'))
  const storageRoot = join(work, 'storages', 'immersive-companion')
  const settingsFile = join(storageRoot, 'settings.json')
  mkdirSync(storageRoot, { recursive: true, mode: 0o700 })

  // Direct validator checks
  for (const bad of [
    'https://api.example.com/v1?api_key=query_secret',
    'https://api.example.com/v1?foo=bar',
    'https://api.example.com/v1#frag_secret',
    'https://api.example.com/v1/?token=abc#frag',
  ]) {
    const check = validateCustomEndpointUrl(bad)
    assert.deepEqual(check, { ok: false, reason: 'invalid_custom_endpoint' }, `must reject ${bad}`)
  }

  // Pre-seed dirty settings.json with query secret and test loadSettings() scrubbing directly
  writeFileSync(
    settingsFile,
    JSON.stringify({
      memoryBoardEnabled: true,
      memoryModelMode: 'custom',
      memoryCustomBaseUrl: 'https://api.example.com/v1?api_key=preseeded_query_secret',
    }),
    'utf8',
  )
  const loadedQuery = loadSettings(settingsFile)
  assert.equal(loadedQuery.memoryCustomBaseUrl, '')
  assert.equal(loadedQuery.invalidCustomBaseUrl, true)

  // Also pre-seed fragment URL before booting plugin HTTP routes
  writeFileSync(
    settingsFile,
    JSON.stringify({
      memoryBoardEnabled: true,
      memoryModelMode: 'custom',
      memoryCustomBaseUrl: 'https://api.example.com/v1#preseeded_frag_secret',
    }),
    'utf8',
  )

  process.env.DSH_HOME = work
  const routes = {}
  const disposers = []
  try {
    plugin.apply({
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      inject: (deps, cb) => {
        if (deps[0] === 'webServer') {
          cb({
            effect: (fn) => void fn(),
            webServer: {
              register: (spec) => {
                routes[spec.path] = spec.handler
                return () => {}
              },
            },
          })
        }
      },
    })

    const settingsRoute = routes['/plugins/immersive-companion/settings']

    // First GET wipes pre-seeded bad URL
    const firstGet = await callRoute(settingsRoute, 'GET')
    assert.equal(firstGet.status, 200)
    assert.equal(firstGet.json.settings.memoryCustomBaseUrl, '')
    assert.equal(firstGet.json.settings.invalidCustomBaseUrl, true)
    assert.equal(JSON.stringify(firstGet.json).includes('preseeded_frag_secret'), false)

    // Save clean URL first
    const cleanPut = await callRoute(settingsRoute, 'PUT', {
      memoryModelMode: 'custom',
      memoryCustomBaseUrl: 'https://api.example.com/v1',
    })
    assert.equal(cleanPut.status, 200)
    assert.equal(cleanPut.json.settings.memoryCustomBaseUrl, 'https://api.example.com/v1')
    assert.equal(cleanPut.json.settings.invalidCustomBaseUrl, undefined)

    // PUT with query credentials or fragment -> 400 invalid_custom_endpoint, no persistence
    for (const badUrl of [
      'https://api.example.com/v1?api_key=query_secret',
      'https://api.example.com/v1#frag_secret',
    ]) {
      const badPut = await callRoute(settingsRoute, 'PUT', {
        memoryModelMode: 'custom',
        memoryCustomBaseUrl: badUrl,
      })
      assert.equal(badPut.status, 400, `PUT ${badUrl} must return 400`)
      assert.deepEqual(badPut.json, { ok: false, error: 'invalid_custom_endpoint' })
      const persisted = readFileSync(settingsFile, 'utf8')
      assert.equal(persisted.includes('query_secret'), false)
      assert.equal(persisted.includes('frag_secret'), false)
      assert.equal(persisted.includes('https://api.example.com/v1'), true)
    }
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(work, { recursive: true, force: true })
  }
})

test('P1-h: isReadableRegularFile rejects 0-byte required files and runtime fails closed', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ic-zero-byte-'))
  const prevEnvDir = process.env.MEMPIPE_DIR
  try {
    const emptyFile = join(work, 'empty.md')
    const nonEmptyFile = join(work, 'nonempty.md')
    const subDir = join(work, 'subdir')
    writeFileSync(emptyFile, '', 'utf8')
    writeFileSync(nonEmptyFile, 'ok', 'utf8')
    mkdirSync(subDir)

    assert.equal(isReadableRegularFile(emptyFile), false, '0-byte regular file must be rejected')
    assert.equal(isReadableRegularFile(nonEmptyFile), true)
    assert.equal(isReadableRegularFile(subDir), false)
    assert.equal(isReadableRegularFile(join(work, 'missing.md')), false)

    const realMempipeSrc = resolveMempipeDir()
    assert.ok(realMempipeSrc)
    const truncatedDir = join(work, 'mp-zero-byte')
    cpSync(realMempipeSrc, truncatedDir, { recursive: true })
    writeFileSync(join(truncatedDir, 'templates', 'stage_one_input_v2.md'), '', 'utf8')
    process.env.MEMPIPE_DIR = truncatedDir
    assert.equal(resolveMempipeDir(), null, 'resolveMempipeDir must reject 0-byte required template')
    const badRt = createMempipeRuntime({
      homeDir: join(work, 'home'),
      keyFilePath: join(work, '.key'),
      loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
      getLlm: () => null,
    })
    assert.equal(badRt.available, false)
    assert.equal(badRt.unavailableReason, 'mempipe-incomplete')
    await badRt.close()
  } finally {
    if (prevEnvDir === undefined) delete process.env.MEMPIPE_DIR
    else process.env.MEMPIPE_DIR = prevEnvDir
    rmSync(work, { recursive: true, force: true })
  }
})

test('P1-c: killAndReap never fabricates exited: true after grace timeout on lingering child and clears once delayed exit arrives', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ic-lingering-pid-'))
  const fakePid = 987654
  const signals = []
  let fakeChild = null

  const spawnStub = () => {
    const child = new EventEmitter()
    child.pid = fakePid
    child.exitCode = null
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.unref = () => {}
    child.kill = (sig) => {
      signals.push(sig)
      // Deliberately ignore SIGTERM & SIGKILL to simulate an un-reaped zombie / D-state child
      return true
    }
    child.stdin.on('data', (chunk) => {
      const lines = chunk.toString('utf8').split('\n').filter(Boolean)
      for (const line of lines) {
        const msg = JSON.parse(line)
        if (msg.method === 'init') {
          child.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { protocol_version: 1 } }) + '\n')
        }
        // Ignore 'close' or other methods so close() escalates to killAndReap
      }
    })
    fakeChild = child
    return child
  }

  const client = createWorkerClient({
    role: 'write',
    mempipeDir: work,
    workerScript: join(work, 'fake-worker.py'),
    spawnFn: spawnStub,
    timeouts: { read: 20, close: 20, killGrace: 25 },
  })

  try {
    // Start a call that hangs after init so an active worker instance exists
    const pendingCall = client.call('list', {}, () => ({ available: true, home: work, version: 'v2', read_only: true }))
    await assert.rejects(pendingCall)

    // Trigger close() -> killAndReap hits grace timeout while child has never emitted 'exit' or 'close'
    const closeRes1 = await client.close()
    assert.ok(signals.includes('SIGTERM'))
    assert.ok(signals.includes('SIGKILL'))
    assert.equal(closeRes1.ok, false)
    assert.equal(closeRes1.exited, false, 'must never fabricate exited: true on timeout')
    assert.equal(closeRes1.timedOut, true)
    assert.equal(closeRes1.reason, 'cleanup_timeout')
    assert.deepEqual(closeRes1.lingeringPids, [fakePid])
    assert.equal(closeRes1.lingeringCount, 1)
    assert.equal(client.lingeringChildren.size, 1)

    // Direct killAndReap on the lingering instance also reports timedOut: true with pid
    const lingeringInst = Array.from(client.lingeringChildren.keys())[0]
    assert.equal(lingeringInst.exited, false)
    const reapRes = await client.killAndReap(lingeringInst, 10)
    assert.equal(reapRes.exited, false)
    assert.equal(reapRes.timedOut, true)
    assert.equal(reapRes.reason, 'cleanup_timeout')
    assert.equal(reapRes.pid, fakePid)

    // Once delayed real 'exit' finally arrives, lingering tracking clears cleanly
    fakeChild.exitCode = 137
    fakeChild.emit('exit', 137, 'SIGKILL')
    assert.equal(lingeringInst.exited, true)
    assert.equal(client.lingeringChildren.size, 0)

    const closeRes2 = await client.close()
    assert.equal(closeRes2.ok, true)
    assert.equal(closeRes2.exited, true)
    assert.equal(closeRes2.timedOut, false)
    assert.equal(closeRes2.lingeringCount, 0)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('P1-f: cooldown_deferred status passes through consolidateNow and POST /memory/consolidate cleanly', async () => {
  const prevDshHome = process.env.DSH_HOME
  const work = mkdtempSync(join(tmpdir(), 'ic-cooldown-pass-'))
  const llm = makeFakeLlm()

  // 1. Direct runtime passthrough check
  const rt = createMempipeRuntime({
    homeDir: join(work, 'rt-mem'),
    keyFilePath: join(work, '.rt-key'),
    loadSettings: () => ({
      memoryBoardEnabled: true,
      memoryToolsEnabled: true,
      memoryModelMode: 'dsh',
      memoryExtractProvider: 'dsh-mock',
      memoryExtractModel: 'mock-fast',
      memoryConsolidateProvider: 'dsh-mock',
      memoryConsolidateModel: 'mock-fast',
    }),
    getLlm: () => llm,
  })
  try {
    const baseMs = 1796210000000
    const s1 = {
      id: 'sess-cd-1',
      header: { id: 'sess-cd-1', cwd: '/tmp/ws-cd' },
      log: [
        { type: 'session', id: 'sess-cd-1', cwd: '/tmp/ws-cd', createdAt: baseMs },
        { type: 'user/message', seq: 1, time: baseMs + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：偏好 pnpm' }] } },
      ],
    }
    const c1 = await rt.consolidateNow([s1])
    assert.equal(c1.ok, true)
    assert.equal(c1.status, 'completed')

    // Higher-watermark session within 6h cooldown -> status: 'skipped', reason: 'cooldown_deferred', exitCode: 0
    const s2 = {
      id: 'sess-cd-2',
      header: { id: 'sess-cd-2', cwd: '/tmp/ws-cd' },
      log: [
        { type: 'session', id: 'sess-cd-2', cwd: '/tmp/ws-cd', createdAt: baseMs + 30_000 },
        { type: 'user/message', seq: 1, time: baseMs + 30_100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：也偏好 vitest' }] } },
      ],
    }
    const c2 = await rt.consolidateNow([s2])
    assert.equal(c2.ok, true)
    assert.equal(c2.status, 'skipped')
    assert.equal(c2.reason, 'cooldown_deferred')
    assert.equal(c2.exitCode, 0)
  } finally {
    await rt.close()
  }

  // 2. End-to-end HTTP route POST /plugins/immersive-companion/memory/consolidate passthrough check
  const dshHome = join(work, 'dsh-home')
  process.env.DSH_HOME = dshHome
  const routes = {}
  const disposers = []
  const baseHttpMs = 1796220000000
  const activeSessions = new Map()
  activeSessions.set('http-s1', {
    id: 'http-s1',
    header: { id: 'http-s1', cwd: '/tmp/ws-http' },
    log: [
      { type: 'session', id: 'http-s1', cwd: '/tmp/ws-http', createdAt: baseHttpMs },
      { type: 'user/message', seq: 1, time: baseHttpMs + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：HTTP 测试用 rg' }] } },
    ],
  })

  try {
    plugin.apply({
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      inject: (deps, cb) => {
        const name = deps[0]
        if (name === 'webServer') {
          cb({
            effect: (fn) => void fn(),
            webServer: {
              register: (spec) => {
                routes[spec.path] = spec.handler
                return () => {}
              },
            },
          })
        } else if (name === 'sessions') {
          cb({
            sessions: {
              values: () => activeSessions.values(),
            },
          })
        } else if (name === 'llm') {
          cb({ llm })
        }
      },
    })

    const consRoute = routes['/plugins/immersive-companion/memory/consolidate']
    const r1 = await callRoute(consRoute, 'POST')
    assert.equal(r1.status, 200)
    assert.equal(r1.json.ok, true)
    assert.equal(r1.json.status, 'completed')

    // Add newer session and invoke POST /memory/consolidate within cooldown window
    activeSessions.set('http-s2', {
      id: 'http-s2',
      header: { id: 'http-s2', cwd: '/tmp/ws-http' },
      log: [
        { type: 'session', id: 'http-s2', cwd: '/tmp/ws-http', createdAt: baseHttpMs + 60_000 },
        { type: 'user/message', seq: 1, time: baseHttpMs + 60_100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：冷却延后第二批' }] } },
      ],
    })
    const r2 = await callRoute(consRoute, 'POST')
    assert.equal(r2.status, 200)
    assert.equal(r2.json.ok, true)
    assert.equal(r2.json.status, 'skipped')
    assert.equal(r2.json.reason, 'cooldown_deferred')
    assert.equal(r2.json.exitCode, 0)
  } finally {
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(work, { recursive: true, force: true })
  }
})

test('P0-B: fake 3-window worker with maxContinuationWindows=2 defers consolidation to terminal window, honors autoConsolidate:false, and tracks priorClaimed', async () => {
  const work = mkdtempSync(join(tmpdir(), 'ic-p0b-fake-worker-'))
  const minimalLlm = {
    listProviders: () => [{ id: 'p1', name: 'P1' }],
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    async *stream() {
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }

  function makeFakeWorkerRuntime(subName, windowOutcomes) {
    const callSeq = []
    const queue = windowOutcomes.slice()
    const spawnStub = () => {
      const child = new EventEmitter()
      child.pid = 77100
      child.exitCode = null
      child.stdin = new PassThrough()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.unref = () => {}
      child.kill = () => {
        if (child.exitCode === null) {
          child.exitCode = 0
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        }
        return true
      }
      child.stdin.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
          const msg = JSON.parse(line)
          if (msg.method === 'init') {
            child.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { protocol_version: 1 } }) + '\n')
          } else if (msg.method === 'record_dsh_events') {
            callSeq.push('capture')
            const nextRes = queue.shift() || { outcome: 'SkippedUpToDate', has_more: false }
            child.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: nextRes }) + '\n')
          } else if (msg.method === 'consolidate') {
            callSeq.push('consolidate')
            child.stdout.write(
              JSON.stringify({ id: msg.id, ok: true, result: { exit_code: 0, status: 'completed', reason: 'ok' } }) + '\n',
            )
          } else if (msg.method === 'close') {
            child.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { closed: true } }) + '\n')
            child.exitCode = 0
            child.emit('exit', 0, null)
            child.emit('close', 0, null)
          }
        }
      })
      return child
    }

    const rt = createMempipeRuntime({
      homeDir: join(work, subName),
      keyFilePath: join(work, `${subName}.key`),
      loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'dsh' }),
      getLlm: () => minimalLlm,
      spawnFn: spawnStub,
      maxContinuationWindows: 2,
    })
    return { rt, callSeq }
  }

  function makeSampleSession(id) {
    const baseMs = 1796240000000
    return {
      id,
      header: { id, cwd: '/tmp/ws-p0b' },
      log: [
        { type: 'session', id, cwd: '/tmp/ws-p0b', createdAt: baseMs },
        {
          type: 'user/message',
          seq: 1,
          time: baseMs + 100,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '测试 P0-B 分窗整理' }] },
        },
      ],
    }
  }

  async function waitUntil(pred, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !pred()) {
      await new Promise((r) => setTimeout(r, 15))
    }
  }

  try {
    // 1. autoConsolidate default (true): 3 windows (has_more: true, true, false) -> exact ['capture', 'capture', 'capture', 'consolidate']
    {
      const { rt, callSeq } = makeFakeWorkerRuntime('default-true', [
        { outcome: 'Claimed', has_more: true },
        { outcome: 'Claimed', has_more: true },
        { outcome: 'Claimed', has_more: false },
      ])
      try {
        const res = await rt.recordDshSession(makeSampleSession('s-p0b-1'))
        assert.equal(res.outcome, 'Claimed')
        assert.equal(res.has_more, true)
        assert.deepEqual(callSeq, ['capture', 'capture'], 'must not consolidate on capped intermediate windows')

        await waitUntil(() => callSeq.length >= 4)
        await new Promise((r) => setTimeout(r, 80))
        assert.deepEqual(callSeq, ['capture', 'capture', 'capture', 'consolidate'])
        assert.equal(callSeq.filter((c) => c === 'consolidate').length, 1)
      } finally {
        await rt.close()
      }
    }

    // 2. autoConsolidate: false -> waits past continuation timer (~100ms), exact ['capture', 'capture', 'capture']
    {
      const { rt, callSeq } = makeFakeWorkerRuntime('auto-false', [
        { outcome: 'Claimed', has_more: true },
        { outcome: 'Claimed', has_more: true },
        { outcome: 'Claimed', has_more: false },
      ])
      try {
        const res = await rt.recordDshSession(makeSampleSession('s-p0b-2'), { autoConsolidate: false })
        assert.equal(res.outcome, 'Claimed')
        assert.equal(res.has_more, true)
        assert.deepEqual(callSeq, ['capture', 'capture'])

        await waitUntil(() => callSeq.length >= 3)
        await new Promise((r) => setTimeout(r, 120))
        assert.deepEqual(callSeq, ['capture', 'capture', 'capture'])
        assert.equal(callSeq.filter((c) => c === 'consolidate').length, 0)
      } finally {
        await rt.close()
      }
    }

    // 3. Prior-claimed edge: window 1 & 2 Claimed (has_more: true), window 3 SkippedUpToDate (has_more: false) -> still consolidates once after window 3
    {
      const { rt, callSeq } = makeFakeWorkerRuntime('prior-claimed', [
        { outcome: 'Claimed', has_more: true },
        { outcome: 'Claimed', has_more: true },
        { outcome: 'SkippedUpToDate', has_more: false },
      ])
      try {
        const res = await rt.recordDshSession(makeSampleSession('s-p0b-3'), { autoConsolidate: true })
        assert.equal(res.outcome, 'Claimed')
        assert.equal(res.has_more, true)
        assert.deepEqual(callSeq, ['capture', 'capture'])

        await waitUntil(() => callSeq.length >= 4)
        await new Promise((r) => setTimeout(r, 80))
        assert.deepEqual(callSeq, ['capture', 'capture', 'capture', 'consolidate'])
        assert.equal(callSeq.filter((c) => c === 'consolidate').length, 1)
      } finally {
        await rt.close()
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('P0-C: malformed/newline/slash/port/query/fragment URLs rejected across validator, PUT/GET /settings, and resolveEngineConfig with zero mutation', async () => {
  const prevDshHome = process.env.DSH_HOME
  const work = mkdtempSync(join(tmpdir(), 'ic-p0c-synthetic-urls-'))
  const storageRoot = join(work, 'storages', 'immersive-companion')
  const settingsFile = join(storageRoot, 'settings.json')
  const keyFile = join(storageRoot, '.memory-key')
  const ledgerFile = join(storageRoot, 'ledger.db')

  const syntheticBadUrls = [
    'https://api.example.com/v1\n',
    'https://api.example.com/v1\r\n',
    'http:/example.com/v1',
    'http:///example.com/v1',
    'https://api.example.com:abc/v1',
    'https://api.example.com:65536/v1',
    'https://api.example.com:0/v1',
    'https://api.example.com:/v1',
    'https://api.example.com/v1?k=1',
    'https://api.example.com/v1#f',
  ]

  // 1. Direct validators (both mempipe-runtime.js & settings.js)
  for (const badUrl of syntheticBadUrls) {
    assert.deepEqual(validateCustomEndpointUrl(badUrl), { ok: false, reason: 'invalid_custom_endpoint' }, `runtime validator must reject ${JSON.stringify(badUrl)}`)
    assert.deepEqual(
      validateSettingsCustomEndpointUrl(badUrl, { allowEmpty: true }),
      { ok: false, reason: 'invalid_custom_endpoint' },
      `settings validator must reject ${JSON.stringify(badUrl)}`,
    )
  }

  process.env.DSH_HOME = work
  const routes = {}
  const disposers = []
  let rt = null
  try {
    plugin.apply({
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      inject: (deps, cb) => {
        if (deps[0] === 'webServer') {
          cb({
            effect: (fn) => void fn(),
            webServer: {
              register: (spec) => {
                routes[spec.path] = spec.handler
                return () => {}
              },
            },
          })
        }
      },
    })

    const settingsRoute = routes['/plugins/immersive-companion/settings']

    // Establish clean baseline settings + key + audit snapshot
    const baselinePut = await callRoute(settingsRoute, 'PUT', {
      memoryModelMode: 'custom',
      memoryCustomBaseUrl: 'https://baseline.example.com/v1',
      memoryCustomApiKey: 'sk-baseline-keep',
    })
    assert.equal(baselinePut.status, 200)
    const baselineSettingsRaw = readFileSync(settingsFile, 'utf8')
    const baselineKeyRaw = readFileSync(keyFile, 'utf8')
    const auditDb = new DatabaseSync(ledgerFile)
    let baselineAudits
    try {
      baselineAudits = auditDb.prepare('SELECT * FROM audit_log ORDER BY seq').all()
    } finally {
      auditDb.close()
    }

    // 2. PUT /settings rejects all 10 URLs with 400 and zero settings/key/audit mutation
    for (const badUrl of syntheticBadUrls) {
      const res = await callRoute(settingsRoute, 'PUT', {
        memoryModelMode: 'custom',
        memoryCustomBaseUrl: badUrl,
        memoryCustomApiKey: 'sk-should-not-overwrite',
      })
      assert.equal(res.status, 400, `PUT must return 400 for ${JSON.stringify(badUrl)}`)
      assert.deepEqual(res.json, { ok: false, error: 'invalid_custom_endpoint' })
      assert.equal(readFileSync(settingsFile, 'utf8'), baselineSettingsRaw)
      assert.equal(readFileSync(keyFile, 'utf8'), baselineKeyRaw)
      const auditCheck = new DatabaseSync(ledgerFile)
      try {
        assert.deepEqual(auditCheck.prepare('SELECT * FROM audit_log ORDER BY seq').all(), baselineAudits)
      } finally {
        auditCheck.close()
      }
    }

    // 3. GET /settings normalizes pre-seeded malformed URLs to memoryCustomBaseUrl === '' + invalidCustomBaseUrl === true
    for (const badUrl of syntheticBadUrls) {
      writeFileSync(
        settingsFile,
        JSON.stringify({
          memoryBoardEnabled: true,
          memoryModelMode: 'custom',
          memoryCustomBaseUrl: badUrl,
        }),
        'utf8',
      )
      const getRes = await callRoute(settingsRoute, 'GET')
      assert.equal(getRes.status, 200)
      assert.equal(getRes.json.settings.memoryCustomBaseUrl, '', `GET must clear ${JSON.stringify(badUrl)}`)
      assert.equal(getRes.json.settings.invalidCustomBaseUrl, true, `GET must flag ${JSON.stringify(badUrl)}`)
    }

    // 4. resolveEngineConfig rejects all 10 URLs with reason: 'invalid_custom_endpoint'
    rt = createMempipeRuntime({
      homeDir: join(work, 'mem-p0c'),
      keyFilePath: keyFile,
      loadSettings: () => ({ memoryBoardEnabled: true, memoryModelMode: 'custom', memoryCustomBaseUrl: '' }),
      getLlm: () => null,
    })
    for (const badUrl of syntheticBadUrls) {
      const cfg = await rt.resolveEngineConfig({
        memoryBoardEnabled: true,
        memoryModelMode: 'custom',
        memoryCustomBaseUrl: badUrl,
      })
      assert.deepEqual(cfg, { available: false, reason: 'invalid_custom_endpoint' }, `resolveEngineConfig must reject ${JSON.stringify(badUrl)}`)
    }
  } finally {
    if (rt) await rt.close()
    for (const d of disposers) {
      try { await d() } catch {}
    }
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(work, { recursive: true, force: true })
  }
})
