/**
 * v0.3.2 Architecture, Decoupling Seams, Host Capability Diagnostics &
 * Smart UI Coexistence Tests.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'

import {
  composeTurnText,
  createCustomHostBridge,
  createDshDesktopBridge,
  isSafeExternalUrl,
  toActionIntent,
} from '../src/runtime/host-bridge.ts'
import {
  createCardRegistry,
  makeCardId,
  projectCompanionBoard,
  projectStripStatus,
} from '../src/companion/board-engine.js'
import {
  createDshReverieAdapter,
  REVERIE_SERVICE_METHODS,
} from '../src/server/reverie-adapter.js'
import {
  CAPABILITY_STATES,
  createHostDiagnosticsTracker,
  detectBuiltInVisualReplies,
} from '../src/server/host-diagnostics.js'
import {
  ALLOWED_SMART_UI_MODES,
  DEFAULT_SETTINGS,
  normalizeSettings,
} from '../src/server/settings.js'
import { buildOpenuiPromptText, registerOpenui } from '../src/server/openui.js'
import { registerDshGo } from '../src/server/dsh-go.js'
import { scopeKeyForWorkspacePath } from '../src/server/reverie-recent.js'
import {
  buildCompanionPanelData,
  buildSettingsPanelData,
  buildSettingsView,
} from '../src/server/dsh-go-views.js'
import { extractCardActions, extractCardTitle } from '../src/server/dsh-go-openui.js'
import { registerLedger } from '../src/server/ledger.js'
import { DICTS } from '../src/i18n.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const SHARED_JARGON_RE = /\b(?:PRoot|SQLite|WAL|mempipe|stderr|traceback|API Key|JSON|HTTP|502|429|payload|schema|endpoint)\b/i
const ZH_FORBIDDEN = [SHARED_JARGON_RE, /您/, /[!！～~]/, /鉴权|来源校验|堆栈|总记忆|接口异常/, /。$/]
const EN_FORBIDDEN = [SHARED_JARGON_RE, /[!~]/, /[\u4e00-\u9fff]/, /\.$/]

function makeTempHome(prefix = 'daybreak-v032-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/* ---------------------------------------------------------------- Seam 1 */

test('Seam 1 (HostBridge): url safety, composeTurnText, toActionIntent, custom & desktop bridges', async () => {
  assert.equal(isSafeExternalUrl('https://example.com/a'), true)
  assert.equal(isSafeExternalUrl('http://localhost:3000'), true)
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false)
  assert.equal(isSafeExternalUrl('data:text/html,hi'), false)
  assert.equal(isSafeExternalUrl('https://example.com/\nfoo'), false)
  assert.equal(isSafeExternalUrl(''), false)

  assert.equal(composeTurnText('Hello', null), 'Hello')
  assert.equal(composeTurnText('Hello', {}), 'Hello')
  assert.equal(composeTurnText('Apply plan', { budget: 100, mode: 'fast' }), 'Apply plan\n\nbudget: 100\nmode: fast')

  assert.deepEqual(
    toActionIntent({ type: 'continue_conversation', humanFriendlyMessage: 'Go', formState: { step: 2 } }),
    { type: 'submit_turn', text: 'Go\n\nstep: 2', formState: { step: 2 } },
  )
  assert.deepEqual(
    toActionIntent({ type: 'CopyToClipboard', params: { text: 'secret' } }),
    { type: 'copy_text', text: 'secret' },
  )
  assert.deepEqual(
    toActionIntent({ type: 'open_url', params: { url: 'https://example.com' } }),
    { type: 'open_url', url: 'https://example.com' },
  )
  assert.equal(toActionIntent({ type: 'Set', params: {} }), null)

  const seen = []
  const store = new Map()
  const custom = createCustomHostBridge({
    kind: 'standalone-test',
    submitTurn: async (text) => {
      seen.push(['submit', text])
      return { ok: true }
    },
    insertDraft: async (text) => {
      seen.push(['insert', text])
      return { ok: true }
    },
    copyText: async (text) => {
      seen.push(['copy', text])
      return true
    },
    openUrl: (url) => {
      seen.push(['open', url])
      return true
    },
    loadState: (id) => store.get(id),
    saveState: (id, st) => { store.set(id, st) },
    toast: (m) => seen.push(['toast', m]),
  })

  assert.equal(custom.kind, 'standalone-test')
  assert.deepEqual(await custom.dispatch({ type: 'submit_turn', text: 'Run' }), { ok: true })
  assert.deepEqual(await custom.dispatch({ type: 'insert_draft', text: 'Draft' }), { ok: true })
  assert.deepEqual(await custom.dispatch({ type: 'copy_text', text: 'Clip' }), { ok: true })
  assert.deepEqual(await custom.dispatch({ type: 'open_url', url: 'https://example.org' }), { ok: true })
  assert.deepEqual(await custom.dispatch({ type: 'open_url', url: 'javascript:evil()' }), {
    ok: false,
    error: 'unsafe-or-unsupported-url',
  })
  custom.saveState('c1', { x: 1 })
  assert.deepEqual(custom.loadState('c1'), { x: 1 })
  custom.toast?.('Done')
  assert.deepEqual(seen, [
    ['submit', 'Run'],
    ['insert', 'Draft'],
    ['copy', 'Clip'],
    ['open', 'https://example.org'],
    ['toast', 'Done'],
  ])

  const desktopCopied = []
  const desktop = createDshDesktopBridge({}, 'sess-1', {
    submitTurn: async (_ctx, _sid, _text) => ({ ok: false, error: 'offline' }),
    copyText: async (text) => {
      desktopCopied.push(text)
      return true
    },
    loadState: () => ({ ok: true }),
    saveState: () => {},
  })
  const fallbackRes = await desktop.dispatch({ type: 'submit_turn', text: 'retry me' }, { copyOnSubmitFailure: true })
  assert.deepEqual(fallbackRes, { ok: false, error: 'offline', fallbackCopied: true })
  assert.deepEqual(desktopCopied, ['retry me'])
})

/* ---------------------------------------------------------------- Seam 2 */

test('Seam 2 (Board Engine): pure dual-board projections, strip status, and cardId LRU registry', () => {
  const board = {
    assets: {
      _title: { type: 'text', label: 'hidden', value: 'x' },
      dsh_live_progress: { type: 'progress', label: 'Progress', value: { current: 2, total: 4 } },
      dsh_live_tasks: {
        type: 'set',
        label: 'Tasks',
        value: ['[x] Step A', '[~] Step B', '[ ] Step C', 'Plain step'],
      },
      saved_notes: { type: 'set', label: 'Notes', value: ['Keep clean'] },
      focus: { type: 'text', label: 'Current focus', value: 'Ship v0.3.2' },
    },
  }
  const proj = projectCompanionBoard(board, 'zh-CN')
  assert.equal(proj.visibleCount, 4)
  assert.equal(proj.progressValue, 50)
  assert.equal(proj.progressFraction, 0.5)
  assert.equal(proj.progressRingCaption, '2/4')
  assert.equal(proj.focusCaption, 'Ship v0.3.2')
  assert.deepEqual(proj.steps.map((s) => s.status), ['done', 'current', 'todo', 'todo'])
  assert.equal(proj.notes.length, 1)

  const strip = projectStripStatus({ sessionBoard: board, projectBoard: { assets: {} } }, 'en-US')
  assert.equal(strip.text, 'Tasks 2/4')
  assert.equal(strip.tone, 'info')
  assert.equal(strip.progress, 0.5)

  assert.match(makeCardId(1, 'Plan', 'Apply'), /^card_1_[0-9a-f]{8}$/)

  const events = []
  const reg = createCardRegistry({ maxSessions: 2, maxCardsPerSession: 2, maxActionsPerSession: 4 })
  const unsub = reg.subscribe((sid) => events.push(sid))

  const c1 = reg.recordCard('s1', {
    title: 'Card One',
    actions: [{ kind: 'copy', label: 'Copy A', text: 'aaa' }],
  })
  const c2 = reg.recordCard('s1', {
    title: 'Card Two',
    actions: [{ kind: 'insert', label: 'Insert B', text: 'bbb' }],
  })
  assert.equal(reg.listCards('s1').length, 2)
  assert.equal(reg.listCards('s1')[0].cardId, c2.cardId)
  assert.equal(reg.get('s1')[0].cardTitle, 'Card Two')
  assert.equal(reg.get('s1')[1].cardTitle, 'Card One')

  // State persistence per cardId
  reg.updateCardState('s1', c1.cardId, { slider: 42 })
  assert.deepEqual(reg.getCard('s1', c1.cardId).state, { slider: 42 })

  // Third card evicts oldest card (c1)
  reg.recordCard('s1', {
    title: 'Card Three',
    actions: [{ kind: 'copy', label: 'Copy C', text: 'ccc' }],
  })
  assert.equal(reg.listCards('s1').length, 2)
  assert.equal(reg.getCard('s1', c1.cardId), null)

  // Panel data includes cardTitle in subtitle
  const panelData = buildCompanionPanelData(
    { sessionBoard: board, projectBoard: { assets: {} }, hasWorkspace: true },
    reg.get('s1'),
    'zh-CN',
  )
  assert.equal(panelData.cardActionList[0].subtitle, 'Card Three · 复制到剪贴板')

  // Session LRU eviction (maxSessions = 2)
  reg.recordCard('s2', { title: 'S2', actions: [{ kind: 'copy', label: 'K', text: 'k' }] })
  reg.recordCard('s3', { title: 'S3', actions: [{ kind: 'copy', label: 'M', text: 'm' }] })
  assert.equal(reg.size(), 2)
  assert.equal(reg.listCards('s1').length, 0)

  // Backward-compatible set(sid, []) clears cleanly
  reg.set('s2', [])
  assert.deepEqual(reg.get('s2'), [])
  assert.ok(events.includes('s1'))
  unsub()
})

/* ---------------------------------------------------------------- Seam 3 */

test('Seam 3 (REVERIE Adapter): host-agnostic contract with zero Cordis dependency', async () => {
  const deleted = []
  const adapter = createDshReverieAdapter({
    getReverieData: async (_sid, opts) => ({
      scopeKey: opts.scopeKey || 'proj:abc',
      available: true,
      enabled: true,
      summaryText: 'Summary text',
      sections: [{ id: 'prefs', title: 'Preferences', items: ['Concise answers'] }],
      crossProjectItems: ['User prefers Chinese'],
      recentItems: [{ threadId: 't1', title: 'Recent chat' }],
      stats: { itemCount: 1, rolloutCount: 1, summaryChars: 12, lastConsolidatedAt: '2027-01-01T00:00:00Z' },
    }),
    consolidateReverie: async (_sid, opts) => ({ ok: true, scopeKey: opts.scopeKey }),
    deleteReverieSession: async (_sid, opts) => {
      deleted.push(opts)
      return { ok: true }
    },
  })

  for (const method of REVERIE_SERVICE_METHODS) {
    assert.equal(typeof adapter[method], 'function', `missing method ${method}`)
  }

  const snap = await adapter.retrieve({ scopeKey: 'proj:abc' })
  assert.equal(snap.scopeKey, 'proj:abc')
  assert.equal(snap.health.status, 'healthy')
  assert.equal(snap.recentThreads.length, 1)

  const prof = await adapter.profile({ scopeKey: 'proj:abc' })
  assert.deepEqual(prof.items, ['User prefers Chinese'])

  const health = await adapter.health({ scopeKey: 'proj:abc' })
  assert.equal(health.status, 'healthy')

  const exp = await adapter.export({ scopeKey: 'proj:abc' })
  assert.equal(exp.version, 1)
  assert.equal(exp.summaryText, 'Summary text')

  const badDel = await adapter.delete({ scopeKey: 'proj:abc', threadId: '  ' })
  assert.deepEqual(badDel, { ok: false, reason: 'thread_id_required' })

  const okDel = await adapter.delete({ scopeKey: 'proj:abc', threadId: 't1' })
  assert.deepEqual(okDel, { ok: true })
  assert.deepEqual(deleted, [{ scopeKey: 'proj:abc', threadId: 't1' }])

  assert.deepEqual(await adapter.record({ text: 'note' }), { ok: false, reason: 'unsupported' })
  assert.deepEqual(await adapter.feedback({ id: 'f1' }), { ok: false, reason: 'unsupported' })

  const assets = adapter.projectBoardAssets(snap)
  assert.equal(assets._title.value, 'REVERIE 记忆板')
})

/* ------------------------------------------- Host Capability Diagnostics */

test('Host Capability Diagnostics: AGENTS.md detection, ignores partial data() ctxInfo, 5-state tracking, copy hygiene', () => {
  const { dir, cleanup } = makeTempHome()
  try {
    assert.deepEqual(detectBuiltInVisualReplies({ dshHome: dir }), { detected: false, heading: '', checked: false })
    writeFileSync(join(dir, 'AGENTS.md'), '# Rules\nNothing special.\n', 'utf8')
    assert.deepEqual(detectBuiltInVisualReplies({ dshHome: dir }), { detected: false, heading: '', checked: true })

    writeFileSync(join(dir, 'AGENTS.md'), '# Rules\n\n## 可视化回复（dsh-ui）\nUse charts.\n', 'utf8')
    assert.equal(detectBuiltInVisualReplies({ dshHome: dir }).detected, true)

    writeFileSync(join(dir, 'AGENTS.md'), '# Rules\n\n## Visual replies (dsh-ui)\nUse charts.\n', 'utf8')
    assert.equal(detectBuiltInVisualReplies({ dshHome: dir }).detected, true)

    const tracker = createHostDiagnosticsTracker({ dshHome: dir })
    assert.ok(CAPABILITY_STATES.includes('not_tested'))

    // Partial ctxInfo from data() MUST be ignored.
    assert.equal(tracker.recordHostCaps({ protocol: 1, locale: 'zh-CN' }), false)
    assert.equal(tracker.getSnapshot({ locale: 'zh-CN' }).hostApp, '')

    // Full caps from view(scope, caps) are captured accurately.
    assert.equal(
      tracker.recordHostCaps(
        {
          protocol: 1,
          app: '2.4.0',
          locale: 'zh-CN',
          surfaces: ['panels', 'composer.strip', 'message.actions'],
          components: ['form', 'toggle', 'segmented', 'stepper', 'select', 'collapsible'],
          features: ['canvas', 'open-params'],
        },
        { bridgeVersion: '0.5.0' },
      ),
      true,
    )

    tracker.recordAttempt('panels', 'attempted')
    tracker.recordAttempt('panels', 'succeeded')
    tracker.recordAttempt('messageActions', 'failed')
    // Subsequent recordHostCaps must NOT downgrade succeeded/failed back to available.
    tracker.recordHostCaps(
      { app: '2.4.0', surfaces: ['panels', 'message.actions'], components: [], features: [] },
      { bridgeVersion: '0.5.0' },
    )

    const zhSnap = tracker.getSnapshot({ locale: 'zh-CN', reverieHealth: { status: 'healthy' }, smartUiMode: 'coexist' })
    const enSnap = tracker.getSnapshot({ locale: 'en-US', reverieHealth: { status: 'healthy' }, smartUiMode: 'coexist' })

    assert.equal(zhSnap.hostApp, '2.4.0')
    assert.equal(zhSnap.bridgeVersion, '0.5.0')
    assert.equal(zhSnap.visualRepliesDetected, true)
    assert.equal(zhSnap.capabilities.panels, 'succeeded')
    assert.equal(zhSnap.capabilities.messageActions, 'failed')
    assert.equal(zhSnap.capabilities.canvas, 'available')
    assert.equal(zhSnap.capabilities.openParams, 'available')

    for (const item of zhSnap.diagnosticItems) {
      for (const re of ZH_FORBIDDEN) {
        assert.equal(re.test(item.label), false, `zh diag label violation (${re}): ${item.label}`)
        assert.equal(re.test(item.value), false, `zh diag value violation (${re}): ${item.value}`)
      }
    }
    for (const item of enSnap.diagnosticItems) {
      for (const re of EN_FORBIDDEN) {
        assert.equal(re.test(item.label), false, `en diag label violation (${re}): ${item.label}`)
        assert.equal(re.test(item.value), false, `en diag value violation (${re}): ${item.value}`)
      }
    }
  } finally {
    cleanup()
  }
})

/* ------------------------------------------- Smart UI Coexistence Mode */

test('smartUiMode: settings normalization, openui:lang dynamic text, ledger prompts, and settings collapsible gating', async () => {
  assert.deepEqual(ALLOWED_SMART_UI_MODES, ['full', 'coexist', 'companion_only'])
  assert.equal(DEFAULT_SETTINGS.smartUiMode, 'full')
  assert.equal(normalizeSettings({ smartUiMode: 'coexist' }).smartUiMode, 'coexist')
  assert.equal(normalizeSettings({ smartUiMode: 'companion_only' }).smartUiMode, 'companion_only')
  assert.equal(normalizeSettings({ smartUiMode: 'bogus' }).smartUiMode, 'full')

  const fullText = buildOpenuiPromptText({ smartUiMode: 'full' })
  const coexistText = buildOpenuiPromptText({ smartUiMode: 'coexist' })
  const boardOnlyText = buildOpenuiPromptText({ smartUiMode: 'companion_only' })
  assert.ok(fullText.length > 100)
  assert.ok(coexistText.startsWith(fullText))
  assert.ok(coexistText.includes('Coexistence with Host Visual Replies'))
  assert.equal(boardOnlyText, '')

  // Verify registerOpenui supports late-bound setSettingsGetter and dynamic section evaluation.
  const sections = []
  let activeMode = 'full'
  const fakeCtx = {
    inject(services, cb) {
      if (services.includes('systemPrompt')) {
        cb({
          effect: (fn) => fn(),
          systemPrompt: {
            section: (def) => {
              sections.push(def)
              return () => {}
            },
          },
        })
      }
      if (services.includes('tools')) {
        cb({
          effect: (fn) => fn(),
          tools: { register: () => () => {} },
        })
      }
    },
  }
  const openuiHandle = registerOpenui(fakeCtx)
  openuiHandle.setSettingsGetter(() => ({ smartUiMode: activeMode }))
  const langSection = sections.find((s) => s.name === 'openui:lang')
  assert.equal(typeof langSection.text, 'function')
  assert.equal(langSection.text(), fullText)
  activeMode = 'coexist'
  assert.equal(langSection.text(), coexistText)
  activeMode = 'companion_only'
  assert.equal(langSection.text(), '')

  // Verify extractCardTitle picks up OpenUI Card Title cleanly.
  const sampleProgram = 'root = Col([Title("Mortgage Planner"), Button("Apply", @ToAssistant("Apply mortgage"))])'
  assert.equal(extractCardTitle(sampleProgram), 'Mortgage Planner')
  assert.equal(extractCardActions(sampleProgram).length, 1)

  // Verify buildSettingsView gates collapsible independently without downgrading v2 form.
  const formInfo = {
    form: {
      uiDensity: 'balanced',
      smartUiMode: 'coexist',
      proactiveAssist: true,
      autoSyncNativeTasks: true,
      defaultScope: 'session',
      memoryBoardEnabled: true,
      memoryRecentEnabled: true,
      memoryGlobalProfileEnabled: true,
      memoryToolsEnabled: true,
      memoryScopeMode: 'project',
      memoryBudgetTokens: 2500,
      memoryRecentBudgetTokens: 768,
      memoryRetentionDays: 30,
      memoryExtractChoice: '__follow__',
      memoryConsolidateChoice: '__follow__',
    },
    hostDiagnostics: {
      diagnosticItems: [
        { label: '宿主版本', value: '2.4.0（桥接 0.5.0）' },
        { label: '卡片共存策略', value: '与自带共存' },
      ],
    },
  }

  const v2WithCollapsible = buildSettingsView(
    { locale: 'zh-CN', components: ['form', 'toggle', 'segmented', 'stepper', 'select', 'collapsible'] },
    formInfo,
  )
  assert.equal(v2WithCollapsible.v, 2)
  const formNode = v2WithCollapsible.children.find((c) => c.type === 'form')
  assert.ok(formNode.children.some((c) => c.type === 'segmented' && c.bind === 'data.smartUiMode'))
  const collapsibleNode = v2WithCollapsible.children.find((c) => c.type === 'collapsible')
  assert.ok(collapsibleNode)
  assert.equal(collapsibleNode.label, '宿主能力诊断')
  assert.equal(collapsibleNode.expanded, false)
  assert.deepEqual(collapsibleNode.children, [{ type: 'keyValue', items: { $: 'data.diagnosticItems' } }])

  // v2 host WITHOUT collapsible MUST stay v2 (never downgrade to v1!).
  const v2WithoutCollapsible = buildSettingsView(
    { locale: 'en-US', components: ['form', 'toggle', 'segmented', 'stepper', 'select'] },
    formInfo,
  )
  assert.equal(v2WithoutCollapsible.v, 2)
  assert.equal(v2WithoutCollapsible.children.some((c) => c.type === 'collapsible'), false)

  // v1 fallback includes diagnosticItems keyValue.
  const v1View = buildSettingsView({ locale: 'en-US', components: [] }, formInfo)
  assert.equal(v1View.v, 1)
  assert.equal(v1View.children.filter((c) => c.type === 'keyValue').length, 2)

  const panelData = buildSettingsPanelData(formInfo, 'zh-CN')
  assert.equal(panelData.smartUiMode, 'coexist')
  assert.equal(panelData.diagnosticItems.length, 2)

  // Verify ledger saveSettingsPatch rejects bogus smartUiMode and reflects modes in prompts.
  const { dir, cleanup } = makeTempHome('daybreak-ledger-v032-')
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const promptSections = []
    const disposers = []
    const trackEffect = (fn) => {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return d
    }
    const ledgerCtx = {
      effect: trackEffect,
      inject(services, cb) {
        if (services.includes('systemPrompt')) {
          cb({
            effect: trackEffect,
            systemPrompt: {
              section: (def) => {
                promptSections.push(def)
                return () => {}
              },
            },
          })
        }
      },
    }
    try {
      const api = registerLedger(ledgerCtx)
      assert.equal(api.saveSettingsPatch({ smartUiMode: 'nope' }).ok, false)
      assert.equal(api.saveSettingsPatch({ smartUiMode: 'coexist' }).ok, true)
      assert.equal(api.getSettings().smartUiMode, 'coexist')
      assert.equal(typeof api.reverieService.retrieve, 'function')
      assert.equal(typeof api.getHostDiagnostics('en-US').smartUiMode, 'string')
      const panelPrompt = promptSections.find((s) => s.name === 'immersive-companion.panel')
      assert.ok(panelPrompt)
      const renderedCoexist = panelPrompt.text({ scope: { id: 'sess-prompt' } })
      assert.ok(renderedCoexist.includes('宿主自带可视化回复'))
      assert.equal(api.saveSettingsPatch({ smartUiMode: 'companion_only' }).ok, true)
      const renderedBoardOnly = panelPrompt.text({ scope: { id: 'sess-prompt' } })
      assert.ok(renderedBoardOnly.includes('仅用伴生板'))
      assert.equal(renderedBoardOnly.includes('积极调用 render_ui'), false)
    } finally {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try { disposers[i]() } catch { /* ignore */ }
      }
    }
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    cleanup()
  }

  // Verify new i18n keys exist cleanly in both zh and en with zero CJK in en.
  const newKeys = [
    'settings.smartUiMode.title',
    'settings.smartUiMode.desc',
    'settings.smartUiMode.fullTitle',
    'settings.smartUiMode.fullDesc',
    'settings.smartUiMode.coexistTitle',
    'settings.smartUiMode.coexistDesc',
    'settings.smartUiMode.companionOnlyTitle',
    'settings.smartUiMode.companionOnlyDesc',
    'settings.smartUiMode.savedNotice',
    'settings.hostDiag.title',
    'settings.hostDiag.desc',
    'settings.hostDiag.expand',
    'settings.hostDiag.collapse',
    'settings.hostDiag.empty',
  ]
  for (const k of newKeys) {
    assert.equal(typeof DICTS.zh[k], 'string', `missing zh key ${k}`)
    assert.equal(typeof DICTS.en[k], 'string', `missing en key ${k}`)
    assert.equal(/[\u4e00-\u9fff]/.test(DICTS.en[k]), false, `CJK leaked into en key ${k}: ${DICTS.en[k]}`)
  }
})

/* ------------------------------------------- Boost Round 1 Regressions */

function makeTestLedgerHarness({ dshHome, workspaces = new Map(), sessions = new Map() } = {}) {
  const routes = {}
  const promptSections = []
  const liveContexts = []
  const disposers = []
  const tools = {}
  const trackEffect = (fn) => {
    const d = fn()
    if (typeof d === 'function') disposers.push(d)
    return d
  }
  const ctx = {
    effect: trackEffect,
    workspaceRegistry: {
      get: (id) => workspaces.get(id) || null,
      list: () => [...workspaces.values()],
    },
    sessionStore: {
      get: (id) => sessions.get(id) || null,
      list: () => [...sessions.values()],
    },
    inject(services, cb) {
      if (services.includes('systemPrompt')) {
        cb({
          effect: trackEffect,
          systemPrompt: {
            section: (def) => {
              promptSections.push(def)
              return () => {}
            },
            context: (def) => {
              liveContexts.push(def)
              return () => {}
            },
          },
        })
      }
      if (services.includes('webServer')) {
        cb({
          effect: trackEffect,
          webServer: {
            register: (spec) => {
              if (spec && typeof spec === 'object' && spec.path) {
                routes[spec.path] = spec.handler
              }
              return () => {}
            },
          },
        })
      }
      if (services.includes('tools')) {
        cb({
          effect: trackEffect,
          tools: {
            register: (def) => {
              tools[def.name] = def
              return () => {}
            },
          },
        })
      }
    },
  }
  const prevDshHome = process.env.DSH_HOME
  if (dshHome) process.env.DSH_HOME = dshHome
  const api = registerLedger(ctx)
  return {
    api,
    routes,
    promptSections,
    liveContexts,
    tools,
    dispose() {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try { disposers[i]() } catch { /* ignore */ }
      }
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    },
  }
}

async function callHttpRoute(handler, method, urlPath, body = null) {
  const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8')
  const req = Readable.from(payload ? [payload] : [])
  req.method = method
  req.url = urlPath
  req.headers = {
    host: '127.0.0.1:18080',
    origin: 'http://127.0.0.1:18080',
    'content-type': 'application/json',
  }
  let status = 200
  let rawOut = ''
  const res = {
    statusCode: 200,
    writeHead(code) { this.statusCode = code },
    setHeader() {},
    end(chunk) { if (chunk !== undefined) rawOut += String(chunk) },
  }
  await handler(req, res, { remoteAddress: '127.0.0.1' })
  status = res.statusCode
  let json = null
  try { json = JSON.parse(rawOut) } catch { json = null }
  return { status, text: rawOut, json }
}

function seedScopedMemory(dshHome, scopeKey, { summary, rolloutName, rolloutBody }) {
  const base = join(
    dshHome,
    'storages',
    'immersive-companion',
    'memory',
    'next',
    'scopes',
    scopeKey,
    'memories_v2',
  )
  mkdirSync(join(base, 'rollout_summaries'), { recursive: true })
  writeFileSync(join(base, 'memory_summary.md'), summary, 'utf8')
  if (rolloutName) {
    writeFileSync(join(base, 'rollout_summaries', rolloutName), rolloutBody || '# Note\nSeeded rollout\n', 'utf8')
  }
}

async function waitForCond(pred, timeoutMs = 1500, stepMs = 10) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return Boolean(pred())
}

test('Boost R1 P0-1: multi-card render_ui actionId namespacing & 64-char cardId uniqueness', async () => {
  const panels = {}
  const tools = {}
  const openuiCtx = {
    inject(services, cb) {
      if (services.includes('systemPrompt')) {
        cb({ effect: (fn) => fn(), systemPrompt: { section: () => () => {} } })
      }
      if (services.includes('tools')) {
        cb({
          effect: (fn) => fn(),
          tools: {
            register: (def) => {
              tools[def.name] = def
              return () => {}
            },
          },
        })
      }
    },
  }
  const openuiHandle = registerOpenui(openuiCtx)
  const dshGoCtx = {
    inject(services, cb) {
      if (services.includes('dshGo')) {
        cb({
          effect: (fn) => fn(),
          dshGo: {
            bridge: '0.5.0',
            strip: () => () => {},
            panel: (id, def) => {
              panels[id] = def
              return () => {}
            },
            on: () => () => {},
            refresh: () => {},
          },
        })
      }
    },
  }
  const companionApi = {
    subscribe: () => () => {},
    getCompanionData: async () => ({ sessionBoard: { assets: {} }, projectBoard: { assets: {} } }),
    getReverieData: async () => ({ available: true, sessions: [], totalSessions: 0 }),
    getSettingsFormData: async () => ({ form: {}, settings: {} }),
    hostDiagnostics: createHostDiagnosticsTracker(),
  }
  registerDshGo(dshGoCtx, { companionApi, openuiHandle })

  const sid = 'sess-multicard-p01'
  const cardOne = 'root = Col([Title("Card One"), Button("Pick Alpha", @ToAssistant("Alpha payload"))])'
  const cardTwo = 'root = Col([Title("Card Two"), Button("Pick Beta", @ToAssistant("Beta payload"))])'
  const r1 = await tools.render_ui.execute({ program: cardOne }, { agent: { id: sid } })
  const r2 = await tools.render_ui.execute({ program: cardTwo }, { agent: { id: sid } })
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)

  const frames = []
  const disposeFeed = panels.companion.data({ sessionId: sid }, (f) => frames.push(f), { locale: 'en-US' })
  try {
    assert.equal(await waitForCond(() => frames.length >= 1), true)
    const list = frames[frames.length - 1].cardActionList
    assert.equal(list.length, 2)
    const alphaItem = list.find((item) => item.title === 'Pick Alpha')
    const betaItem = list.find((item) => item.title === 'Pick Beta')
    assert.ok(alphaItem && betaItem)
    assert.notEqual(alphaItem.action.args.actionId, betaItem.action.args.actionId)

    const dispatchedAlpha = panels.companion.actions.run_card_action(
      { sessionId: sid },
      { locale: 'en-US', value: alphaItem.action.args },
    )
    const dispatchedBeta = panels.companion.actions.run_card_action(
      { sessionId: sid },
      { locale: 'en-US', value: betaItem.action.args },
    )
    assert.deepEqual(dispatchedAlpha, { insert: 'Alpha payload' })
    assert.deepEqual(dispatchedBeta, { insert: 'Beta payload' })
  } finally {
    disposeFeed()
  }

  // Long 64-char cardIds (including two sharing the first 61 chars) must keep unique action IDs.
  const reg = createCardRegistry({ maxSessions: 4, maxCardsPerSession: 4, maxActionsPerSession: 8 })
  const longA = 'c'.repeat(61) + 'aaa'
  const longB = 'c'.repeat(61) + 'bbb'
  const ca = reg.recordCard('s-long', {
    cardId: longA,
    title: 'Long A',
    actions: [
      { id: 'act_1', kind: 'insert', label: 'A1', text: 'a1' },
      { id: 'act_2', kind: 'insert', label: 'A2', text: 'a2' },
    ],
  })
  const cb = reg.recordCard('s-long', {
    cardId: longB,
    title: 'Long B',
    actions: [
      { id: 'act_1', kind: 'insert', label: 'B1', text: 'b1' },
      { id: 'custom_long_explicit_id_1234567890_abcdefghijklmnopqrstuvwxyz', kind: 'insert', label: 'B2', text: 'b2' },
    ],
  })
  assert.equal(new Set(ca.actions.map((a) => a.id)).size, 2)
  assert.equal(new Set(cb.actions.map((a) => a.id)).size, 2)
  const flatIds = reg.get('s-long').map((a) => a.id)
  assert.equal(flatIds.length, 4)
  assert.equal(new Set(flatIds).size, 4)
  assert.ok(flatIds.every((id) => id.length <= 64))
})

test('Boost R1 P0-2, P1-1 & P2-2: real registerLedger reverieService scopeKey, health, disabled & projectBoardAssets', async () => {
  const { dir, cleanup } = makeTempHome('daybreak-r1-seam3-')
  const wsAlpha = scopeKeyForWorkspacePath('/tmp/daybreak-r1-alpha')
  const wsBeta = scopeKeyForWorkspacePath('/tmp/daybreak-r1-beta')
  const alphaSummary = [
    '# Memory Summary',
    '',
    '## Preferences',
    '- Alpha prefers crisp tables',
    '',
    '## Decisions',
    '- Alpha chose modular adapters',
  ].join('\n')
  const betaSummary = [
    '# Memory Summary',
    '',
    '## Preferences',
    '- Beta prefers short bullet summaries',
  ].join('\n')
  seedScopedMemory(dir, wsAlpha, {
    summary: alphaSummary,
    rolloutName: '2027-01-01T00-00-00-alpha111.md',
    rolloutBody: '# Alpha Session\n- Alpha rollout body',
  })
  seedScopedMemory(dir, wsBeta, {
    summary: betaSummary,
    rolloutName: '2027-01-01T00-00-00-beta2222.md',
    rolloutBody: '# Beta Session\n- Beta rollout body',
  })

  const h = makeTestLedgerHarness({ dshHome: dir })
  try {
    const snapAlpha = await h.api.reverieService.retrieve({ scopeKey: wsAlpha })
    const snapBeta = await h.api.reverieService.retrieve({ scopeKey: wsBeta })

    assert.equal(snapAlpha.scopeKey, wsAlpha)
    assert.equal(snapBeta.scopeKey, wsBeta)
    assert.ok(snapAlpha.summaryText.includes('Alpha') || snapAlpha.sections.length > 0)
    assert.ok(snapAlpha.stats.itemCount >= 1)
    assert.ok(snapAlpha.stats.rolloutCount >= 1)
    assert.ok(snapAlpha.recentThreads.length >= 1)
    assert.equal(typeof snapAlpha.recentThreads[0], 'object')
    assert.equal(snapAlpha.health.status, 'healthy')

    const expBeta = await h.api.reverieService.export({ scopeKey: wsBeta })
    assert.equal(expBeta.scopeKey, wsBeta)
    assert.ok(expBeta.stats.itemCount >= 1)
    assert.ok(expBeta.recentThreads.length >= 1)
    assert.ok(expBeta.summaryText.includes('Beta') || expBeta.sections.some((s) => JSON.stringify(s).includes('Beta')))

    // P1-1: health({ scopeKey }) reads scoped memory stats (empty legacy root).
    const healthAlpha = await h.api.reverieService.health({ scopeKey: wsAlpha })
    assert.equal(healthAlpha.status, 'healthy')
    assert.ok(healthAlpha.memoryCount >= 1)
    assert.ok(healthAlpha.lastConsolidatedAt)

    // Historical failedJobCount must not mark health degraded when real content exists and lastErrorCode is null (aligns with mempipe-runtime & settings-page).
    const ledgerSrc = readFileSync(join(REPO_ROOT, 'src', 'server', 'ledger.js'), 'utf8')
    assert.ok(
      ledgerSrc.includes('stats && (stats.lastErrorCode || (!stats.hasRealContent && Number(stats.failedJobCount) > 0))'),
      'buildCurrentReverieHealth should align failedJobCount check with mempipe-runtime and settings-page',
    )

    // P2-2: projectBoardAssets produces memory_stats and maps degraded -> amber tone.
    const healthyAssets = h.api.reverieService.projectBoardAssets(snapAlpha)
    assert.ok(healthyAssets.memory_stats)
    assert.ok(healthyAssets.memory_stats.value['记忆条数'] >= 1)
    assert.ok(healthyAssets.memory_stats.value['已归纳对话'] >= 1)
    assert.equal(healthyAssets._tone.value, 'purple')

    const degradedAssets = h.api.reverieService.projectBoardAssets({
      ...snapAlpha,
      health: { status: 'degraded', errorCode: 'QUOTA' },
    })
    assert.equal(degradedAssets._tone.value, 'amber')

    // Disabled state must surface as enabled: false & health.status === 'disabled' on BOTH retrieve() and health().
    assert.equal(h.api.saveSettingsPatch({ memoryBoardEnabled: false }).ok, true)
    const disabledHealth = await h.api.reverieService.health({ scopeKey: wsAlpha })
    const disabledSnap = await h.api.reverieService.retrieve({ scopeKey: wsAlpha })
    assert.equal(disabledHealth.status, 'disabled')
    assert.equal(disabledSnap.enabled, false)
    assert.equal(disabledSnap.health.status, 'disabled')

    // Top-level errorCode preservation in adapter normalization.
    const degradedAdapter = createDshReverieAdapter({
      getHealth: async () => ({ status: 'degraded', available: true, errorCode: 'QUOTA' }),
    })
    assert.equal((await degradedAdapter.health()).errorCode, 'QUOTA')
    const missingPyAdapter = createDshReverieAdapter({
      getHealth: async () => ({ status: 'degraded', available: false, errorCode: 'python-missing' }),
    })
    assert.equal((await missingPyAdapter.health()).errorCode, 'python-missing')
  } finally {
    h.dispose()
    cleanup()
  }
})

test('Boost R1 P1-2: HTTP PUT /settings validates smartUiMode, returns localized hostDiagnostics & SettingsPage wires locale refresh', async () => {
  const { dir, cleanup } = makeTempHome('daybreak-r1-http-')
  const h = makeTestLedgerHarness({ dshHome: dir })
  try {
    const settingsRoute = h.routes['/plugins/immersive-companion/settings']
    assert.equal(typeof settingsRoute, 'function')

    const seed = await callHttpRoute(settingsRoute, 'PUT', '/plugins/immersive-companion/settings', {
      smartUiMode: 'coexist',
    })
    assert.equal(seed.status, 200)
    assert.equal(seed.json.settings.smartUiMode, 'coexist')
    assert.ok(Array.isArray(seed.json.hostDiagnostics.diagnosticItems))

    const bogus = await callHttpRoute(settingsRoute, 'PUT', '/plugins/immersive-companion/settings', {
      smartUiMode: 'bogus',
    })
    assert.equal(bogus.status, 400)
    assert.equal(bogus.json.ok, false)
    assert.equal(bogus.json.field, 'smartUiMode')
    assert.equal(h.api.getSettings().smartUiMode, 'coexist')

    const enSave = await callHttpRoute(
      settingsRoute,
      'PUT',
      '/plugins/immersive-companion/settings?locale=en-US',
      { smartUiMode: 'companion_only' },
    )
    assert.equal(enSave.status, 200)
    assert.equal(enSave.json.settings.smartUiMode, 'companion_only')
    const modeItem = enSave.json.hostDiagnostics.diagnosticItems.find((x) => x.label === 'Card coexistence mode')
    assert.ok(modeItem)
    assert.equal(modeItem.value, 'Board only')

    // Confirm settings-page.jsx passes ?locale=, applies returned hostDiagnostics, and refreshes on locale change.
    const settingsPageSrc = readFileSync(join(REPO_ROOT, 'src', 'settings-page.jsx'), 'utf8')
    assert.ok(settingsPageSrc.includes("SETTINGS_ROUTE + '?locale=' + encodeURIComponent(localeRef.current || 'zh-CN')"))
    assert.ok(settingsPageSrc.includes('if (body.hostDiagnostics) setHostDiagnostics(body.hostDiagnostics)'))
    assert.ok(settingsPageSrc.includes('prevLocaleRef.current === locale'))
  } finally {
    h.dispose()
    cleanup()
  }
})

test('Boost R1 P1-3 & P1-5: proactiveAssist=false respects smartUiMode and companion_only pauses render_ui without retries', async () => {
  const { dir, cleanup } = makeTempHome('daybreak-r1-mode-')
  const h = makeTestLedgerHarness({ dshHome: dir })
  const openuiTools = {}
  const openuiHandle = registerOpenui({
    inject(services, cb) {
      if (services.includes('systemPrompt')) {
        cb({ effect: (fn) => fn(), systemPrompt: { section: () => () => {} } })
      }
      if (services.includes('tools')) {
        cb({
          effect: (fn) => fn(),
          tools: {
            register: (def) => {
              openuiTools[def.name] = def
              return () => {}
            },
          },
        })
      }
    },
  })
  openuiHandle.setSettingsGetter(() => h.api.getSettings())
  try {
    const panelSection = h.promptSections.find((s) => s.name === 'immersive-companion.panel')
    const liveContext = h.liveContexts.find((c) => c.name === 'immersive-companion:live')
    assert.ok(panelSection && liveContext)
    const arg = { scope: { id: 'sess-mode-1' } }

    // proactiveAssist: false + full keeps legacy markers suppressed.
    assert.equal(h.api.saveSettingsPatch({ proactiveAssist: false, smartUiMode: 'full' }).ok, true)
    assert.equal(panelSection.text(arg).includes('Proactive UI rule:'), false)
    assert.equal(liveContext.text(arg).includes('默认 UI 优先'), false)

    // proactiveAssist: false + coexist emits standalone coexistence rules without legacy markers.
    assert.equal(h.api.saveSettingsPatch({ proactiveAssist: false, smartUiMode: 'coexist' }).ok, true)
    const coexistPanel = panelSection.text(arg)
    const coexistLive = liveContext.text(arg)
    assert.equal(coexistPanel.includes('Proactive UI rule:'), false)
    assert.equal(coexistLive.includes('默认 UI 优先'), false)
    assert.ok(coexistPanel.includes('宿主自带可视化回复'))
    assert.ok(coexistLive.includes('共存'))

    // proactiveAssist: false + companion_only omits render_ui ownership line, emits pause rules, and short-circuits render_ui.
    assert.equal(h.api.saveSettingsPatch({ proactiveAssist: false, smartUiMode: 'companion_only' }).ok, true)
    const onlyPanel = panelSection.text(arg)
    const onlyLive = liveContext.text(arg)
    assert.equal(onlyPanel.includes('belong to render_ui'), false)
    assert.ok(onlyPanel.includes('仅用伴生板'))
    assert.ok(onlyPanel.includes('暂停'))
    assert.ok(onlyLive.includes('仅用伴生板'))
    assert.ok(onlyLive.includes('暂停'))
    assert.equal(buildOpenuiPromptText(h.api.getSettings()), '')

    const res = await openuiTools.render_ui.execute(
      { program: 'root = Col([Title("Should pause")])' },
      { agent: { id: 'sess-mode-1' } },
    )
    assert.deepEqual(res.ok, false)
    assert.equal(res.terminal, true)
    assert.equal(res.errorCount, 0)
  } finally {
    h.dispose()
    cleanup()
  }
})

test('Boost R1 P1-4 & P2-1: settings feed updates live on caps change, smartUiMode skips refresh, and 0.0.0 sentinel is filtered', async () => {
  const { dir, cleanup } = makeTempHome('daybreak-r1-diag-')
  const h = makeTestLedgerHarness({ dshHome: dir })
  const panels = {}
  const refreshes = []
  let stripDispose = null
  const dshGoCtx = {
    inject(services, cb) {
      if (services.includes('dshGo')) {
        cb({
          effect: (fn) => fn(),
          dshGo: {
            bridge: '0.5.0',
            strip: (_id, handler) => {
              stripDispose = handler
              return () => {}
            },
            panel: (id, def) => {
              panels[id] = def
              return () => {}
            },
            on: () => () => {},
            refresh: (id, scope) => refreshes.push({ id, scope }),
          },
        })
      }
    },
  }
  registerDshGo(dshGoCtx, { companionApi: h.api })

  const frames = []
  const disposeFeed = panels.settings.data({ sessionId: 's-diag' }, (f) => frames.push(f), { locale: 'en-US' })
  try {
    assert.equal(await waitForCond(() => frames.length >= 1), true)
    assert.equal(frames[0].diagnosticItems[0].value, 'Desktop or Web host')

    // Record caps with sentinel app "0.0.0" + full features -> feed must update live without displaying "0.0.0".
    const v = await panels.settings.view(
      { sessionId: 's-diag' },
      {
        protocol: 1,
        app: '0.0.0',
        locale: 'en-US',
        surfaces: ['panels', 'composer.strip'],
        components: ['form', 'toggle', 'segmented', 'stepper', 'select', 'collapsible'],
        features: ['canvas', 'open-params'],
      },
    )
    assert.equal(v.v, 2)
    assert.equal(await waitForCond(() => frames.length >= 2), true)
    const afterCaps = frames[frames.length - 1]
    assert.equal(afterCaps.diagnosticItems[0].value.includes('0.0.0'), false)
    assert.equal(afterCaps.diagnosticItems[0].value, 'DSH Go (bridge 0.5.0)')
    assert.equal(afterCaps.diagnosticItems[4].value, 'Advertised by host (native panel active)')

    // Real outcomes recorded after view/strip execution.
    const diagSnap = h.api.getHostDiagnostics('en-US')
    assert.equal(diagSnap.capabilities.panels, 'succeeded')
    assert.equal(diagSnap.capabilities.v2Views, 'succeeded')
    assert.equal(diagSnap.capabilities.collapsible, 'succeeded')
    assert.equal(diagSnap.capabilities.reverie, 'succeeded')

    if (stripDispose) {
      const stripFrames = []
      const stopStrip = await stripDispose({ sessionId: 's-diag' }, (sf) => stripFrames.push(sf), { locale: 'en-US' })
      assert.ok(stripFrames.length >= 1)
      assert.equal(h.api.getHostDiagnostics('en-US').capabilities.composerStrip, 'succeeded')
      stopStrip()
    }

    // Saving smartUiMode must trigger ZERO redundant dshGo.refresh('settings') calls.
    refreshes.length = 0
    const beforeCount = frames.length
    await panels.settings.actions.save_settings(
      { sessionId: 's-diag' },
      { locale: 'en-US', value: { smartUiMode: 'coexist' } },
    )
    assert.equal(await waitForCond(() => frames.length > beforeCount), true)
    assert.equal(refreshes.filter((r) => r.id === 'settings').length, 0)
  } finally {
    disposeFeed()
    h.dispose()
    cleanup()
  }
})

test('Boost R1 P2-3 & P2-4: deep/clean extractCardTitle, TextEncoder fallback, and invalid consolidate scopeKey rejection', async () => {
  // 5-container nested Title
  const deepProgram = 'root = Col([Card([Col([Row([Box([Title("Level 5 Title")])])])])])'
  assert.equal(extractCardTitle(deepProgram), 'Level 5 Title')

  // ListItem before Title must not hijack title
  const hijackProgram = 'root = Col([ListItem("Wrong ListItem Title"), Title("Real Card Title")])'
  assert.equal(extractCardTitle(hijackProgram), 'Real Card Title')

  // Inline Markdown stripped from card title
  const mdProgram = 'root = Col([Title("**Bold** `code` Plan")])'
  assert.equal(extractCardTitle(mdProgram), 'Bold code Plan')

  // TextEncoder-only state byte limit (Buffer temporarily undefined)
  const origBuffer = globalThis.Buffer
  globalThis.Buffer = undefined
  try {
    const regTe = createCardRegistry({ maxCardStateBytes: 24 })
    const okCard = regTe.recordCard('s-te', {
      title: 'TE Ok',
      state: { a: '1234567890' },
      actions: [{ kind: 'copy', label: 'C', text: 'c' }],
    })
    const overCard = regTe.recordCard('s-te', {
      title: 'TE Over',
      state: { a: '12345678901234567890' },
      actions: [{ kind: 'copy', label: 'D', text: 'd' }],
    })
    assert.deepEqual(okCard.state, { a: '1234567890' })
    assert.deepEqual(overCard.state, {})
  } finally {
    globalThis.Buffer = origBuffer
  }

  // P2-4: consolidateReverie rejects invalid non-empty scopeKey (string or non-string) instead of consolidating all sessions
  const { dir, cleanup } = makeTempHome('daybreak-r1-p24-')
  const h = makeTestLedgerHarness({ dshHome: dir })
  try {
    const res = await h.api.consolidateReverie('', { scopeKey: '../bad-scope' })
    assert.equal(res.ok, false)
    assert.equal(res.error, 'invalid_scope_key')
    const numRes = await h.api.consolidateReverie('', { scopeKey: 123 })
    assert.equal(numRes.ok, false)
    assert.equal(numRes.error, 'invalid_scope_key')
  } finally {
    h.dispose()
    cleanup()
  }
})
