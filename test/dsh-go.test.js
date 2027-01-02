import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildDshGoToolCard,
  CARD_MAX_BYTES,
  createCardActionHub,
  extractCardActions,
  jsonBytes,
  measureDshUiBytes,
  toolCard,
  VIEW_KEY,
} from '../src/server/dsh-go-openui.js'
import { registerOpenui, validateOpenuiProgram } from '../src/server/openui.js'
import { registerDshGo } from '../src/server/dsh-go.js'
import {
  buildCompanionPanelData,
  buildCompanionView,
  buildReverieFilterPatch,
  buildReveriePanelData,
  buildReverieSelectionPatch,
  buildReverieView,
  buildSettingsPanelData,
  buildSettingsView,
  buildStripStatusData,
  fitDataBudget,
  getCompanionViewState,
  getReverieViewState,
  MAX_DATA_BYTES,
  MAX_PATCH_BYTES,
  truncateMultiline,
} from '../src/server/dsh-go-views.js'
import { FOLLOW_MODEL_VALUE, registerLedger } from '../src/server/ledger.js'
import { configureJournalMode as configureStoreJournalMode } from '../src/ledger/store.js'
import {
  configureJournalMode as configureRecentJournalMode,
  createReverieRecent,
  scopeKeyForWorkspacePath,
} from '../src/server/reverie-recent.js'
import { createMempipeRuntime, resolvePythonBinary } from '../src/server/mempipe-runtime.js'
import { DEFAULT_SETTINGS, loadSettings, normalizeSettings, saveSettings } from '../src/server/settings.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempDirs = []
const cleanups = []

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor(predicate, timeoutMs = 2000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return Boolean(predicate())
}

after(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn()
    } catch {
      /* ignore teardown error */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Exact 162-icon whitelist from dsh-Go plugin-kit view.schema.json ($defs.icon).
const ICON_WHITELIST_162 = new Set([
  'bolt', 'star', 'sparkle', 'heart', 'flag', 'bookmark', 'pin', 'bell', 'clock', 'alarm',
  'calendar', 'todo', 'note', 'document', 'folder', 'search', 'code', 'terminal', 'globe', 'chart',
  'lightbulb', 'book', 'puzzle', 'robot', 'chat', 'mail', 'translate', 'image', 'camera', 'mic',
  'link', 'summary', 'wrench', 'bug', 'travel', 'school', 'home', 'play', 'refresh', 'archive',
  'team', 'wallet', 'palette', 'coin', 'money', 'speaker', 'read', 'copy', 'quote', 'share',
  'edit', 'write', 'save', 'paste', 'add', 'remove', 'delete', 'clear', 'fork', 'regenerate',
  'reply', 'select-text', 'qr', 'download', 'downloads', 'external', 'info', 'warning', 'check', 'done',
  'success', 'error', 'question', 'pending', 'running', 'tip', 'list', 'table', 'panel', 'sidebar',
  'menu', 'more', 'expand', 'collapse', 'file', 'folder-open', 'workspace', 'storage', 'pdf', 'zip',
  'slides', 'article', 'text', 'diff', 'gallery', 'audio', 'music', 'video', 'video-file', 'play-video',
  'pause', 'stop', 'replay', 'generate-image', 'generate-video', 'diagram', 'plugin', 'bot', 'agent', 'skill',
  'model', 'tool', 'workflow', 'goal', 'plan', 'job', 'automation', 'command', 'trajectory', 'web',
  'web-search', 'browser', 'history', 'time', 'today', 'timezone', 'schedule', 'repeat', 'reminder', 'user',
  'account', 'group', 'chats', 'mention', 'invite', 'announcement', 'reaction', 'poll', 'notification', 'send',
  'community', 'forum', 'feedback', 'wechat', 'qq', 'telegram', 'discord', 'phone', 'computer', 'cloud',
  'server', 'power', 'restart', 'retry', 'theme', 'color', 'text-size', 'pet', 'featured', 'badge',
  'favorite', 'settings',
])

const V2_FULL_CAPS = {
  locale: 'zh-CN',
  components: [
    'stack', 'row', 'grid', 'tabs', 'accordion', 'carousel', 'timeline', 'divider', 'spacer',
    'text', 'badge', 'metric', 'progress', 'steps', 'keyValue', 'list', 'table', 'chart',
    'codeBlock', 'callout', 'image', 'emptyState', 'actions', 'confirm', 'form',
    'toggle', 'segmented', 'stepper', 'select', 'textField',
  ],
}

const V1_CAPS = { locale: 'zh-CN', components: [] }

const SECTION_TYPES = new Set(['tabs', 'accordion', 'carousel', 'timeline'])
const CONTAINER_STYLE_PROPS = new Set(['card', 'padding', 'gap', 'columns', 'dividers', 'background'])
const FORBIDDEN_TOOLCARD_TYPES = new Set([
  'actions', 'confirm', 'form', 'toggle', 'select', 'segmented', 'stepper', 'textField', 'button',
])

function cpLen(str) {
  return Array.from(String(str ?? '')).length
}

/** Measure node count & max depth counting every section header as +1 node and +1 depth. */
function measureTree(view) {
  let nodes = 0
  let maxDepth = 0
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object') return
    nodes += 1
    if (depth > maxDepth) maxDepth = depth
    if (SECTION_TYPES.has(node.type) && Array.isArray(node.items)) {
      for (const item of node.items) {
        nodes += 1
        const secDepth = depth + 1
        if (secDepth > maxDepth) maxDepth = secDepth
        for (const child of item?.children || []) {
          walk(child, secDepth + 1)
        }
      }
      return
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child, depth + 1)
    }
  }
  walk(view, 1)
  return { nodes, maxDepth, bytes: jsonBytes(view) }
}

/** Walk all view nodes and verify v2 container style & action style invariants. */
function collectViewNodes(view) {
  const out = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    out.push(node)
    if (SECTION_TYPES.has(node.type) && Array.isArray(node.items)) {
      for (const item of node.items) {
        for (const child of item?.children || []) walk(child)
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child)
    }
  }
  walk(view)
  return out
}

function assertViewStyleCompliance(view, label) {
  const isV2 = view.v === 2
  for (const node of collectViewNodes(view)) {
    if (node.style && typeof node.style === 'object') {
      for (const prop of Object.keys(node.style)) {
        if (CONTAINER_STYLE_PROPS.has(prop)) {
          assert.ok(
            node.type === 'stack' || node.type === 'row',
            `${label}: container style prop "${prop}" only allowed on stack/row, found on "${node.type}"`,
          )
        }
      }
    }
    if (isV2 && node.type === 'actions' && Array.isArray(node.items)) {
      for (const item of node.items) {
        assert.notEqual(item?.style, 'primary', `${label}: v2 actions must never use style: 'primary'`)
      }
    }
    if (typeof node.icon === 'string') {
      assert.ok(ICON_WHITELIST_162.has(node.icon), `${label}: icon "${node.icon}" not in 162 whitelist`)
    }
    if (Array.isArray(node.items)) {
      for (const it of node.items) {
        if (it && typeof it.icon === 'string') {
          assert.ok(ICON_WHITELIST_162.has(it.icon), `${label}: item icon "${it.icon}" not in 162 whitelist`)
        }
      }
    }
  }
}

function hasBindingExpression(value) {
  if (value === null || value === undefined || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some((v) => hasBindingExpression(v))
  if (typeof value.$ === 'string' || typeof value.bind === 'string') return true
  return Object.values(value).some((v) => hasBindingExpression(v))
}

function assertReadOnlyToolCard(view, label) {
  assert.ok(view && typeof view === 'object' && !Array.isArray(view), `${label}: view must be object`)
  assertViewStyleCompliance(view, label)
  assert.equal(hasBindingExpression(view), false, `${label}: tool card must have zero bindings/bind`)
  assert.ok(
    measureDshUiBytes(view) <= CARD_MAX_BYTES,
    `${label}: measureDshUiBytes ${measureDshUiBytes(view)} > ${CARD_MAX_BYTES}`,
  )
  for (const node of collectViewNodes(view)) {
    assert.equal(
      FORBIDDEN_TOOLCARD_TYPES.has(node.type),
      false,
      `${label}: tool card must not contain interactive node "${node.type}"`,
    )
    assert.equal(node.action, undefined, `${label}: tool card node must not have action`)
    if (node.type === 'list' && Array.isArray(node.items)) {
      for (const it of node.items) {
        assert.equal(it?.action, undefined, `${label}: tool card list item must not have action`)
      }
    }
  }
}

/** Valid 1x1 transparent PNG inline data URI (< 120 bytes). */
const VALID_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

/** Build a lightweight mock Cordis + dshGo host for real end-to-end runtime tests. */
function createMockCordisHost({ withDshGo = true, withLlm = false, llmModels = [], workspace = null } = {}) {
  const tools = {}
  const routes = {}
  const sections = {}
  const sessionEvents = new Map()
  const sessionMap = new Map()
  const strips = new Map()
  const panels = new Map()
  const messageActions = new Map()
  const refreshes = []
  const effectDisposers = []
  const pendingInjects = new Map()

  const dshGoService = {
    strip(id, fn) {
      strips.set(id, fn)
      return () => { strips.delete(id) }
    },
    panel(id, def) {
      panels.set(id, def)
      return () => { panels.delete(id) }
    },
    on(id, fn) {
      messageActions.set(id, fn)
      return () => { messageActions.delete(id) }
    },
    refresh(panelId, scope) {
      refreshes.push({ panelId, scope })
    },
  }

  let llmService = withLlm
    ? {
        listProviders: () => [{ provider: 'deepseek', name: 'DeepSeek' }],
        listModels: async () => llmModels,
      }
    : null

  const subFactory = (extra) => ({
    ...extra,
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') effectDisposers.push(d)
      return d
    },
    on(ev, fn) {
      if (!sessionEvents.has(ev)) sessionEvents.set(ev, new Set())
      sessionEvents.get(ev).add(fn)
      return () => { sessionEvents.get(ev)?.delete(fn) }
    },
  })

  const ctx = {
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') effectDisposers.push(d)
      return d
    },
    inject(deps, cb) {
      const name = Array.isArray(deps) ? deps[0] : deps
      if (name === 'tools') {
        cb(subFactory({
          tools: {
            register(def) {
              tools[def.name] = def
              return () => { delete tools[def.name] }
            },
          },
        }))
        return
      }
      if (name === 'webServer') {
        cb(subFactory({
          webServer: {
            register(spec) {
              routes[spec.path] = spec.handler
              return () => { delete routes[spec.path] }
            },
          },
        }))
        return
      }
      if (name === 'systemPrompt') {
        cb(subFactory({
          systemPrompt: {
            section(s) {
              sections[s.name] = s
              return () => { delete sections[s.name] }
            },
          },
        }))
        return
      }
      if (name === 'sessions') {
        cb(subFactory({
          sessions: {
            get: (id) => sessionMap.get(id) || null,
            list: () => Array.from(sessionMap.values()),
          },
        }))
        return
      }
      if (name === 'workspaceRegistry' && workspace) {
        cb(subFactory({
          workspaceRegistry: {
            get: (id) => (id === workspace.id ? workspace : null),
            resolveByPath: async (p) => (p === workspace.path ? workspace : null),
            list: () => [workspace],
          },
        }))
        return
      }
      if (name === 'dshGo') {
        if (withDshGo) cb(subFactory({ dshGo: dshGoService }))
        else pendingInjects.set('dshGo', cb)
        return
      }
      if (name === 'llm') {
        if (llmService) cb(subFactory({ llm: llmService }))
        else pendingInjects.set('llm', cb)
      }
    },
  }

  return {
    ctx,
    tools,
    routes,
    sections,
    strips,
    panels,
    messageActions,
    refreshes,
    effectDisposers,
    sessionMap,
    emitSessionEvent(ev, payload) {
      for (const fn of sessionEvents.get(ev) || []) fn(payload)
    },
    attachLlm(models) {
      llmService = {
        listProviders: () => [{ provider: 'deepseek', name: 'DeepSeek' }],
        listModels: async () => models,
      }
      const cb = pendingInjects.get('llm')
      if (cb) {
        pendingInjects.delete('llm')
        cb(subFactory({ llm: llmService }))
      }
    },
    dispose() {
      for (const d of effectDisposers.splice(0).reverse()) {
        try { d() } catch { /* ignore */ }
      }
    },
    async disposeAsync() {
      for (const d of effectDisposers.splice(0).reverse()) {
        try { await d() } catch { /* ignore */ }
      }
    },
  }
}

/* ========================================================================= */
/* 1. Manifest compliance                                                    */
/* ========================================================================= */

test('dshGo manifest compliance: v1, <=16 KiB, unique IDs, 162 icon whitelist, zh/en caps, engines.dsh, wants', () => {
  assert.equal(ICON_WHITELIST_162.size, 162, 'icon whitelist must contain exact 162 icons')

  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const m = pkg.dshGo
  assert.ok(m && typeof m === 'object', 'package.json must declare dshGo')
  assert.equal(m.v, 1)
  assert.ok(Buffer.byteLength(JSON.stringify(m), 'utf8') <= 16 * 1024, 'dshGo manifest must be <= 16 KiB')
  assert.deepEqual(m.wants, ['message'])

  // Dual-gen engines.dsh range covering both 0.2.x and 0.3.x
  assert.equal(typeof pkg.engines?.dsh, 'string')
  assert.ok(pkg.engines.dsh.includes('0.2.') && pkg.engines.dsh.includes('0.3.'), 'engines.dsh must cover 0.2.x and 0.3.x')
  assert.ok(pkg.engines.dsh.includes('||'), 'engines.dsh must be dual-gen union range')

  // Bundle patch exists and matches package name
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.exports?.['./cordis.patch.yml'], './cordis.patch.yml')
  const patchYml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.ok(patchYml.includes('name: daybreak-for-dsh'))
  assert.ok(patchYml.includes('id: immersive-companion'))

  // Title & root icon checks
  assert.ok(ICON_WHITELIST_162.has(m.icon), `root icon "${m.icon}" must be in 162 whitelist`)
  assert.ok(cpLen(m.title.zh) > 0 && cpLen(m.title.zh) <= 24)
  assert.ok(cpLen(m.title.en) > 0 && cpLen(m.title.en) <= 24)

  // Globally unique IDs & icon whitelist & zh/en character caps across all surfaces
  const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/
  const seenIds = new Set()
  const checkId = (id) => {
    assert.match(id, ID_RE, `invalid id: ${id}`)
    assert.equal(seenIds.has(id), false, `duplicate id across surfaces: ${id}`)
    seenIds.add(id)
  }

  const strips = m.contributes?.['composer.strip'] || []
  assert.equal(strips.length, 1)
  for (const s of strips) {
    checkId(s.id)
    assert.ok(ICON_WHITELIST_162.has(s.icon), `strip icon "${s.icon}" must be in whitelist`)
    assert.ok(cpLen(s.text.zh) > 0 && cpLen(s.text.zh) <= 24, `strip zh > 24: ${s.text.zh}`)
    assert.ok(cpLen(s.text.en) > 0 && cpLen(s.text.en) <= 24, `strip en > 24: ${s.text.en}`)
  }

  const panels = m.contributes?.panels || []
  assert.equal(panels.length, 3)
  const panelIds = new Set()
  for (const p of panels) {
    checkId(p.id)
    panelIds.add(p.id)
    assert.ok(ICON_WHITELIST_162.has(p.icon), `panel icon "${p.icon}" must be in whitelist`)
    assert.ok(cpLen(p.title.zh) > 0 && cpLen(p.title.zh) <= 16, `panel zh > 16: ${p.title.zh}`)
    assert.ok(cpLen(p.title.en) > 0 && cpLen(p.title.en) <= 16, `panel en > 16: ${p.title.en}`)
  }
  assert.ok(panelIds.has(strips[0].panel), 'strip panel ref must match a declared panel')

  const msgActions = m.contributes?.['message.actions'] || []
  assert.equal(msgActions.length, 1)
  for (const a of msgActions) {
    checkId(a.id)
    assert.ok(ICON_WHITELIST_162.has(a.icon), `message action icon "${a.icon}" must be in whitelist`)
    assert.ok(cpLen(a.label.zh) > 0 && cpLen(a.label.zh) <= 12, `msg action zh > 12: ${a.label.zh}`)
    assert.ok(cpLen(a.label.en) > 0 && cpLen(a.label.en) <= 12, `msg action en > 12: ${a.label.en}`)
  }

  assert.deepEqual([...seenIds].sort(), ['companion', 'remember_note', 'reverie', 'settings', 'strip_status'])
})

/* ========================================================================= */
/* 2. OpenUI -> dsh-go/view transpiler                                       */
/* ========================================================================= */

test('OpenUI -> dsh-go/view transpiler: evaluates $state, @Each, expressions, and @Functions dynamically', () => {
  const program = [
    'root = Col([title, totalLine, itemsList, actBtn])',
    '$tax = 10',
    '$rows = [{ name: "Widget A", price: 20 }, { name: "Widget B", price: 35 }]',
    'totalVal = @Sum(@Each($rows, "r", r.price)) + $tax',
    'title = Title("Order Breakdown")',
    'totalLine = Text("Total: " + @Format(totalVal, "currency", 2, "USD"))',
    'itemsList = List(@Each($rows, "r", ListItem(r.name, @Format(r.price, "currency", 0, "USD"))))',
    'actBtn = Button("Confirm order", @ToAssistant("Confirm order for " + @Format(totalVal, "currency", 2, "USD")))',
  ].join('\n')

  const view = buildDshGoToolCard(program)
  assertReadOnlyToolCard(view, 'dynamic-eval')
  assert.equal(view.title, 'Order Breakdown')

  const serialized = JSON.stringify(view)
  assert.ok(serialized.includes('$65.00'), `expected evaluated currency total "$65.00" in ${serialized}`)
  assert.ok(serialized.includes('Widget A') && serialized.includes('$20'))
  assert.ok(serialized.includes('Widget B') && serialized.includes('$35'))
  assert.equal(serialized.includes('$tax'), false, 'must not leak raw $state variable names')
  assert.equal(serialized.includes('@Sum'), false, 'must not leak raw @Function calls')
  assert.equal(serialized.includes('@Each'), false, 'must not leak raw @Each calls')

  // Dynamic action text also evaluates cleanly
  const actions = extractCardActions(program)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].kind, 'insert')
  assert.equal(actions[0].text, 'Confirm order for $65.00')
})

test('OpenUI -> dsh-go/view transpiler: component mapping, read-only rules, container style rules, and image URI safety', () => {
  // Card A: layout, typography, tables, charts, lists, code, math, quote, celebration
  const programA = [
    'root = Col([t, row1, grid1, card1, tbl, chBar, chDonut, lst, cd, mBlock, mInline, qt, cel])',
    't = Title("全组件示例卡片")',
    'row1 = Row([Text("Hello <b>world</b> **bold**"), Badge("正常", "success"), Caption("补充说明"), Label("字段名")])',
    'grid1 = Grid([Card([Text("格1")]), Box([Text("格2")], { direction: "row" })], 2)',
    'card1 = Card([Markdown("第一段说明"), Divider(), Spacer()], { variant: "soft" })',
    'tbl = Table(["项目", "数值"], [["甲", 10], ["乙", 20]])',
    'chBar = Chart("bar", [{ k: "一月", v: 12 }, { k: "二月", v: 18 }], "k", ["v"])',
    'chDonut = Chart("pie", [{ k: "A", v: 60 }, { k: "B", v: 40 }], "k", ["v"])',
    'lst = List([ListItem("条目一", "描述内容")])',
    'cd = Code("const x = 1;", "js")',
    'mBlock = Math("E = mc^2")',
    'mInline = Math("a^2 + b^2 = c^2", true)',
    'qt = Quote("少即是多", "设计原则")',
    'cel = Celebration(true)',
  ].join('\n')

  // Card B: Carousel, Flashcard, Timer, Form inputs, Link, Image (inline data URI vs external URL), Svg, HtmlView, YouTube, Button
  const programB = [
    'root = Col([car, fc, tm, frm, lnk, imgOk, imgExt, svgEl, htmlEl, ytEl, btn])',
    '$name = "张三"',
    '$mode = "fast"',
    '$intensity = 70',
    '$remind = true',
    '$due = "2026-12-27"',
    '$secs = 125',
    'car = Carousel([Card([Text("轮播一")]), Card([Text("轮播二")])])',
    'fc = Flashcard([Text("正面问题")], [Text("背面答案")], "小提示")',
    'tm = Timer($secs, "专注倒计时")',
    'frm = Form([Input($name, "姓名"), Select($mode, [{ value: "fast", label: "快速" }], "模式"), Slider($intensity, 0, 100, 1, "强度", "%"), Checkbox($remind, "开启提醒"), DatePicker($due, "日期")])',
    'lnk = Link("官方文档", "https://docs.example.com/guide")',
    `imgOk = Image(${JSON.stringify(VALID_PNG_DATA_URI)}, "小图标", 1)`,
    'imgExt = Image("https://cdn.example.com/banner.png", "外链配图说明")',
    'svgEl = Svg([Circle(10, 10, 5), SvgText("架构流", 10, 20)], "0 0 100 50", 100, 50)',
    'htmlEl = HtmlView("<div>demo</div>", 160, "交互演示")',
    'ytEl = YouTube("dQw4w9WgXcQ", "演示视频")',
    'btn = Button("继续追问", @ToAssistant("请展开细节"))',
  ].join('\n')

  assert.equal(validateOpenuiProgram(programA).ok, true, 'programA must pass validateOpenuiProgram')
  assert.equal(validateOpenuiProgram(programB).ok, true, 'programB must pass validateOpenuiProgram')

  const viewA = buildDshGoToolCard(programA)
  const viewB = buildDshGoToolCard(programB)
  assertReadOnlyToolCard(viewA, 'components-A')
  assertReadOnlyToolCard(viewB, 'components-B')
  for (const [label, v] of [['A', viewA], ['B', viewB]]) {
    const stats = measureTree(v)
    assert.ok(stats.bytes <= CARD_MAX_BYTES, `${label} bytes ${stats.bytes} > ${CARD_MAX_BYTES}`)
    assert.ok(stats.nodes <= 40, `${label} nodes ${stats.nodes} > 40`)
    assert.ok(stats.maxDepth <= 6, `${label} depth ${stats.maxDepth} > 6`)
  }

  const allNodes = [...collectViewNodes(viewA), ...collectViewNodes(viewB)]
  const types = new Set(allNodes.map((n) => n.type))
  assert.ok(types.has('table'), 'Table mapped')
  assert.ok(types.has('chart'), 'Chart mapped')
  assert.ok(types.has('list'), 'List mapped')
  assert.ok(types.has('codeBlock'), 'Code/Math mapped')
  assert.ok(types.has('callout'), 'Quote/Celebration/Svg/HtmlView mapped')
  assert.ok(types.has('carousel'), 'Carousel mapped')
  assert.ok(types.has('accordion'), 'Flashcard mapped to accordion')
  assert.ok(types.has('metric'), 'Timer mapped to metric')
  assert.ok(types.has('keyValue'), 'Form inputs mapped to read-only keyValue')

  const formKv = collectViewNodes(viewB).find((n) => n.type === 'keyValue')
  assert.deepEqual(formKv?.items, [
    ['姓名', '张三'],
    ['模式', '快速'],
    ['强度', '70%'],
    ['开启提醒', '已选'],
    ['日期', '2026-12-27'],
  ], 'Form positional args map cleanly into [label, value] pairs')

  // Verify inline PNG data URI rendered as image, while external https:// image is NEVER an image node
  const imageNodes = allNodes.filter((n) => n.type === 'image')
  assert.equal(imageNodes.length, 1, 'only valid inline data:image URI becomes an image node')
  assert.equal(imageNodes[0].src, VALID_PNG_DATA_URI)

  const serialized = JSON.stringify(viewA) + '\n' + JSON.stringify(viewB)
  assert.equal(serialized.includes('<b>'), false, 'HTML tags stripped from Text')
  assert.ok(serialized.includes('**bold**'), 'inline markdown preserved')
  assert.equal(serialized.includes('https://cdn.example.com/banner.png'), false, 'external image URL must not leak')
  assert.ok(serialized.includes('外链配图说明'), 'external image degrades to alt text')
  assert.ok(serialized.includes('官方文档 (docs.example.com)'), 'Link renders plain label + host')
  assert.ok(serialized.includes('02:05'), 'Timer formats seconds as MM:SS')
  assert.ok(serialized.includes('架构流'), 'SvgText renders label in Svg callout')
  const hintNodesB = collectViewNodes(viewB).filter(
    (n) => n.type === 'text' && typeof n.text === 'string' && n.text.includes('伴生板'),
  )
  assert.equal(hintNodesB.length, 1, 'Pass 1 must emit exactly 1 Companion action hint (never duplicated)')

  // Non-finite chart values -> null cleanly; oversized data-URI image (> 4 KiB) falls back to alt text
  const hugeDataUri = 'data:image/png;base64,' + 'A'.repeat(5000)
  const edgeProg = [
    'root = Col([imgBig, chBad, fc1])',
    `imgBig = Image(${JSON.stringify(hugeDataUri)}, "超大内联图")`,
    'chBad = Chart("line", [{ x: "A", y: 10 }, { x: "B", y: "NaN" }], "x", ["y"])',
    'fc1 = Flashcard(Text("Q"), Text("A"))',
  ].join('\n')
  const edgeView = buildDshGoToolCard(edgeProg)
  assertReadOnlyToolCard(edgeView, 'edge-components')
  const edgeNodes = collectViewNodes(edgeView)
  assert.equal(edgeNodes.filter((n) => n.type === 'image').length, 0, 'oversized data URI must not emit image node')
  assert.ok(JSON.stringify(edgeView).includes('超大内联图'))
  const chartNode = edgeNodes.find((n) => n.type === 'chart')
  assert.ok(chartNode && chartNode.kind === 'line')
  assert.deepEqual(chartNode.series[0].values, [10, null], 'non-finite chart points become null')
  assert.ok(edgeNodes.some((n) => n.type === 'accordion'), 'Flashcard maps to accordion')
})

test('OpenUI -> dsh-go/view transpiler: 3-pass budget trimming on >20KB & deep programs, ok:false -> {}, malformed zero-throw', () => {
  // 1. Oversized >20 KB program with many cards, large table, long code blocks, and button
  const bigRows = Array.from({ length: 60 }, (_, i) => `["Row ${i + 1} label", ${i * 10}, "Detail text ${'x'.repeat(160)}"]`).join(', ')
  const manyParas = Array.from({ length: 30 }, (_, i) => `p${i} = Card([Text("Paragraph ${i + 1}: ${'long description '.repeat(30)}")])`)
  const pNames = Array.from({ length: 30 }, (_, i) => `p${i}`).join(', ')
  const hugeProgram = [
    `root = Col([t, bigTbl, ${pNames}, act])`,
    't = Title("Large Analysis Report")',
    `bigTbl = Table(["Item", "Score", "Notes"], [${bigRows}])`,
    ...manyParas,
    'act = Button("Ask follow-up", @ToAssistant("Summarize top 3 rows"))',
  ].join('\n')
  assert.ok(Buffer.byteLength(hugeProgram, 'utf8') > 20 * 1024, 'fixture program must exceed 20 KiB')

  const trimmed = buildDshGoToolCard(hugeProgram)
  assertReadOnlyToolCard(trimmed, 'huge-trimmed')
  const trimStats = measureTree(trimmed)
  assert.ok(trimStats.bytes <= CARD_MAX_BYTES, `trimmed bytes ${trimStats.bytes} > ${CARD_MAX_BYTES}`)
  assert.ok(trimStats.nodes <= 40, `trimmed nodes ${trimStats.nodes} > 40`)
  assert.ok(trimStats.maxDepth <= 6, `trimmed depth ${trimStats.maxDepth} > 6`)
  const trimJson = JSON.stringify(trimmed)
  assert.ok(trimJson.includes('Content summarized for compact view'), 'Pass 2 preserves truncation note')
  const trimHintNodes = collectViewNodes(trimmed).filter(
    (n) => n.type === 'text' && typeof n.text === 'string' && n.text.includes('Open Companion → Card Actions'),
  )
  assert.equal(trimHintNodes.length, 1, 'Pass 2 must preserve exactly 1 action hint')

  // 2. Deeply nested program (10 levels deep) + Carousel section header counting
  const deepProg = [
    'root = Col([c1])',
    'c1 = Card([c2])',
    'c2 = Card([c3])',
    'c3 = Card([c4])',
    'c4 = Card([c5])',
    'c5 = Card([c6])',
    'c6 = Card([c7])',
    'c7 = Card([c8])',
    'c8 = Card([Carousel([Card([Text("Deep slide 1")]), Card([Text("Deep slide 2")])])])',
  ].join('\n')
  const deepView = buildDshGoToolCard(deepProg)
  assertReadOnlyToolCard(deepView, 'deep-nested')
  const deepStats = measureTree(deepView)
  assert.ok(deepStats.maxDepth <= 6, `deep view depth ${deepStats.maxDepth} > 6`)
  assert.ok(deepStats.nodes <= 40, `deep view nodes ${deepStats.nodes} > 40`)
  assert.ok(deepStats.bytes <= CARD_MAX_BYTES)

  // 3. render_ui presentationMeta contract: ok: false -> {}, ok: true -> { 'dsh-go/view': ... }, malformed -> {} zero-throw
  const host = createMockCordisHost({ withDshGo: false })
  registerOpenui(host.ctx)
  const renderTool = host.tools.render_ui
  assert.ok(renderTool && typeof renderTool.output?.presentationMeta === 'function')

  const validProg = 'root = Col([Title("Quick Card"), Text("All good")])'
  assert.deepEqual(renderTool.output.presentationMeta({ program: validProg }, { ok: false, repair: 'fix' }), {})
  assert.deepEqual(renderTool.output.presentationMeta({ program: validProg }, null), {})

  const okMeta = renderTool.output.presentationMeta({ program: validProg }, { ok: true })
  assert.ok(okMeta && okMeta[VIEW_KEY], 'ok: true produces dsh-go/view')
  assert.ok(jsonBytes(okMeta[VIEW_KEY]) <= CARD_MAX_BYTES)
  assertReadOnlyToolCard(okMeta[VIEW_KEY], 'presentationMeta-ok')

  // Malformed / null / garbage inputs never throw
  for (const bad of [null, undefined, '', '   ', 'not valid {{{ openui', 'root = Unknown(((']) {
    assert.doesNotThrow(() => buildDshGoToolCard(bad))
    assert.deepEqual(renderTool.output.presentationMeta({ program: bad }, { ok: true }), {})
  }
})

test('cardActionHub: extracts @ToAssistant, strict https no-cred links, CopyToClipboard; enforces 8-action cap, 64-session LRU, and session/disposed cleanup', async () => {
  const prog = [
    'root = Col([b1, b2, b3, b4, b5, b6, l1, l2, l3, l4])',
    'b1 = Button("Send 1", @ToAssistant("Prompt one"))',
    'b2 = Button("Send dup", @ToAssistant("Prompt one"))',
    'b3 = Button("Copy code", @CopyToClipboard("npm test"))',
    'b4 = Button("Open https", @OpenUrl("https://docs.example.com/a"))',
    'b5 = Button("Bad http", @OpenUrl("http://insecure.example.com/a"))',
    'b6 = Button("Bad cred", @OpenUrl("https://user:secret@docs.example.com/a"))',
    'l1 = Link("Safe link", "https://example.org/docs")',
    'l2 = Link("Bad js", "javascript:alert(1)")',
    'l3 = Link("Bad file", "file:///etc/passwd")',
    'l4 = Link("Bad cred link", "https://token@example.org/private")',
  ].join('\n')

  const extracted = extractCardActions(prog)
  assert.equal(extracted.length, 4, `expected 4 unique safe actions, got ${JSON.stringify(extracted)}`)
  assert.deepEqual(
    extracted.map((a) => ({ kind: a.kind, text: a.text, url: a.url })),
    [
      { kind: 'insert', text: 'Prompt one', url: undefined },
      { kind: 'copy', text: 'npm test', url: undefined },
      { kind: 'link', text: undefined, url: 'https://docs.example.com/a' },
      { kind: 'link', text: undefined, url: 'https://example.org/docs' },
    ],
  )

  // 8-action cap + 1500-char text cap + 64-session LRU
  const hub = createCardActionHub({ maxSessions: 64, maxActionsPerSession: 8, maxTextChars: 1500 })
  const tenActions = Array.from({ length: 12 }, (_, i) => ({
    kind: 'insert',
    label: `Act ${i}`,
    text: i === 0 ? 'X'.repeat(2000) : `Text ${i}`,
  }))
  const stored = hub.set('s-1', tenActions)
  assert.equal(stored.length, 8, 'caps actions at 8 per session')
  assert.equal(stored[0].text.length, 1500, 'caps action text at 1500 chars')

  for (let i = 2; i <= 64; i++) {
    hub.set(`s-${i}`, [{ kind: 'copy', label: `C${i}`, text: `copy-${i}` }])
  }
  assert.equal(hub.size(), 64)
  // Touch s-1 so s-2 becomes LRU oldest
  assert.equal(hub.get('s-1').length, 8)
  hub.set('s-65', [{ kind: 'copy', label: 'C65', text: 'copy-65' }])
  assert.equal(hub.size(), 64)
  assert.equal(hub.get('s-1').length, 8, 'recently accessed s-1 survives LRU eviction')
  assert.deepEqual(hub.get('s-2'), [], 'least-recently-used s-2 is evicted')

  // Real plugin apply + session/disposed clears cardActionHub for disposed session
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-disp-')
  process.env.DSH_HOME = dshHome
  const host = createMockCordisHost({ withDshGo: true })
  try {
    const openuiHandle = registerOpenui(host.ctx)
    const companionApi = registerLedger(host.ctx, {
      onSessionDisposed: (sid) => openuiHandle.clearSession(sid),
    })
    registerDshGo(host.ctx, { companionApi, openuiHandle })

    const execRes = await host.tools.render_ui.execute(
      { program: 'root = Col([Button("Follow up", @ToAssistant("Tell me more"))])' },
      { agent: { id: 'sess-disp-1' } },
    )
    assert.equal(execRes.ok, true)
    assert.equal(openuiHandle.getCardActions('sess-disp-1').length, 1)

    host.emitSessionEvent('session/disposed', { id: 'sess-disp-1' })
    assert.deepEqual(openuiHandle.getCardActions('sess-disp-1'), [], 'session/disposed clears cardActionHub')
  } finally {
    host.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

/* ========================================================================= */
/* 3. ctx.dshGo runtime & protocol                                           */
/* ========================================================================= */

test('lib/index.js top-level inject omits dshGo and host without dshGo boots cleanly', async () => {
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-nohost-')
  process.env.DSH_HOME = dshHome
  const built = await import('../lib/index.js')
  assert.equal(built.name, 'immersive')
  assert.ok(Array.isArray(built.inject), 'inject export must be an array')
  assert.equal(built.inject.includes('dshGo'), false, 'top-level inject must NOT include dshGo')
  assert.equal(built.inject.includes('dshGo?'), false, 'top-level inject must NOT include dshGo?')

  const host = createMockCordisHost({ withDshGo: false })
  try {
    assert.doesNotThrow(() => built.apply(host.ctx))
    assert.ok(host.tools.render_ui, 'render_ui registers even when dshGo is absent')
    assert.ok(host.tools.immersive_state, 'ledger tools register even when dshGo is absent')
    assert.equal(host.panels.size, 0, 'no dshGo panels registered without dshGo service')
  } finally {
    host.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('strip_status: live updates, <=24 Unicode codepoints truncation, and unsubscribe stops all future emit', async () => {
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-strip-')
  process.env.DSH_HOME = dshHome
  const host = createMockCordisHost({ withDshGo: true })
  try {
    const openuiHandle = registerOpenui(host.ctx)
    const companionApi = registerLedger(host.ctx)
    registerDshGo(host.ctx, { companionApi, openuiHandle })

    const stripFn = host.strips.get('strip_status')
    assert.equal(typeof stripFn, 'function')

    const emitted = []
    const unsub = await stripFn(
      { sessionId: 'sess-strip-1' },
      (payload) => emitted.push(payload),
      { locale: 'zh-CN' },
    )
    assert.equal(emitted.length, 1, 'emits initial strip frame')
    assert.ok(cpLen(emitted[0].text) <= 24)
    assert.ok(ICON_WHITELIST_162.has(emitted[0].icon))

    // Mutate ledger with progress -> triggers debounced live emit
    await host.tools.immersive_state.execute(
      {
        op: 'set',
        key: 'dsh_live_progress',
        type: 'progress',
        label: '当前任务',
        value: { current: 2, total: 5 },
        opId: 'op-strip-prog',
      },
      { agent: { id: 'sess-strip-1' } },
    )
    await new Promise((r) => setTimeout(r, 250))
    assert.ok(emitted.length >= 2, 'ledger mutation triggers live strip update')
    const latest = emitted[emitted.length - 1]
    assert.ok(latest.text.includes('2/5'), `expected 2/5 in ${latest.text}`)
    assert.ok(cpLen(latest.text) <= 24)

    // Unsubscribe stops ALL future emissions even when ledger mutates again
    unsub()
    const countAfterUnsub = emitted.length
    await host.tools.immersive_state.execute(
      {
        op: 'set',
        key: 'dsh_live_progress',
        type: 'progress',
        label: '当前任务',
        value: { current: 5, total: 5 },
        opId: 'op-strip-prog-2',
      },
      { agent: { id: 'sess-strip-1' } },
    )
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(emitted.length, countAfterUnsub, 'unsubscribe must stop all future strip emit calls')

    // Direct truncation test with multi-byte Unicode codepoints (emoji + CJK)
    const longStrip = buildStripStatusData(
      {
        sessionBoard: { assets: { dsh_live_progress: { type: 'progress', value: { current: 1234567890, total: 9876543210 } } } },
        projectBoard: null,
      },
      'zh-CN',
    )
    assert.ok(cpLen(longStrip.text) <= 24, `strip text must be <= 24 codepoints, got ${cpLen(longStrip.text)}: ${longStrip.text}`)
  } finally {
    host.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('companion panel: dual board (session + project) + card actions (insert/copy/link), v2 & v1 fallback, budgets', async () => {
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-comp-')
  const wsDir = makeTempDir('ic-dshgo-ws-')
  process.env.DSH_HOME = dshHome
  const workspace = { id: 'ws-alpha', title: 'Alpha Project', path: wsDir }
  const host = createMockCordisHost({ withDshGo: true, workspace })
  host.sessionMap.set('sess-comp-1', { id: 'sess-comp-1', cwd: wsDir, header: { cwd: wsDir } })

  try {
    const openuiHandle = registerOpenui(host.ctx)
    const companionApi = registerLedger(host.ctx)
    registerDshGo(host.ctx, { companionApi, openuiHandle })

    // Populate session board + project board + card actions
    await host.tools.immersive_state.execute(
      {
        op: 'set',
        key: 'dsh_live_progress',
        type: 'progress',
        label: '任务进度',
        value: { current: 3, total: 4 },
        opId: 'op-comp-1',
      },
      { agent: { id: 'sess-comp-1' } },
    )
    await host.tools.immersive_state.execute(
      {
        op: 'set',
        key: 'dsh_live_tasks',
        type: 'set',
        label: '执行清单',
        value: ['[x] 整理需求', '[~] 编写测试', '[ ] 发布版本'],
        opId: 'op-comp-2',
      },
      { agent: { id: 'sess-comp-1' } },
    )
    await companionApi.appendQuickNote('sess-comp-1', '保留项目约定：接口保持向后兼容')

    const renderRes = await host.tools.render_ui.execute(
      {
        program: [
          'root = Col([b1, b2, b3])',
          'b1 = Button("继续优化", @ToAssistant("请优化这部分"))',
          'b2 = Button("复制命令", @CopyToClipboard("npm run build"))',
          'b3 = Button("打开文档", @OpenUrl("https://docs.example.com/start"))',
        ].join('\n'),
      },
      { agent: { id: 'sess-comp-1' } },
    )
    assert.equal(renderRes.ok, true)

    const panel = host.panels.get('companion')
    assert.ok(panel)

    // v2 view + style/budget checks (zh & en)
    for (const locale of ['zh-CN', 'en-US']) {
      const capsV2 = { ...V2_FULL_CAPS, locale }
      const v2 = await panel.view({ sessionId: 'sess-comp-1' }, capsV2)
      assert.equal(v2.v, 2)
      assertViewStyleCompliance(v2, `companion-v2-${locale}`)
      const m = measureTree(v2)
      assert.ok(m.bytes <= 28 * 1024, `companion view bytes ${m.bytes} > 28 KiB`)
      assert.ok(m.nodes <= 110, `companion view nodes ${m.nodes} > 110`)
      assert.ok(m.maxDepth <= 7, `companion view depth ${m.maxDepth} > 7`)

      const v1 = await panel.view({ sessionId: 'sess-comp-1' }, { ...V1_CAPS, locale })
      assert.equal(v1.v, 1)
      assertViewStyleCompliance(v1, `companion-v1-${locale}`)
    }

    // Data feed emits both session + project boards + card actions <= 28 KiB (sync cancel + async initial frame)
    const frames = []
    const unsub = panel.data({ sessionId: 'sess-comp-1' }, (d) => frames.push(d), { locale: 'zh-CN' })
    assert.equal(typeof unsub, 'function', 'companion.data must return cancel synchronously')
    try {
      assert.equal(await waitFor(() => frames.length >= 1), true, 'initial companion data frame must arrive')
      assert.equal(frames.length, 1)
      const data = frames[0]
      assert.ok(jsonBytes(data) <= 28 * 1024)
      assert.equal(data.sessionProgressValue, 75)
      assert.equal(data.sessionSteps.length, 3)
      assert.ok(data.sessionNotes.some((n) => n.title.includes('向后兼容')))
      assert.ok(data.projectNotes.some((n) => n.title.includes('向后兼容')), 'project board shares saved_notes')
      assert.equal(data.cardActionList.length, 3)

      // Test run_card_action for insert, copy, link, and expired action
      const insertEff = panel.actions.run_card_action(
        { sessionId: 'sess-comp-1' },
        { locale: 'zh-CN', value: { actionId: data.cardActionList[0].action.args.actionId } },
      )
      assert.deepEqual(insertEff, { insert: '请优化这部分' })

      const copyEff = panel.actions.run_card_action(
        { sessionId: 'sess-comp-1' },
        { locale: 'zh-CN', value: { actionId: data.cardActionList[1].action.args.actionId } },
      )
      assert.ok(Array.isArray(copyEff) && copyEff[0].type === 'copy' && copyEff[0].text === 'npm run build')
      assert.ok(copyEff[1].type === 'toast' && cpLen(copyEff[1].text) <= 40)

      const linkEff = panel.actions.run_card_action(
        { sessionId: 'sess-comp-1' },
        { locale: 'zh-CN', value: { actionId: data.cardActionList[2].action.args.actionId } },
      )
      assert.deepEqual(linkEff, { link: 'https://docs.example.com/start' })

      const expiredEff = panel.actions.run_card_action(
        { sessionId: 'sess-comp-1' },
        { locale: 'en-US', value: { actionId: 'missing-id' } },
      )
      assert.ok(expiredEff && typeof expiredEff.toast === 'string' && cpLen(expiredEff.toast) <= 40)

      assert.deepEqual(panel.actions.open_reverie(), { open: 'panel:reverie' })
    } finally {
      unsub()
    }
  } finally {
    host.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('reverie panel: overview, cross-project, filter patch-only, deferred consolidate & confirm_delete abort safety, recent L1, consent dismiss, python-missing, v1 fallback', async () => {
  // 1. Test against controlled companionApi stub for exact deferred abort safety + delete completion + python-missing
  let deleteResolve = null
  let deleteCompleted = false
  let deleteCallCount = 0
  let consolidateCallCount = 0
  let upgradeConsentValue = null
  let currentSessions = [
    { threadId: 'thr-alpha', scopeKey: 'ws_1111111111111111', title: '架构决策讨论', subtitle: '采用模块化设计', detail: '详细记录：模块拆分与接口约定', updatedAt: '2026-12-27T10:00:00Z' },
    { threadId: 'thr-beta', scopeKey: 'ws_1111111111111111', title: '字体排版方案', subtitle: '使用简洁衬线体', detail: '详细记录：正文与标题字号比例', updatedAt: '2026-12-26T10:00:00Z' },
  ]
  let pendingUpgrade = true
  let pythonMissingMode = false

  const stubCompanionApi = {
    subscribe: () => () => {},
    getCompanionData: async () => ({ sessionBoard: { assets: {} }, projectBoard: null }),
    getSettingsFormData: async () => ({ form: {}, extractModelOptions: [], consolidateModelOptions: [] }),
    saveSettingsPatch: () => ({ ok: true }),
    appendQuickNote: async () => ({ ok: true }),
    getReverieData: async (_sid, { query = '', selectedThreadId = '' } = {}) => {
      if (pythonMissingMode) {
        return { available: false, unavailableReason: 'python-missing', memoryEnabled: true, overview: {}, sessions: [], recentItems: [] }
      }
      const q = String(query || '').trim().toLowerCase()
      const filtered = q ? currentSessions.filter((s) => (s.title + ' ' + s.detail).toLowerCase().includes(q)) : currentSessions
      const sel = selectedThreadId ? filtered.find((s) => s.threadId === selectedThreadId) || null : null
      return {
        available: true,
        unavailableReason: null,
        memoryEnabled: true,
        scopeKey: 'ws_1111111111111111',
        scopeName: 'Daybreak',
        pendingUpgradeConfirm: pendingUpgrade,
        memoryRecentEnabled: true,
        overview: {
          summaryText: '保持界面清爽、优先渐进式交互卡片',
          sections: [{ title: '偏好', items: ['回答简洁直接'] }],
          itemCount: 5,
          rolloutCount: currentSessions.length,
          lastUpdatedAt: '2026-12-27T11:00:00Z',
        },
        crossProjectItems: ['偏好中文说明与清晰分步'],
        query,
        sessions: filtered,
        selectedSession: sel,
        recentCount: 2,
        recentItems: ['刚完成移动端面板适配', '保留旧版数据目录'],
      }
    },
    consolidateReverie: async () => {
      consolidateCallCount += 1
      return { ok: true, status: 'updated' }
    },
    deleteReverieSession: async (_sid, { threadId }) => {
      deleteCallCount += 1
      await new Promise((r) => { deleteResolve = r })
      currentSessions = currentSessions.filter((s) => s.threadId !== threadId)
      deleteCompleted = true
      return { ok: true }
    },
    dismissUpgradeConfirm: (enabled) => {
      upgradeConsentValue = enabled
      pendingUpgrade = false
      return { ok: true }
    },
  }

  const host = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(host.ctx, { companionApi: stubCompanionApi })
    const panel = host.panels.get('reverie')
    assert.ok(panel)

    // v2 & v1 views in zh & en (including upgrade consent banner + budgets)
    for (const locale of ['zh-CN', 'en-US']) {
      const v2 = await panel.view({ sessionId: 's1' }, { ...V2_FULL_CAPS, locale })
      assert.equal(v2.v, 2)
      assertViewStyleCompliance(v2, `reverie-v2-${locale}`)
      const stats = measureTree(v2)
      assert.ok(stats.bytes <= 28 * 1024 && stats.nodes <= 110 && stats.maxDepth <= 7)

      const v1 = await panel.view({ sessionId: 's1' }, { ...V1_CAPS, locale })
      assert.equal(v1.v, 1)
      assertViewStyleCompliance(v1, `reverie-v1-${locale}`)
    }

    // filter (onChange) MUST return ONLY { patch }, NEVER toast or any other effect!
    const filterRes = await panel.actions.filter({ sessionId: 's1' }, { locale: 'zh-CN', value: '排版' })
    assert.deepEqual(Object.keys(filterRes), ['patch'], 'onChange filter must return ONLY { patch }')
    assert.equal(filterRes.toast, undefined)
    assert.equal(filterRes.patch.sessionList.length, 1)
    assert.ok(filterRes.patch.sessionList[0].title.includes('字体排版'))

    // Clear filter & select a session
    await panel.actions.filter({ sessionId: 's1' }, { locale: 'zh-CN', value: '' })
    const selRes = await panel.actions.select_session(
      { sessionId: 's1' },
      { locale: 'zh-CN', value: { threadId: 'thr-alpha', scopeKey: 'ws_1111111111111111' } },
    )
    assert.deepEqual(Object.keys(selRes), ['patch'])
    assert.ok(selRes.patch.selectedTitle.includes('架构决策'))

    // Deferred consolidate: pending.label <= 16 codepoints in zh & en, deferred-allowed effects ONLY (patch/toast)
    for (const locale of ['zh-CN', 'en-US']) {
      const def = panel.actions.consolidate({ sessionId: 's1' }, { locale })
      assert.ok(def && def.pending && typeof def.result === 'function')
      assert.ok(cpLen(def.pending.label) > 0 && cpLen(def.pending.label) <= 16, `pending.label > 16: ${def.pending.label}`)
      assert.ok(def.pending.timeoutMs >= 1000 && def.pending.timeoutMs <= 60_000)

      const ac = new AbortController()
      const effects = await def.result(ac.signal)
      assert.ok(Array.isArray(effects) && effects.length > 0)
      for (const eff of effects) {
        assert.ok(eff.type === 'patch' || eff.type === 'toast', `deferred effect must be patch/toast only, got ${eff.type}`)
        if (eff.type === 'toast') assert.ok(cpLen(eff.text) <= 40)
      }

      // Pre-aborted signal returns [] cleanly without executing consolidate
      const prevCount = consolidateCallCount
      const aborted = new AbortController()
      aborted.abort()
      assert.deepEqual(await def.result(aborted.signal), [])
      assert.equal(consolidateCallCount, prevCount)
    }

    // confirm_delete with confirmed: false clears selection immediately
    const cancelDel = await panel.actions.confirm_delete({ sessionId: 's1' }, { locale: 'zh-CN', value: { confirmed: false } })
    assert.deepEqual(Object.keys(cancelDel), ['patch'])

    // Re-select and test deferred confirm_delete abort safety: aborting mid-flight does NOT kill delete!
    await panel.actions.select_session(
      { sessionId: 's1' },
      { locale: 'zh-CN', value: { threadId: 'thr-alpha', scopeKey: 'ws_1111111111111111' } },
    )
    const delDefZh = await panel.actions.confirm_delete({ sessionId: 's1' }, { locale: 'zh-CN', value: { confirmed: true } })
    assert.ok(delDefZh.pending && cpLen(delDefZh.pending.label) <= 16)
    const delDefEn = await panel.actions.confirm_delete({ sessionId: 's1' }, { locale: 'en-US', value: { confirmed: true } })
    assert.ok(delDefEn.pending && cpLen(delDefEn.pending.label) <= 16)

    const midAbort = new AbortController()
    const inFlightPromise = delDefZh.result(midAbort.signal)
    assert.equal(deleteCallCount, 1)
    midAbort.abort() // Abort while delete is in-flight!
    assert.equal(typeof deleteResolve, 'function')
    deleteResolve() // Worker completes delete normally without being killed!
    const midAbortEffects = await inFlightPromise
    assert.equal(deleteCompleted, true, 'delete worker must finish cleanly despite mid-flight signal abort')
    assert.deepEqual(midAbortEffects, [], 'aborted deferred result returns [] cleanly')
    assert.equal(currentSessions.length, 1, 'thr-alpha was removed cleanly')

    // upgrade_consent dismisses banner & returns in-band { type: 'refresh' } with zero out-of-band dshGo.refresh
    const refreshesBeforeConsent = host.refreshes.filter((r) => r.panelId === 'reverie').length
    const consentEffs = await panel.actions.upgrade_consent({ sessionId: 's1' }, { locale: 'zh-CN', value: { enabled: true } })
    assert.equal(upgradeConsentValue, true)
    assert.ok(
      Array.isArray(consentEffs) &&
        consentEffs.some((e) => e.type === 'refresh') &&
        consentEffs.some((e) => e.type === 'patch') &&
        consentEffs.some((e) => e.type === 'toast'),
      'upgrade_consent must return in-band refresh + patch + toast',
    )
    assert.equal(
      host.refreshes.filter((r) => r.panelId === 'reverie').length,
      refreshesBeforeConsent,
      'upgrade_consent must NOT call out-of-band dshGo.refresh',
    )

    // python-missing state -> calm emptyState (v2) & callout (v1)
    pythonMissingMode = true
    for (const locale of ['zh-CN', 'en-US']) {
      const missV2 = await panel.view({ sessionId: 's1' }, { ...V2_FULL_CAPS, locale })
      assert.equal(missV2.v, 2)
      assert.ok(collectViewNodes(missV2).some((n) => n.type === 'emptyState'), 'python-missing renders calm emptyState')
      assertViewStyleCompliance(missV2, `reverie-pymiss-v2-${locale}`)

      const missV1 = await panel.view({ sessionId: 's1' }, { ...V1_CAPS, locale })
      assert.equal(missV1.v, 1)
      assert.ok(collectViewNodes(missV1).some((n) => n.type === 'callout'), 'python-missing v1 renders callout')
    }
  } finally {
    host.dispose()
  }

  // 2. Real disk rollout_summaries + real reverie-recent L1 DB via companionApi.getReverieData
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-rev-disk-')
  const wsDir = makeTempDir('ic-dshgo-rev-ws-')
  process.env.DSH_HOME = dshHome
  const scopeKey = scopeKeyForWorkspacePath(wsDir)
  const storageRoot = join(dshHome, 'storages', 'immersive-companion')
  const nextRootDir = join(storageRoot, 'memory', 'next')
  const summariesDir = join(nextRootDir, 'scopes', scopeKey, 'memories_v2', 'rollout_summaries')
  mkdirSync(summariesDir, { recursive: true })
  writeFileSync(
    join(summariesDir, '2026-12-27-thr-disk-1.md'),
    'thread_id: thr-disk-1\nupdated_at: 2026-12-27T08:00:00Z\n\n# 项目里程碑\n完成原生端适配并通过测试\n',
    'utf8',
  )
  const recentStore = createReverieRecent({ nextRootDir })
  recentStore.upsertScope({ scopeKey, kind: 'workspace', rootPath: wsDir, displayName: 'RevWS' })
  recentStore.captureHumanMessage({
    scopeKey,
    sessionId: 'sess-old-turn',
    seq: 1,
    tsMs: Date.now() - 1000,
    text: '记住我们统一采用渐进式发布策略',
  })
  recentStore.close()

  const realHost = createMockCordisHost({ withDshGo: true, workspace: { id: 'ws-rev', title: 'RevWS', path: wsDir } })
  realHost.sessionMap.set('sess-rev-live', { id: 'sess-rev-live', cwd: wsDir, header: { cwd: wsDir } })
  try {
    const companionApi = registerLedger(realHost.ctx)
    const revData = await companionApi.getReverieData('sess-rev-live', { query: '里程碑' })
    assert.ok(revData.recentCount >= 1, 'reads real L1 recent turns from control.sqlite')
    if (revData.available) {
      assert.equal(revData.sessions.length, 1)
      assert.equal(revData.sessions[0].threadId, 'thr-disk-1')
    }
  } finally {
    realHost.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('settings panel: async view inlines concrete options (<=24, __follow__, never ""), retains saved model, refreshes on llm attach, preserves custom mode & .memory-key, transitions consent', async () => {
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-set-')
  process.env.DSH_HOME = dshHome

  const storageRoot = join(dshHome, 'storages', 'immersive-companion')
  mkdirSync(storageRoot, { recursive: true })
  const settingsFile = join(storageRoot, 'settings.json')
  const memoryKeyFile = join(storageRoot, '.memory-key')
  writeFileSync(memoryKeyFile, 'sk-custom-secret-keep-intact', { mode: 0o600 })

  // Pre-seed settings with custom mode, pending_upgrade_confirm, and saved model at index 28 (beyond 24 cap!)
  saveSettings(settingsFile, {
    memoryModelMode: 'custom',
    memoryCustomBaseUrl: 'https://api.custom.example/v1',
    memoryCustomExtractModel: 'custom-ext-1',
    memoryCustomConsolidateModel: 'custom-con-1',
    memoryExtractProvider: 'deepseek',
    memoryExtractModel: 'model-28',
    memoryConsolidateProvider: 'removed-prov',
    memoryConsolidateModel: 'legacy-model',
    memoryRecentEnabled: true,
    memoryRecentConsentState: 'pending_upgrade_confirm',
  })

  // Initially boot WITHOUT llm so we can verify onLlmAttached -> dshGo.refresh('settings')
  const host = createMockCordisHost({ withDshGo: true, withLlm: false })
  try {
    const openuiHandle = registerOpenui(host.ctx)
    const companionApi = registerLedger(host.ctx)
    registerDshGo(host.ctx, { companionApi, openuiHandle })

    const panel = host.panels.get('settings')
    assert.ok(panel)

    // Before llm attaches: view(scope, caps) still produces concrete non-empty options with '__follow__' & saved choices
    const preView = await panel.view({}, { ...V2_FULL_CAPS, locale: 'zh-CN' })
    assert.equal(preView.v, 2)
    assertViewStyleCompliance(preView, 'settings-pre-llm')
    const preSelects = collectViewNodes(preView).filter((n) => n.type === 'select')
    assert.equal(preSelects.length, 2)
    for (const sel of preSelects) {
      assert.ok(Array.isArray(sel.options) && sel.options.length >= 1, 'select options must be inline non-empty array')
      assert.equal(hasBindingExpression(sel.options), false, 'select options must never be bound')
      assert.equal(sel.options[0].value, FOLLOW_MODEL_VALUE)
      for (const opt of sel.options) {
        assert.notEqual(opt.value, '', 'select option value must NEVER be empty string ""')
      }
    }

    // Attach llm with 30 models -> must trigger dshGo.refresh('settings')!
    const thirtyModels = Array.from({ length: 30 }, (_, i) => ({
      id: `model-${i + 1}`,
      name: `Model ${i + 1}`,
    }))
    const refreshBefore = host.refreshes.filter((r) => r.panelId === 'settings').length
    host.attachLlm(thirtyModels)
    const refreshAfter = host.refreshes.filter((r) => r.panelId === 'settings').length
    assert.equal(refreshAfter, refreshBefore + 1, 'attaching llm must call dshGo.refresh("settings")')

    // After llm attaches: options capped at 24 AND saved models (index 28 & absent provider) retained!
    for (const locale of ['zh-CN', 'en-US']) {
      const v2 = await panel.view({}, { ...V2_FULL_CAPS, locale })
      assertViewStyleCompliance(v2, `settings-v2-${locale}`)
      const m = measureTree(v2)
      assert.ok(m.bytes <= 28 * 1024 && m.nodes <= 110 && m.maxDepth <= 7)

      const nodes = collectViewNodes(v2)
      // Zero password / secret fields
      assert.equal(
        nodes.some((n) => n.type === 'password' || /apiKey|memoryKey|secret|password/i.test(String(n.bind || ''))),
        false,
        'settings form must contain zero password/secret fields',
      )

      const selects = nodes.filter((n) => n.type === 'select')
      assert.equal(selects.length, 2)
      const [extSel, conSel] = selects
      assert.equal(extSel.options.length, 24, 'extract options capped at 24')
      assert.equal(conSel.options.length, 24, 'consolidate options capped at 24')
      assert.equal(extSel.options[0].value, FOLLOW_MODEL_VALUE)
      assert.equal(conSel.options[0].value, FOLLOW_MODEL_VALUE)
      assert.ok(
        extSel.options.some((o) => o.value === 'deepseek::model-28'),
        'saved model at catalog index 28 must be retained inside 24-item cap',
      )
      assert.ok(
        conSel.options.some((o) => o.value === 'removed-prov::legacy-model'),
        'saved model absent from catalog must be retained inside 24-item cap',
      )
      for (const opt of [...extSel.options, ...conSel.options]) {
        assert.notEqual(opt.value, '', 'option value must NEVER be ""')
      }

      // v1 fallback renders read-only keyValue summary
      const v1 = await panel.view({}, { ...V1_CAPS, locale })
      assert.equal(v1.v, 1)
      assert.ok(collectViewNodes(v1).some((n) => n.type === 'keyValue'))
      assert.equal(collectViewNodes(v1).some((n) => n.type === 'form'), false)
    }

    // Save preferences via save_settings:
    //  - preserves memoryModelMode: 'custom', custom URL/models, and .memory-key
    //  - transitions pending_upgrade_confirm -> confirmed
    //  - maps '__follow__' -> '' and 'deepseek::model-3' -> provider/model
    const saveRes = await panel.actions.save_settings(
      {},
      {
        locale: 'zh-CN',
        value: {
          values: {
            'data.uiDensity': 'rich',
            'data.proactiveAssist': false,
            'data.memoryRecentEnabled': true,
            'data.memoryGlobalProfileEnabled': false,
            'data.memoryRetentionDays': 90,
            'data.memoryExtractChoice': FOLLOW_MODEL_VALUE,
            'data.memoryConsolidateChoice': 'deepseek::model-3',
          },
        },
      },
    )
    assert.ok(Array.isArray(saveRes) && saveRes[0].type === 'patch' && saveRes[1].type === 'toast')
    assert.ok(cpLen(saveRes[1].text) <= 40)

    const persisted = loadSettings(settingsFile)
    assert.equal(persisted.uiDensity, 'rich')
    assert.equal(persisted.proactiveAssist, false)
    assert.equal(persisted.memoryGlobalProfileEnabled, false)
    assert.equal(persisted.memoryRetentionDays, 90)
    assert.equal(persisted.memoryExtractProvider, '', '__follow__ maps to empty provider')
    assert.equal(persisted.memoryExtractModel, '', '__follow__ maps to empty model')
    assert.equal(persisted.memoryConsolidateProvider, 'deepseek')
    assert.equal(persisted.memoryConsolidateModel, 'model-3')
    assert.equal(persisted.memoryRecentConsentState, 'confirmed', 'saving memoryRecentEnabled transitions consent to confirmed')
    assert.equal(persisted.memoryModelMode, 'custom', 'custom model mode preserved')
    assert.equal(persisted.memoryCustomBaseUrl, 'https://api.custom.example/v1', 'custom base URL preserved')
    assert.equal(persisted.memoryCustomExtractModel, 'custom-ext-1')
    assert.equal(persisted.memoryCustomConsolidateModel, 'custom-con-1')
    assert.equal(readFileSync(memoryKeyFile, 'utf8'), 'sk-custom-secret-keep-intact', '.memory-key untouched')

    // Invalid value rejected cleanly without corrupting settings
    const badRes = await panel.actions.save_settings(
      {},
      { locale: 'en-US', value: { uiDensity: 'invalid-density' } },
    )
    assert.ok(badRes && typeof badRes.toast === 'string' && cpLen(badRes.toast) <= 40)
    assert.equal(loadSettings(settingsFile).uiDensity, 'rich')
  } finally {
    host.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('remember_note: reads scope.message only, dual-board saved_notes capped at 20, toast <=40, degrades cleanly on empty/missing ledger', async () => {
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-note-')
  const wsDir = makeTempDir('ic-dshgo-note-ws-')
  process.env.DSH_HOME = dshHome
  const workspace = { id: 'ws-notes', title: 'Notes Project', path: wsDir }
  const host = createMockCordisHost({ withDshGo: true, workspace })
  host.sessionMap.set('sess-note-1', { id: 'sess-note-1', cwd: wsDir, header: { cwd: wsDir } })

  try {
    const openuiHandle = registerOpenui(host.ctx)
    const companionApi = registerLedger(host.ctx)
    registerDshGo(host.ctx, { companionApi, openuiHandle })

    const remember = host.messageActions.get('remember_note')
    assert.equal(typeof remember, 'function')

    // 1. Empty scope.message (even if scope.draft or event.value has text) -> does NOT save, returns calm toast <= 40
    const emptyZh = await remember(
      { sessionId: 'sess-note-1', message: '   ', draft: 'should-ignore' },
      { locale: 'zh-CN', value: { text: 'should-ignore-too' } },
    )
    assert.ok(emptyZh && typeof emptyZh.toast === 'string' && cpLen(emptyZh.toast) <= 40)
    const emptyEn = await remember({ sessionId: 'sess-note-1', message: '' }, { locale: 'en-US' })
    assert.ok(emptyEn && typeof emptyEn.toast === 'string' && cpLen(emptyEn.toast) <= 40)
    const afterEmpty = await companionApi.getCompanionData('sess-note-1')
    assert.equal(afterEmpty.sessionBoard.assets.saved_notes, undefined, 'must ignore draft/value when scope.message is blank')

    // 2. Write 25 notes -> capped at 20 on BOTH session and project boards
    for (let i = 1; i <= 25; i++) {
      const res = await remember(
        { sessionId: 'sess-note-1', message: `关键结论第 ${i} 条` },
        { locale: i % 2 === 0 ? 'en-US' : 'zh-CN' },
      )
      assert.ok(res && typeof res.toast === 'string' && cpLen(res.toast) <= 40)
    }

    const compData = await companionApi.getCompanionData('sess-note-1')
    const sessNotes = compData.sessionBoard.assets.saved_notes.value
    const projNotes = compData.projectBoard.assets.saved_notes.value
    assert.equal(sessNotes.length, 20, 'session saved_notes capped at 20')
    assert.equal(projNotes.length, 20, 'project saved_notes capped at 20')
    assert.equal(sessNotes[0], '关键结论第 25 条', 'most recent note placed first')
    assert.equal(sessNotes.includes('关键结论第 1 条'), false, 'oldest notes trimmed beyond 20')
    assert.deepEqual(projNotes, sessNotes, 'dual-board saved_notes synchronized')
  } finally {
    host.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }

  // 3. Graceful degradation when ledger is unavailable
  const hostNoLedger = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(hostNoLedger.ctx, {
      companionApi: {
        subscribe: () => () => {},
        appendQuickNote: async () => ({ ok: false, error: 'ledger-unavailable' }),
      },
    })
    const rememberFail = hostNoLedger.messageActions.get('remember_note')
    const resZh = await rememberFail({ sessionId: 's', message: 'note' }, { locale: 'zh-CN' })
    const resEn = await rememberFail({ sessionId: 's', message: 'note' }, { locale: 'en-US' })
    assert.ok(resZh && typeof resZh.toast === 'string' && cpLen(resZh.toast) <= 40)
    assert.ok(resEn && typeof resEn.toast === 'string' && cpLen(resEn.toast) <= 40)
  } finally {
    hostNoLedger.dispose()
  }
})

/* ========================================================================= */
/* 4. Android PRoot hardening                                                */
/* ========================================================================= */

test('Android PRoot hardening: configureJournalMode WAL -> DELETE fallback (store.js + reverie-recent.js), resolvePythonBinary precedence & custom spawn preservation, DEFAULT_SETTINGS', async () => {
  // 1. configureJournalMode for BOTH store.js and reverie-recent.js
  for (const [label, fn] of [
    ['store.js', configureStoreJournalMode],
    ['reverie-recent.js', configureRecentJournalMode],
  ]) {
    // 1a. Normal WAL succeeds -> no DELETE exec
    const walExecs = []
    const walDb = {
      prepare: () => ({ get: () => ({ journal_mode: 'WAL' }) }),
      exec: (sql) => walExecs.push(sql),
    }
    assert.deepEqual(fn(walDb, { busyTimeoutMs: 7000 }), { mode: 'wal', fallback: false }, `${label} normal WAL`)
    assert.deepEqual(walExecs, [], `${label} normal WAL should not exec DELETE fallback`)

    // 1b. PRAGMA journal_mode = WAL throws (PRoot shm error) -> falls back to DELETE + NORMAL + busy_timeout
    const throwExecs = []
    const throwDb = {
      prepare: () => ({ get: () => { throw new Error('SQLITE_PROTOCOL: locking protocol') } }),
      exec: (sql) => throwExecs.push(sql),
    }
    assert.deepEqual(fn(throwDb, { busyTimeoutMs: 6500 }), { mode: 'delete', fallback: true }, `${label} throw fallback`)
    assert.deepEqual(throwExecs, [
      'PRAGMA journal_mode = DELETE',
      'PRAGMA synchronous = NORMAL',
      'PRAGMA busy_timeout = 6500',
    ])

    // 1c. PRAGMA journal_mode = WAL returns non-WAL mode (e.g. 'delete' or 'memory') -> falls back cleanly
    const nonWalExecs = []
    const nonWalDb = {
      prepare: () => ({ get: () => ({ journal_mode: 'delete' }) }),
      exec: (sql) => nonWalExecs.push(sql),
    }
    assert.deepEqual(fn(nonWalDb, { busyTimeoutMs: 5000 }), { mode: 'delete', fallback: true }, `${label} non-WAL fallback`)
    assert.deepEqual(nonWalExecs, [
      'PRAGMA journal_mode = DELETE',
      'PRAGMA synchronous = NORMAL',
      'PRAGMA busy_timeout = 5000',
    ])
  }

  // 2. resolvePythonBinary precedence:
  //    custom configuredBin -> DAYBREAK_PYTHON -> PATH -> /opt/dsh-go/python/bin/python3 -> /usr/local/bin/python3 -> /usr/bin/python3 -> 'python3'
  const allValid = new Set([
    '/env/py3',
    '/path-a/python3',
    '/opt/dsh-go/python/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
  ])
  const isExec = (set) => (p) => set.has(p)

  // Custom configuredBin is preserved verbatim without probing
  assert.equal(
    resolvePythonBinary('/custom/venv/python', {
      env: { DAYBREAK_PYTHON: '/env/py3', PATH: '/path-a' },
      isExecutable: isExec(allValid),
    }),
    '/custom/venv/python',
  )

  // DAYBREAK_PYTHON wins over PATH and fallback paths
  assert.equal(
    resolvePythonBinary('python3', {
      env: { DAYBREAK_PYTHON: ' /env/py3 ', PATH: '/path-a' },
      isExecutable: isExec(allValid),
    }),
    '/env/py3',
  )

  // PATH wins when DAYBREAK_PYTHON missing/non-exec
  assert.equal(
    resolvePythonBinary('python3', {
      env: { DAYBREAK_PYTHON: '/missing/py', PATH: '/nonexec:/path-a' },
      isExecutable: isExec(allValid),
    }),
    '/path-a/python3',
  )

  // /opt/dsh-go/python/bin/python3 wins over /usr/local/bin & /usr/bin
  assert.equal(
    resolvePythonBinary('python3', {
      env: { PATH: '/empty' },
      isExecutable: isExec(new Set(['/opt/dsh-go/python/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'])),
    }),
    '/opt/dsh-go/python/bin/python3',
  )

  // /usr/local/bin/python3 wins over /usr/bin/python3
  assert.equal(
    resolvePythonBinary('python3', {
      env: { PATH: '/empty' },
      isExecutable: isExec(new Set(['/usr/local/bin/python3', '/usr/bin/python3'])),
    }),
    '/usr/local/bin/python3',
  )

  // /usr/bin/python3 fallback
  assert.equal(
    resolvePythonBinary('python3', {
      env: { PATH: '/empty' },
      isExecutable: isExec(new Set(['/usr/bin/python3'])),
    }),
    '/usr/bin/python3',
  )

  // Bare 'python3' fallback when nothing matches
  assert.equal(
    resolvePythonBinary('python3', {
      env: { PATH: '' },
      isExecutable: isExec(new Set()),
    }),
    'python3',
  )

  // createMempipeRuntime preserves custom spawnFn + pythonBin without rewriting 'python3'
  const rtDir = makeTempDir('ic-dshgo-pyrt-')
  const spawnedBins = []
  const fakeSpawn = (bin) => {
    spawnedBins.push(bin)
    const err = new Error('ENOENT')
    err.code = 'ENOENT'
    const listeners = new Map()
    const proc = {
      stdin: { write() {}, end() {}, on() {} },
      stdout: { on() {} },
      stderr: { on() {} },
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, [])
        listeners.get(ev).push(fn)
        if (ev === 'error') queueMicrotask(() => fn(err))
      },
      kill() {},
    }
    return proc
  }
  const rt = createMempipeRuntime({
    homeDir: rtDir,
    loadSettings: () => normalizeSettings({ memoryBoardEnabled: true }),
    pythonBin: 'python3',
    spawnFn: fakeSpawn,
  })
  try {
    await rt.list({ scopeKey: 'ws_1111111111111111' }).catch(() => {})
    assert.ok(spawnedBins.length >= 1)
    assert.equal(spawnedBins[0], 'python3', 'custom spawnFn must preserve raw "python3" argument')
  } finally {
    await rt.close()
  }

  // 3. DEFAULT_SETTINGS.memoryGlobalProfileEnabled === true and key parity with normalizeSettings({})
  assert.equal(DEFAULT_SETTINGS.memoryGlobalProfileEnabled, true)
  assert.deepEqual(
    Object.keys(DEFAULT_SETTINGS).sort(),
    Object.keys(normalizeSettings({})).sort(),
    'DEFAULT_SETTINGS and normalizeSettings({}) must have identical keys',
  )
})

/* ========================================================================= */
/* 5. Consumer-grade bilingual UX copy hygiene                               */
/* ========================================================================= */

test('Consumer-grade bilingual UX copy hygiene across ALL new dsh-Go zh & en strings', async () => {
  const zhStrings = []
  const enStrings = []

  const collectStringsFromObj = (obj, bucket) => {
    if (typeof obj === 'string') {
      if (obj.trim().length > 0) bucket.push(obj)
      return
    }
    if (Array.isArray(obj)) {
      for (const item of obj) collectStringsFromObj(item, bucket)
      return
    }
    if (!obj || typeof obj !== 'object') return
    for (const [k, v] of Object.entries(obj)) {
      // Skip technical identifiers, URLs, bindings, icon names, tones, style tokens, values
      if (['id', 'type', 'icon', 'tone', 'style', 'bind', '$', 'action', 'submit', 'value', 'shape', 'accent', 'kind', 'language', 'src', 'url', 'threadId', 'scopeKey', 'actionId'].includes(k)) {
        continue
      }
      collectStringsFromObj(v, bucket)
    }
  }

  // 1. package.json dshGo manifest strings
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const m = pkg.dshGo
  zhStrings.push(m.title.zh)
  enStrings.push(m.title.en)
  for (const s of m.contributes['composer.strip']) {
    zhStrings.push(s.text.zh)
    enStrings.push(s.text.en)
  }
  for (const p of m.contributes.panels) {
    zhStrings.push(p.title.zh)
    enStrings.push(p.title.en)
  }
  for (const a of m.contributes['message.actions']) {
    zhStrings.push(a.label.zh)
    enStrings.push(a.label.en)
  }

  // 2. All dsh-go-views.js outputs (zh & en, v2 & v1, empty & populated, python-missing, upgrade consent, custom model)
  for (const [locale, bucket] of [['zh-CN', zhStrings], ['en-US', enStrings]]) {
    const capsV2 = { ...V2_FULL_CAPS, locale }
    const capsV1 = { ...V1_CAPS, locale }
    for (const caps of [capsV2, capsV1]) {
      collectStringsFromObj(buildCompanionView(caps, { sessionEmpty: true, projectEmpty: true, actionsEmpty: true }), bucket)
      collectStringsFromObj(buildReverieView(caps, { available: true, pendingUpgradeConfirm: true, recentEmpty: true }), bucket)
      collectStringsFromObj(buildReverieView(caps, { available: false, unavailableReason: 'python-missing' }), bucket)
      collectStringsFromObj(buildSettingsView(caps, { customModelActive: true, extractModelOptions: [], consolidateModelOptions: [] }), bucket)
    }
    collectStringsFromObj(buildStripStatusData(null, locale), bucket)
    collectStringsFromObj(buildStripStatusData({ pendingIntents: 2 }, locale), bucket)
    collectStringsFromObj(buildStripStatusData({ sessionBoard: { assets: { a: { type: 'text', value: 'x' } } } }, locale), bucket)
    collectStringsFromObj(buildStripStatusData({ memoryEnabled: true, memoryAvailable: true, memoryStats: { itemCount: 3 } }, locale), bucket)
    collectStringsFromObj(buildStripStatusData({ sessionBoard: { assets: { dsh_live_progress: { type: 'progress', value: { current: 2, total: 3 } } } } }, locale), bucket)
    collectStringsFromObj(buildStripStatusData({ sessionBoard: { assets: { dsh_live_progress: { type: 'progress', value: { current: 3, total: 3 } } } } }, locale), bucket)
    collectStringsFromObj(buildCompanionPanelData({ hasWorkspace: false, sessionBoard: { assets: {} }, projectBoard: null }, [{ id: 'a1', kind: 'insert', label: 'Ask', text: 'hi' }, { id: 'a2', kind: 'copy', label: 'Copy', text: 'hi' }, { id: 'a3', kind: 'link', label: 'Doc', url: 'https://example.com' }], locale), bucket)
    collectStringsFromObj(buildReveriePanelData({ overview: { lastUpdatedAt: '2026-12-27T20:11:00Z' }, sessions: [{ threadId: 't-ts', title: 'Chat', updatedAt: '2026-12-27T20:11:00Z' }], recentItems: [], memoryRecentEnabled: true }, locale), bucket)
    collectStringsFromObj(buildReveriePanelData({ overview: {}, sessions: [], recentItems: [], memoryRecentEnabled: true }, locale), bucket)
    collectStringsFromObj(buildReveriePanelData({ overview: {}, totalSessions: 2, sessions: [], query: 'nonexistent', recentItems: [], memoryRecentEnabled: true }, locale), bucket)
    collectStringsFromObj(buildSettingsPanelData({ form: { uiDensity: 'balanced', defaultScope: 'session', memoryScopeMode: 'project', memoryRetentionDays: 30 } }, locale), bucket)
  }

  // 3. OpenUI transpiler notices (zh & en)
  const zhNoticeCard = buildDshGoToolCard(
    'root = Col([Title("测试"), Svg([], 10, 10), HtmlView("<p>a</p>"), YouTube("abc"), Celebration(true), Button("点我", @ToAssistant("继续"))])',
    { lang: 'zh' },
  )
  const enNoticeCard = buildDshGoToolCard(
    'root = Col([Title("Test"), Svg([], 10, 10), HtmlView("<p>a</p>"), YouTube("abc"), Celebration(true), Button("Tap", @ToAssistant("Continue"))])',
    { lang: 'en' },
  )
  collectStringsFromObj(zhNoticeCard, zhStrings)
  collectStringsFromObj(enNoticeCard, enStrings)

  // 4. Runtime dsh-go.js toasts & deferred pending labels across error/success paths (zh & en)
  const consolidateCases = [
    { ok: true, status: 'updated' },
    { ok: true, status: 'skipped', reason: 'no_changes' },
    { ok: true, status: 'skipped', reason: 'nothing_pending' },
    { ok: false, status: 'skipped', reason: 'workspace_busy' },
    { ok: false, status: 'skipped', reason: 'retry_backoff' },
    { ok: false, status: 'skipped', reason: 'cooldown_deferred' },
    { ok: false, status: 'partial', error: 'partial-capture-failure' },
    { ok: false, reason: 'delete_propagation_pending' },
    { ok: false, status: 'disabled' },
    { ok: false, error: 'QUOTA' },
    { ok: false, error: 'AUTH' },
    { ok: false, error: 'cooldown' },
    { ok: false, error: 'unknown' },
  ]
  let nextConsolidateRes = { ok: true }
  let nextDeleteRes = { ok: true }
  const copyHost = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(copyHost.ctx, {
      companionApi: {
        subscribe: () => () => {},
        getCompanionData: async () => ({ sessionBoard: { assets: {} }, projectBoard: null }),
        getReverieData: async (_sid, { selectedThreadId = '' } = {}) => {
          const visibleItem = {
            threadId: 't1',
            scopeKey: 'ws_1111111111111111',
            title: '对话记录',
            subtitle: '概要',
            detail: '详细内容',
          }
          return {
            available: true,
            overview: {},
            sessions: [visibleItem],
            selectedSession: selectedThreadId === 't1' ? visibleItem : null,
            recentItems: [],
          }
        },
        getSettingsFormData: async () => ({ form: {}, extractModelOptions: [], consolidateModelOptions: [] }),
        consolidateReverie: async () => nextConsolidateRes,
        deleteReverieSession: async () => nextDeleteRes,
        dismissUpgradeConfirm: () => ({ ok: true }),
        saveSettingsPatch: (p) => (p && p.uiDensity === 'bad' ? { ok: false } : { ok: true }),
        appendQuickNote: async (_s, t) => (t === 'fail' ? { ok: false } : { ok: true }),
      },
    })
    const rev = copyHost.panels.get('reverie')
    const comp = copyHost.panels.get('companion')
    const set = copyHost.panels.get('settings')
    const rem = copyHost.messageActions.get('remember_note')

    for (const [locale, bucket] of [['zh-CN', zhStrings], ['en-US', enStrings]]) {
      for (const c of consolidateCases) {
        nextConsolidateRes = c
        const d = rev.actions.consolidate({ sessionId: 's' }, { locale })
        bucket.push(d.pending.label)
        const effs = await d.result(new AbortController().signal)
        for (const e of effs) if (e.type === 'toast') bucket.push(e.text)
      }
      const noSel = await rev.actions.confirm_delete({ sessionId: 's' }, { locale, value: { confirmed: true } })
      if (noSel.toast) bucket.push(noSel.toast)
      // Also audit the double-tap in-progress delete toast
      let holdDeleteResolve = null
      const origDelete = nextDeleteRes
      await rev.actions.select_session({ sessionId: 's' }, { locale, value: { threadId: 't1', scopeKey: 'ws_1111111111111111' } })
      nextDeleteRes = new Promise((r) => { holdDeleteResolve = () => r({ ok: true }) })
      const firstInFlight = await rev.actions.confirm_delete({ sessionId: 's' }, { locale, value: { confirmed: true } })
      const firstPromise = firstInFlight.result(new AbortController().signal)
      const dupTap = await rev.actions.confirm_delete({ sessionId: 's' }, { locale, value: { confirmed: true } })
      if (dupTap && dupTap.toast) bucket.push(dupTap.toast)
      holdDeleteResolve()
      await firstPromise
      nextDeleteRes = origDelete
      for (const delRes of [{ ok: true }, { ok: false, incomplete: true }, { ok: false, incomplete: false, error: 'delete_failed' }]) {
        nextDeleteRes = delRes
        await rev.actions.select_session({ sessionId: 's' }, { locale, value: { threadId: 't1', scopeKey: 'ws_1111111111111111' } })
        const delDef = await rev.actions.confirm_delete({ sessionId: 's' }, { locale, value: { confirmed: true } })
        bucket.push(delDef.pending.label)
        for (const e of await delDef.result(new AbortController().signal)) if (e.type === 'toast') bucket.push(e.text)
      }
      for (const enabled of [true, false]) {
        for (const e of await rev.actions.upgrade_consent({ sessionId: 's' }, { locale, value: { enabled } })) {
          if (e.type === 'toast') bucket.push(e.text)
        }
      }
      const expAct = comp.actions.run_card_action({ sessionId: 's' }, { locale, value: { actionId: 'none' } })
      if (expAct.toast) bucket.push(expAct.toast)
      for (const e of await set.actions.save_settings({}, { locale, value: { uiDensity: 'balanced' } })) {
        if (e.type === 'toast') bucket.push(e.text)
      }
      const badSave = await set.actions.save_settings({}, { locale, value: { uiDensity: 'bad' } })
      if (badSave.toast) bucket.push(badSave.toast)
      bucket.push((await rem({ sessionId: 's', message: '' }, { locale })).toast)
      bucket.push((await rem({ sessionId: 's', message: 'ok' }, { locale })).toast)
      bucket.push((await rem({ sessionId: 's', message: 'fail' }, { locale })).toast)
    }
  } finally {
    copyHost.dispose()
  }

  assert.ok(zhStrings.length >= 40, `expected >= 40 zh strings audited, got ${zhStrings.length}`)
  assert.ok(enStrings.length >= 40, `expected >= 40 en strings audited, got ${enStrings.length}`)

  const sharedJargonRe = /\b(?:PRoot|SQLite|WAL|mempipe|stderr|traceback|API Key|JSON|HTTP|502|429|payload|schema|endpoint)\b/i
  const zhForbidden = [sharedJargonRe, /您/, /[!！～~]/, /鉴权|来源校验|堆栈|总记忆|接口异常/, /。$/]
  const enForbidden = [sharedJargonRe, /[!~]/, /[\u4e00-\u9fff]/, /\.$/]

  for (const s of zhStrings) {
    for (const re of zhForbidden) {
      assert.equal(re.test(s), false, `zh copy violation (${re}): ${JSON.stringify(s)}`)
    }
  }
  for (const s of enStrings) {
    for (const re of enForbidden) {
      assert.equal(re.test(s), false, `en copy violation (${re}): ${JSON.stringify(s)}`)
    }
  }
})


/* ========================================================================= */
/* 6. PR #1 regression suite (P0-1..P0-2, P1-1..P1-12, P2-1..P2-7)           */
/* ========================================================================= */

test('P0-1: 30-session CJK reverie patches stay <= 14 KiB (<= 16 KiB) and fitDataBudget(megaComp, 4096) caps all arrays & fields', async () => {
  assert.equal(MAX_PATCH_BYTES, 14 * 1024)
  assert.equal(MAX_DATA_BYTES, 28 * 1024)

  const makeCjkSessions = (count) =>
    Array.from({ length: count }, (_, i) => ({
      threadId: `thr-cjk-${String(i + 1).padStart(2, '0')}`,
      scopeKey: 'ws_1111111111111111',
      title: `第${i + 1}段复杂架构讨论：移动端伴生面板预算裁剪与状态同步细节记录`,
      subtitle: `概要第${i + 1}条：涵盖中文多字节字符编码、渐进式降级策略、跨项目记忆汇总与并发推送串行化验证方案`,
      detail: Array.from(
        { length: 8 },
        (__, ln) => `第${i + 1}段详情行${ln + 1}：保留关键架构约束、接口兼容约定、移动端渲染字数上限与用户偏好摘录`,
      ).join('\n'),
      updatedAt: `2026-12-${String((i % 27) + 1).padStart(2, '0')}T10:30:00Z`,
    }))

  let sessions = makeCjkSessions(30)
  const overview = {
    summaryText: Array.from(
      { length: 12 },
      (_, i) => `项目核心摘要第${i + 1}段：持续保持移动端界面清爽、响应克制、预算可控并避免泄露任何内部实现术语`,
    ).join('\n'),
    sections: Array.from({ length: 4 }, (_, s) => ({
      title: `重点分类${s + 1}`,
      items: Array.from({ length: 4 }, (__, k) => `要点${s + 1}-${k + 1}：详细记录中文长文本偏好与多轮决策背景`),
    })),
    itemCount: 64,
    rolloutCount: 30,
    lastUpdatedAt: '2026-12-27T11:00:00Z',
  }
  const crossProjectItems = Array.from(
    { length: 12 },
    (_, i) => `跨项目偏好${i + 1}：始终使用清晰中文分步说明、避免多余装饰元素并保持代码整洁可维护`,
  )
  const recentItems = Array.from(
    { length: 12 },
    (_, i) => `近期近况${i + 1}：已完成第${i + 1}阶段移动端卡片适配与端到端回归用例补充工作`,
  )

  const assertValidEffectsAndPatchCap = (effs, label, allowedTypes) => {
    const list = Array.isArray(effs) ? effs : effs && typeof effs === 'object' ? Object.entries(effs).map(([k, v]) => (k === 'patch' ? { type: 'patch', data: v } : { type: k, value: v })) : []
    assert.ok(list.length > 0, `${label}: expected non-empty effects`)
    let patchCount = 0
    for (const eff of list) {
      assert.ok(allowedTypes.has(eff.type), `${label}: disallowed effect type "${eff.type}"`)
      if (eff.type === 'patch') {
        patchCount += 1
        const bytes = jsonBytes(eff.data)
        assert.ok(bytes <= MAX_PATCH_BYTES, `${label}: patch ${bytes} B > MAX_PATCH_BYTES (${MAX_PATCH_BYTES})`)
        assert.ok(bytes <= 16 * 1024, `${label}: patch ${bytes} B > 16 KiB wire cap`)
        assert.deepEqual(JSON.parse(JSON.stringify(eff.data)), eff.data, `${label}: patch must be lossless JSON`)
      }
      if (eff.type === 'toast') {
        assert.ok(typeof eff.text === 'string' && cpLen(eff.text) > 0 && cpLen(eff.text) <= 40, `${label}: toast invalid`)
      }
    }
    assert.ok(patchCount >= 1, `${label}: expected at least 1 patch effect`)
  }

  const host = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(host.ctx, {
      companionApi: {
        subscribe: () => () => {},
        getCompanionData: async () => ({ sessionBoard: { assets: {} }, projectBoard: null }),
        getSettingsFormData: async () => ({ form: {}, extractModelOptions: [], consolidateModelOptions: [] }),
        saveSettingsPatch: () => ({ ok: true }),
        appendQuickNote: async () => ({ ok: true }),
        getReverieData: async (_sid, { query = '', selectedThreadId = '' } = {}) => {
          const q = String(query || '').trim().toLowerCase()
          const filtered = q ? sessions.filter((s) => (s.title + ' ' + s.detail).toLowerCase().includes(q)) : sessions
          const sel = selectedThreadId ? filtered.find((s) => s.threadId === selectedThreadId) || null : null
          return {
            available: true,
            unavailableReason: null,
            memoryEnabled: true,
            scopeKey: 'ws_1111111111111111',
            scopeName: '大项目',
            pendingUpgradeConfirm: true,
            memoryRecentEnabled: true,
            overview,
            crossProjectItems,
            query,
            sessions: filtered,
            selectedSession: sel,
            recentCount: recentItems.length,
            recentItems,
          }
        },
        consolidateReverie: async () => ({ ok: true, status: 'updated' }),
        deleteReverieSession: async (_sid, { threadId }) => {
          sessions = sessions.filter((s) => s.threadId !== threadId)
          return { ok: true }
        },
        dismissUpgradeConfirm: () => ({ ok: true }),
      },
    })

    const panel = host.panels.get('reverie')

    // 1. filter matching all 30 CJK sessions
    const filterRes = await panel.actions.filter({ sessionId: 's-cjk' }, { locale: 'zh-CN', value: '架构' })
    assert.deepEqual(Object.keys(filterRes), ['patch'])
    assertValidEffectsAndPatchCap(filterRes, 'reverie.filter(30 CJK)', new Set(['patch']))

    // 2. select_session on heavy CJK session
    const selRes = await panel.actions.select_session(
      { sessionId: 's-cjk' },
      { locale: 'zh-CN', value: { threadId: 'thr-cjk-01', scopeKey: 'ws_1111111111111111' } },
    )
    assert.deepEqual(Object.keys(selRes), ['patch'])
    assertValidEffectsAndPatchCap(selRes, 'reverie.select_session(30 CJK)', new Set(['patch']))

    // 3. consolidate deferred result
    const conDef = panel.actions.consolidate({ sessionId: 's-cjk' }, { locale: 'zh-CN' })
    assert.ok(cpLen(conDef.pending.label) <= 16)
    const conEffs = await conDef.result(new AbortController().signal)
    assertValidEffectsAndPatchCap(conEffs, 'reverie.consolidate(30 CJK)', new Set(['patch', 'toast']))

    // 4. confirm_delete cancel & confirmed deferred result
    const cancelDel = await panel.actions.confirm_delete({ sessionId: 's-cjk' }, { locale: 'zh-CN', value: { confirmed: false } })
    assertValidEffectsAndPatchCap(cancelDel, 'reverie.confirm_delete(cancel)', new Set(['patch']))

    await panel.actions.select_session(
      { sessionId: 's-cjk' },
      { locale: 'zh-CN', value: { threadId: 'thr-cjk-02', scopeKey: 'ws_1111111111111111' } },
    )
    const delDef = await panel.actions.confirm_delete({ sessionId: 's-cjk' }, { locale: 'zh-CN', value: { confirmed: true } })
    assert.ok(cpLen(delDef.pending.label) <= 16)
    const delEffs = await delDef.result(new AbortController().signal)
    assertValidEffectsAndPatchCap(delEffs, 'reverie.confirm_delete(30 CJK)', new Set(['patch', 'toast']))

    // 5. upgrade_consent
    const consentEffs = await panel.actions.upgrade_consent({ sessionId: 's-cjk' }, { locale: 'zh-CN', value: { enabled: true } })
    assertValidEffectsAndPatchCap(consentEffs, 'reverie.upgrade_consent(30 CJK)', new Set(['refresh', 'patch', 'toast']))
  } finally {
    host.dispose()
  }

  // fitDataBudget(megaComp, 4096) with huge sessionSteps / projectSteps / v1SummaryItems / recentSummary / summaryItems + extras
  const megaComp = {
    sessionSteps: Array.from({ length: 40 }, (_, i) => ({ label: `步骤${i + 1}：${'执行详细任务校验'.repeat(8)}`, status: 'todo' })),
    projectSteps: Array.from({ length: 40 }, (_, i) => ({ label: `项目里程碑${i + 1}：${'跨会话协作进度'.repeat(8)}`, status: 'current' })),
    v1SummaryItems: Array.from({ length: 30 }, (_, i) => ({ label: `摘要项${i + 1}`, value: '长内容描述信息'.repeat(12) })),
    recentSummary: Array.from({ length: 30 }, (_, i) => ({ label: `近况统计${i + 1}`, value: '近期对话关键记录'.repeat(12) })),
    summaryItems: Array.from({ length: 30 }, (_, i) => ({ label: `配置摘要${i + 1}`, value: '偏好设置详情说明'.repeat(12) })),
    sessionNotes: Array.from({ length: 24 }, (_, i) => ({ title: `笔记${i + 1}：${'重点结论'.repeat(10)}`, subtitle: '已记笔记' })),
    summaryText: '长篇多行项目摘要文本\n'.repeat(120),
    selectedDetail: '详细会话摘录内容\n'.repeat(120),
    extraCustomArray: Array.from({ length: 25 }, (_, i) => `自定义数组元素${i}：${'附加数据'.repeat(10)}`),
    extraNestedObj: { a: '嵌套大字段'.repeat(200), b: '更多数据'.repeat(200) },
  }
  assert.ok(jsonBytes(megaComp) > 30 * 1024, 'megaComp fixture must exceed 30 KiB')

  const fitted4k = fitDataBudget(megaComp, 4096)
  assert.ok(jsonBytes(fitted4k) <= 4096, `fitDataBudget(megaComp, 4096) exceeded cap: ${jsonBytes(fitted4k)} B`)
  assert.deepEqual(JSON.parse(JSON.stringify(fitted4k)), fitted4k)

  const fittedTiny = fitDataBudget(megaComp, 256)
  assert.ok(jsonBytes(fittedTiny) <= 256, `fitDataBudget(megaComp, 256) exceeded cap: ${jsonBytes(fittedTiny)} B`)
})

test('P0-2 & P1-3: mempipe.py _render_sidecar_text parsing strips rollout_path/git_branch, parses updated_at, and filter/getReverieData preserve trailing spaces', async () => {
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-p02-')
  const wsDir = makeTempDir('ic-dshgo-p02-ws-')
  process.env.DSH_HOME = dshHome
  const scopeKey = scopeKeyForWorkspacePath(wsDir)
  const storageRoot = join(dshHome, 'storages', 'immersive-companion')
  const nextRootDir = join(storageRoot, 'memory', 'next')
  const summariesDir = join(nextRootDir, 'scopes', scopeKey, 'memories_v2', 'rollout_summaries')
  mkdirSync(summariesDir, { recursive: true })

  // Exact format produced by src/server/mempipe/mempipe.py _render_sidecar_text()
  const newerIso = '2026-05-15T14:30:00+00:00'
  const olderIso = '2026-05-10T09:15:00+00:00'
  writeFileSync(
    join(summariesDir, '2026-05-15-thr-sidecar-new.md'),
    [
      'thread_id: thr-sidecar-new',
      `updated_at: ${newerIso}`,
      'rollout_path: /Users/dev/private-workspace/.dsh/sessions/thr-sidecar-new.jsonl',
      'cwd: /Users/dev/private-workspace',
      'git_branch: feat/secret-internal-branch',
      '',
      '# Hello Gateway Routing',
      '- Switched route matching to longest prefix',
      '- Preserved legacy webhook compatibility',
      '',
    ].join('\n'),
    'utf8',
  )
  // Write older updated_at AFTER newer file so file mtimeMs is strictly newer than newerIso's file
  await new Promise((r) => setTimeout(r, 20))
  writeFileSync(
    join(summariesDir, '2026-05-10-thr-sidecar-old.md'),
    [
      'thread_id: thr-sidecar-old',
      `updated_at: ${olderIso}`,
      'rollout_path: /Users/dev/other-secret/old.jsonl',
      'cwd: /Users/dev/other-secret',
      'git_branch: fix/do-not-leak-branch',
      '',
      '# Older Hello Session',
      '- Earlier design discussion notes',
      '',
    ].join('\n'),
    'utf8',
  )

  const host = createMockCordisHost({ withDshGo: true, workspace: { id: 'ws-p02', title: 'P02WS', path: wsDir } })
  host.sessionMap.set('sess-p02', { id: 'sess-p02', cwd: wsDir, header: { cwd: wsDir } })
  try {
    const companionApi = registerLedger(host.ctx)
    registerDshGo(host.ctx, { companionApi })

    // P0-2 + P1-3: real getReverieData with trailing space in query
    const revData = await companionApi.getReverieData('sess-p02', { query: 'hello ' })
    assert.equal(revData.available, true, 'mempipe must be available for real disk sidecar parsing test')
    assert.equal(revData.query, 'hello ', 'getReverieData must preserve untrimmed trailing space in query')
    assert.equal(revData.sessions.length, 2, 'trimmed token search must still match both Hello sessions')

    // Sorting must use parsed updated_at (newerIso first), NOT file mtimeMs
    const [first, second] = revData.sessions
    assert.equal(first.threadId, 'thr-sidecar-new')
    assert.equal(second.threadId, 'thr-sidecar-old')
    assert.equal(first.updatedAt, new Date(Date.parse(newerIso)).toISOString(), 'updatedAt must equal parsed updated_at ISO timestamp')
    assert.equal(second.updatedAt, new Date(Date.parse(olderIso)).toISOString())

    // title / subtitle / detail must NEVER leak rollout_path: or git_branch: or raw filesystem paths
    for (const s of revData.sessions) {
      const combined = `${s.title}\n${s.subtitle}\n${s.detail}`
      assert.equal(combined.includes('rollout_path:'), false, `rollout_path leaked in ${combined}`)
      assert.equal(combined.includes('git_branch:'), false, `git_branch leaked in ${combined}`)
      assert.equal(combined.includes('/Users/dev/'), false, `filesystem path leaked in ${combined}`)
      assert.equal(combined.includes('secret-internal-branch'), false, `branch name leaked in ${combined}`)
      assert.equal(combined.includes('do-not-leak-branch'), false, `branch name leaked in ${combined}`)
    }
    assert.equal(first.title, 'Hello Gateway Routing')
    assert.ok(first.subtitle.includes('longest prefix'))

    // P1-3: reverie.actions.filter({ value: 'hello ' }) omits `query` from patch!
    const revPanel = host.panels.get('reverie')
    const filterRes = await revPanel.actions.filter(
      { sessionId: 'sess-p02' },
      { locale: 'en-US', value: { value: 'hello ' } },
    )
    assert.deepEqual(Object.keys(filterRes), ['patch'])
    assert.equal(
      Object.prototype.hasOwnProperty.call(filterRes.patch, 'query'),
      false,
      'filter patch must omit query so client retains active trailing-space draft',
    )
    assert.equal(filterRes.patch.sessionList.length, 2)
  } finally {
    await host.disposeAsync()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('P1-1, P1-4, P2-4, P2-7: OpenUI Pass 2 shrink-before-drop table, Button action variants & disabled skip, English Svg/fallback title/spacer row drop, Popover trigger & actions', () => {
  // P1-1: >10 KiB EN Table and >15 KiB CJK Table after Title preserve their table node & rows after Pass 2 shrink
  const enRows = Array.from(
    { length: 50 },
    (_, i) =>
      `["Service Endpoint ${i + 1} Health Monitor", "Region us-west-${(i % 4) + 1} cluster", "${99 - (i % 7)}.${i % 10}%", "${120 + i * 5}ms", "Throughput ${1000 + i * 25} req/s steady", "Detailed operational telemetry summary note ${'segment '.repeat(14)}"]`,
  ).join(', ')
  const enTableProg = [
    'root = Col([t, tbl])',
    't = Title("Cluster Latency Breakdown")',
    `tbl = Table(["Endpoint", "Region", "Uptime", "P95", "Throughput", "Notes"], [${enRows}])`,
  ].join('\n')
  assert.ok(Buffer.byteLength(enTableProg, 'utf8') > 10 * 1024, 'EN table fixture must exceed 10 KiB')
  assert.equal(validateOpenuiProgram(enTableProg).ok, true, 'EN table program must validate cleanly')

  const enCard = buildDshGoToolCard(enTableProg, { lang: 'en' })
  assertReadOnlyToolCard(enCard, 'p1-1-en-table')
  assert.equal(enCard.v, 2)
  assert.ok(measureTree(enCard).bytes <= CARD_MAX_BYTES)
  assert.ok(JSON.stringify(enCard).includes('Content summarized for compact view'), 'large EN table must trigger Pass 2 shrink')
  const enTblNode = collectViewNodes(enCard).find((n) => n.type === 'table')
  assert.ok(enTblNode, 'Pass 2 shrink must preserve table node (NOT collapse to title-only stub)')
  assert.ok(enTblNode.rows.length >= 6, `expected >= 6 preserved EN table rows, got ${enTblNode.rows.length}`)

  const cjkRows = Array.from(
    { length: 50 },
    (_, i) =>
      `["核心服务节点${i + 1}监控实例", "华东可用区${(i % 3) + 1}", "稳定运行中", "${100 + i}毫秒", "每秒请求${800 + i * 15}次", "详细性能监控与容量评估说明文本${'中文分析摘要'.repeat(10)}"]`,
  ).join(', ')
  const cjkTableProg = [
    'root = Col([t, tbl])',
    't = Title("核心服务性能评估表")',
    `tbl = Table(["节点名称", "所属区域", "运行状态", "延迟", "吞吐量", "评估说明"], [${cjkRows}])`,
  ].join('\n')
  assert.ok(Buffer.byteLength(cjkTableProg, 'utf8') > 15 * 1024, 'CJK table fixture must exceed 15 KiB')
  assert.equal(validateOpenuiProgram(cjkTableProg).ok, true, 'CJK table program must validate cleanly')

  const cjkCard = buildDshGoToolCard(cjkTableProg, { lang: 'zh' })
  assertReadOnlyToolCard(cjkCard, 'p1-1-cjk-table')
  assert.equal(cjkCard.v, 2)
  assert.ok(measureTree(cjkCard).bytes <= CARD_MAX_BYTES)
  assert.ok(JSON.stringify(cjkCard).includes('部分内容已精简'), 'large CJK table must trigger Pass 2 shrink')
  const cjkTblNode = collectViewNodes(cjkCard).find((n) => n.type === 'table')
  assert.ok(cjkTblNode, 'Pass 2 shrink must preserve CJK table node')
  assert.ok(cjkTblNode.rows.length >= 3, `expected >= 3 preserved CJK table rows, got ${cjkTblNode.rows.length}`)

  // P1-4: omitted-action Button("Next"), bare-array compound Button("Go", [@Set($x, 1), @ToAssistant("After set")]),
  // @Set-only ignored, and disabled: true excluded
  const p14Prog = [
    'root = Col([bNext, bGo, bSetOnly, bDisAction, bDisOmit])',
    '$x = 0',
    'bNext = Button("Next")',
    'bGo = Button("Go", [@Set($x, 1), @ToAssistant("After set")])',
    'bSetOnly = Button("Toggle state", @Set($x, 2))',
    'bDisAction = Button("Disabled send", @ToAssistant("Must not run"), "solid", "primary", "md", "send", true)',
    'bDisOmit = Button("Disabled next", null, "outline", "primary", "md", "check", true)',
  ].join('\n')
  assert.equal(validateOpenuiProgram(p14Prog).ok, true, 'P1-4 program must pass validateOpenuiProgram')
  const p14Actions = extractCardActions(p14Prog)
  assert.deepEqual(
    p14Actions.map(({ kind, label, text }) => ({ kind, label, text })),
    [
      { kind: 'insert', label: 'Next', text: 'Next' },
      { kind: 'insert', label: 'Go', text: 'After set' },
    ],
  )

  // P2-4: English Svg ASCII (...), untitled card fallback title, spacer-only button row dropped
  const p24Prog = [
    'root = Col([intro, svgNode, btnRow])',
    'intro = Text("Architecture Overview\nDetails below")',
    'svgNode = Svg([Circle(10, 10, 5), SvgText("Ingress", 10, 10), SvgText("Worker", 60, 10)], "0 0 100 40", 100, 40)',
    'btnRow = Row([Spacer(), Button("Continue", @ToAssistant("Keep going")), Divider()])',
  ].join('\n')
  assert.equal(validateOpenuiProgram(p24Prog).ok, true, 'P2-4 program must pass validateOpenuiProgram')
  const p24Card = buildDshGoToolCard(p24Prog, { lang: 'en' })
  assertReadOnlyToolCard(p24Card, 'p2-4-en-svg-fallback-spacer')
  assert.equal(p24Card.title, 'Architecture Overview', 'untitled card must extract fallback title from first non-empty text')
  const p24Nodes = collectViewNodes(p24Card)
  const svgCallout = p24Nodes.find((n) => n.type === 'callout')
  assert.ok(svgCallout, 'Svg degrades to callout')
  assert.equal(svgCallout.text, 'Diagram content is available on desktop (Ingress · Worker)')
  assert.equal(/[\u4e00-\u9fff（）]/.test(svgCallout.text), false, 'English Svg callout must use ASCII parens with zero CJK chars')
  assert.equal(p24Nodes.some((n) => n.type === 'row' || n.type === 'spacer' || n.type === 'divider'), false, 'spacer/divider-only button row must be removed')

  // Untitled fallback title from secondary component (List) when no Title/Text node exists
  const listOnlyProg = 'root = Col([List([ListItem("Fallback From List", "Detail line")])])'
  assert.equal(validateOpenuiProgram(listOnlyProg).ok, true)
  const listOnlyCard = buildDshGoToolCard(listOnlyProg, { lang: 'en' })
  assert.equal(listOnlyCard.title, 'Fallback From List')

  // P2-7: Popover unwraps visible trigger AND extracts actions from both trigger and content
  const p27Prog = [
    'root = Col([popArr, popStr, popBoth])',
    'popArr = Popover([Text("Latency definition")], [Text("Hidden explanation"), Button("Ask deeper", @ToAssistant("Explain p95 latency"))])',
    'popStr = Popover("Quick tip trigger", [Button("Copy tip", @CopyToClipboard("tip-snippet"))])',
    'popBoth = Popover([Button("Trigger copy", @CopyToClipboard("from-trigger"))], [Button("Open reference", @OpenUrl("https://docs.example.com/ref"))])',
  ].join('\n')
  assert.equal(validateOpenuiProgram(p27Prog).ok, true, 'P2-7 Popover program must pass validateOpenuiProgram')
  const p27Card = buildDshGoToolCard(p27Prog, { lang: 'en' })
  assertReadOnlyToolCard(p27Card, 'p2-7-popover')
  const p27Json = JSON.stringify(p27Card)
  assert.ok(p27Json.includes('Latency definition'), 'Popover array trigger must render in tool card')
  assert.ok(p27Json.includes('Quick tip trigger'), 'Popover string trigger must render in tool card')
  assert.equal(p27Json.includes('Hidden explanation'), false, 'Popover hidden content text must not spill into compact card')

  const p27Actions = extractCardActions(p27Prog)
  assert.deepEqual(
    p27Actions.map(({ kind, label, text, url }) => ({ kind, label, text, url })),
    [
      { kind: 'insert', label: 'Ask deeper', text: 'Explain p95 latency', url: undefined },
      { kind: 'copy', label: 'Copy tip', text: 'tip-snippet', url: undefined },
      { kind: 'copy', label: 'Trigger copy', text: 'from-trigger', url: undefined },
      { kind: 'link', label: 'Open reference', text: undefined, url: 'https://docs.example.com/ref' },
    ],
  )
})

test('P1-2, P1-7, P1-9, P1-10, P1-11: stale selection filter/delete safety, upgrade_consent in-band refresh, formatConsolidateToast 7 states, truncateMultiline, confirm_delete 3-state toasts', async () => {
  let sessions = [
    { threadId: 'thr-1', scopeKey: 'ws_1111111111111111', title: 'Alpha Plan', subtitle: 'Alpha sub', detail: 'Alpha line 1\nAlpha line 2' },
    { threadId: 'thr-2', scopeKey: 'ws_1111111111111111', title: 'Beta Notes', subtitle: 'Beta sub', detail: 'Beta line 1\nBeta line 2' },
  ]
  let deleteCalls = 0
  let nextConsolidateRes = { ok: true, status: 'updated' }
  let nextDeleteRes = { ok: true }

  const host = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(host.ctx, {
      companionApi: {
        subscribe: () => () => {},
        getCompanionData: async () => ({ sessionBoard: { assets: {} }, projectBoard: null }),
        getSettingsFormData: async () => ({ form: {}, extractModelOptions: [], consolidateModelOptions: [] }),
        saveSettingsPatch: () => ({ ok: true }),
        appendQuickNote: async () => ({ ok: true }),
        getReverieData: async (_sid, { query = '', selectedThreadId = '' } = {}) => {
          const q = String(query || '').trim().toLowerCase()
          const filtered = q ? sessions.filter((s) => (s.title + ' ' + s.detail).toLowerCase().includes(q)) : sessions
          const sel = selectedThreadId ? filtered.find((s) => s.threadId === selectedThreadId) || null : null
          return {
            available: true,
            unavailableReason: null,
            memoryEnabled: true,
            scopeKey: 'ws_1111111111111111',
            pendingUpgradeConfirm: true,
            memoryRecentEnabled: true,
            overview: { summaryText: 'Line one\r\nLine two\n\n\nLine three', sections: [] },
            crossProjectItems: [],
            query,
            sessions: filtered,
            selectedSession: sel,
            recentCount: 0,
            recentItems: [],
          }
        },
        consolidateReverie: async () => nextConsolidateRes,
        deleteReverieSession: async () => {
          deleteCalls += 1
          return nextDeleteRes
        },
        dismissUpgradeConfirm: () => ({ ok: true }),
      },
    })

    const panel = host.panels.get('reverie')

    // P1-2 (part A): select thr-1 -> filter hides thr-1 -> selectedTitle/selectedDetail cleared -> confirm_delete does NOT delete thr-1
    const sel1 = await panel.actions.select_session(
      { sessionId: 's-p12' },
      { locale: 'en-US', value: { threadId: 'thr-1', scopeKey: 'ws_1111111111111111' } },
    )
    assert.equal(sel1.patch.selectedTitle, 'Alpha Plan')
    assert.ok(sel1.patch.selectedDetail.includes('Alpha line 1\nAlpha line 2'))

    const filtHide = await panel.actions.filter({ sessionId: 's-p12' }, { locale: 'en-US', value: 'Beta' })
    assert.equal(filtHide.patch.sessionList.length, 1)
    assert.equal(filtHide.patch.selectedTitle.includes('Alpha Plan'), false, 'hidden selection title must be cleared on filter')
    assert.equal(filtHide.patch.selectedDetail.includes('Alpha line'), false, 'hidden selection detail must be cleared on filter')

    const delHidden = await panel.actions.confirm_delete({ sessionId: 's-p12' }, { locale: 'en-US', value: { confirmed: true } })
    assert.equal(deleteCalls, 0, 'confirm_delete must NEVER delete a session hidden by filter')
    assert.equal(delHidden.pending, undefined)
    assert.ok(typeof delHidden.toast === 'string' && cpLen(delHidden.toast) <= 40)

    // P1-2 (part B): select thr-2, then thr-2 vanishes externally before confirm_delete -> re-checks visibility & blocks delete
    await panel.actions.filter({ sessionId: 's-p12' }, { locale: 'en-US', value: '' })
    await panel.actions.select_session(
      { sessionId: 's-p12' },
      { locale: 'en-US', value: { threadId: 'thr-2', scopeKey: 'ws_1111111111111111' } },
    )
    const savedSessions = sessions
    sessions = sessions.filter((s) => s.threadId !== 'thr-2')
    const delVanished = await panel.actions.confirm_delete({ sessionId: 's-p12' }, { locale: 'en-US', value: { confirmed: true } })
    assert.equal(deleteCalls, 0, 'confirm_delete must re-verify session visibility and refuse to delete disappeared session')
    assert.ok(Array.isArray(delVanished) && delVanished.some((e) => e.type === 'patch') && delVanished.some((e) => e.type === 'toast'))
    sessions = savedSessions

    // P1-7: upgrade_consent returns in-band { type: 'refresh' } + patch + toast with ZERO out-of-band dshGo.refresh
    const refreshesBefore = host.refreshes.length
    for (const enabled of [true, false]) {
      const effs = await panel.actions.upgrade_consent({ sessionId: 's-p12' }, { locale: 'en-US', value: { enabled } })
      assert.ok(Array.isArray(effs))
      assert.deepEqual(effs.map((e) => e.type), ['refresh', 'patch', 'toast'])
      assert.ok(jsonBytes(effs[1].data) <= MAX_PATCH_BYTES)
      assert.ok(cpLen(effs[2].text) <= 40)
    }
    assert.equal(host.refreshes.length, refreshesBefore, 'upgrade_consent must emit zero out-of-band dshGo.refresh calls')

    // P1-9: formatConsolidateToast distinguishes all 7 states cleanly in en & zh
    const p19Cases = [
      ['workspace_busy', { ok: false, status: 'skipped', reason: 'workspace_busy' }],
      ['retry_backoff', { ok: false, status: 'skipped', reason: 'retry_backoff' }],
      ['cooldown_deferred', { ok: false, status: 'skipped', reason: 'cooldown_deferred' }],
      ['nothing_pending', { ok: true, status: 'skipped', reason: 'nothing_pending' }],
      ['partial-capture-failure', { ok: false, status: 'partial', error: 'partial-capture-failure' }],
      ['delete_propagation_pending', { ok: false, status: 'skipped', reason: 'delete_propagation_pending' }],
      ['success', { ok: true, status: 'updated' }],
    ]
    for (const locale of ['en-US', 'zh-CN']) {
      const toasts = {}
      for (const [name, payload] of p19Cases) {
        nextConsolidateRes = payload
        const def = panel.actions.consolidate({ sessionId: 's-p12' }, { locale })
        const effs = await def.result(new AbortController().signal)
        const toast = effs.find((e) => e.type === 'toast')?.text
        assert.ok(typeof toast === 'string' && cpLen(toast) > 0 && cpLen(toast) <= 40, `${locale} ${name} toast invalid`)
        toasts[name] = toast
      }
      // Every non-success status must differ from true success
      for (const key of ['workspace_busy', 'retry_backoff', 'cooldown_deferred', 'nothing_pending', 'partial-capture-failure', 'delete_propagation_pending']) {
        assert.notEqual(toasts[key], toasts.success, `${locale}: ${key} must not show success toast`)
      }
      // Distinct buckets: busy, backoff/cooldown, nothing_pending, partial, delete_propagation, success
      const distinctBuckets = new Set([
        toasts.workspace_busy,
        toasts.retry_backoff,
        toasts.nothing_pending,
        toasts['partial-capture-failure'],
        toasts.delete_propagation_pending,
        toasts.success,
      ])
      assert.equal(distinctBuckets.size, 6, `${locale}: expected 6 distinct toast messages across consolidate outcomes, got ${JSON.stringify(toasts)}`)
      assert.equal(toasts.retry_backoff, toasts.cooldown_deferred, `${locale}: retry_backoff and cooldown_deferred map to cooldown guidance`)
    }

    // P1-10: truncateMultiline preserves \n directly AND in summaryText / selectedDetail
    assert.equal(
      truncateMultiline('  First line \r\n\tSecond   line\u0007\n\n\n\nThird line  ', 200),
      'First line\nSecond line\n\nThird line',
    )
    const clippedMultiline = truncateMultiline('Alpha line\nBeta line\nGamma line', 14)
    assert.ok(clippedMultiline.includes('\n') && clippedMultiline.endsWith('…'))

    const panelData = buildReveriePanelData(
      {
        overview: { summaryText: 'Goal one\nGoal two\n\nGoal three', sections: [] },
        sessions: [],
        selectedSession: { title: 'Chat A', detail: 'Point 1\nPoint 2\nPoint 3' },
        recentItems: [],
      },
      'en-US',
    )
    assert.equal(panelData.summaryText, 'Goal one\nGoal two\n\nGoal three')
    assert.equal(panelData.selectedDetail, 'Point 1\nPoint 2\nPoint 3')

    const selPatch = buildReverieSelectionPatch(
      { selectedSession: { title: 'Chat A', detail: 'Header\n- Detail A\n- Detail B' } },
      'en-US',
    )
    assert.equal(selPatch.selectedDetail, 'Header\n- Detail A\n- Detail B')

    // P1-11 (UI toast discrimination): ok: true vs incomplete: true vs upfront failure { ok: false, incomplete: false, error }
    for (const locale of ['en-US', 'zh-CN']) {
      const delToasts = {}
      for (const [label, resObj] of [
        ['ok', { ok: true, incomplete: false }],
        ['incomplete', { ok: false, incomplete: true, reasons: ['bfs_pending'] }],
        ['failed', { ok: false, incomplete: false, error: 'mempipe-unavailable' }],
      ]) {
        nextDeleteRes = resObj
        await panel.actions.select_session(
          { sessionId: 's-p12' },
          { locale, value: { threadId: 'thr-1', scopeKey: 'ws_1111111111111111' } },
        )
        const def = await panel.actions.confirm_delete({ sessionId: 's-p12' }, { locale, value: { confirmed: true } })
        const effs = await def.result(new AbortController().signal)
        const toast = effs.find((e) => e.type === 'toast')?.text
        assert.ok(typeof toast === 'string' && cpLen(toast) <= 40)
        delToasts[label] = toast
      }
      assert.equal(
        new Set(Object.values(delToasts)).size,
        3,
        `${locale}: ok, incomplete, and upfront error must produce 3 distinct delete toasts: ${JSON.stringify(delToasts)}`,
      )
    }
  } finally {
    host.dispose()
  }
})

test('P1-5: empty and partially-populated companion & reverie v2 views omit unused empty array widgets and refresh on empty <-> non-empty transitions', async () => {
  // 1. Companion static view-state shapes
  const compEmptyRaw = { sessionBoard: { assets: {} }, projectBoard: null }
  const compEmptyView = buildCompanionView(V2_FULL_CAPS, getCompanionViewState(compEmptyRaw, [], 'zh-CN'))
  assertViewStyleCompliance(compEmptyView, 'p1-5-comp-empty')
  const compEmptyNodes = collectViewNodes(compEmptyView)
  assert.equal(compEmptyNodes.some((n) => n.type === 'steps' || n.type === 'keyValue' || n.type === 'list'), false, 'empty companion v2 must emit zero stacked empty array widgets')
  assert.equal(compEmptyNodes.filter((n) => n.type === 'emptyState').length, 3, 'empty companion shows emptyState in all 3 tabs')

  // Notes-only companion: emits ONLY list(data.sessionNotes), omits steps & keyValue
  const compNotesOnlyRaw = {
    sessionBoard: { assets: { saved_notes: { type: 'set', label: '已记笔记', value: ['Keep it simple'] } } },
    projectBoard: null,
  }
  const compNotesView = buildCompanionView(V2_FULL_CAPS, getCompanionViewState(compNotesOnlyRaw, [], 'en-US'))
  const compNotesNodes = collectViewNodes(compNotesView)
  assert.equal(compNotesNodes.some((n) => n.type === 'steps' || n.type === 'keyValue'), false, 'notes-only companion must omit empty steps & keyValue')
  assert.deepEqual(
    compNotesNodes.filter((n) => n.type === 'list').map((n) => n.items?.$),
    ['data.sessionNotes'],
  )

  // Progress-only companion: sessionEmpty is false (no session emptyState), yet zero steps/keyValue/list widgets!
  const compProgOnlyRaw = {
    sessionBoard: { assets: { dsh_live_progress: { type: 'progress', label: 'Task', value: { current: 1, total: 3 } } } },
    projectBoard: null,
  }
  const compProgState = getCompanionViewState(compProgOnlyRaw, [], 'en-US')
  assert.equal(compProgState.sessionEmpty, false)
  const compProgView = buildCompanionView(V2_FULL_CAPS, compProgState)
  const compProgNodes = collectViewNodes(compProgView)
  assert.equal(compProgNodes.some((n) => n.type === 'steps' || n.type === 'keyValue' || n.type === 'list'), false, 'progress-only companion must omit all unused empty array widgets')
  assert.equal(compProgNodes.filter((n) => n.type === 'emptyState').length, 2, 'progress-only hides session emptyState while keeping project & actions emptyStates')

  // 2. Reverie static view-state shapes
  const revEmptyRaw = { available: true, overview: {}, crossProjectItems: [], sessions: [], query: '', recentItems: [] }
  const revEmptyView = buildReverieView(V2_FULL_CAPS, getReverieViewState(revEmptyRaw, 'en-US'))
  assertViewStyleCompliance(revEmptyView, 'p1-5-rev-empty')
  const revEmptyNodes = collectViewNodes(revEmptyView)
  assert.equal(revEmptyNodes.some((n) => n.type === 'list'), false, 'empty reverie must emit zero empty list widgets')
  assert.equal(revEmptyNodes.some((n) => n.type === 'textField'), false, 'empty reverie without query omits unused filter textField')
  assert.deepEqual(
    revEmptyNodes.filter((n) => n.type === 'keyValue').map((n) => n.items?.$),
    ['data.recentSummary'],
    'empty reverie omits empty overviewHighlights keyValue',
  )
  assert.equal(revEmptyNodes.filter((n) => n.type === 'emptyState').length, 3)

  // Partially-populated reverie (sessions only, no overview/recent) & 0-match filter cases (F1 / P1-5)
  const revSessionsOnly = buildReverieView(
    V2_FULL_CAPS,
    getReverieViewState({ available: true, overview: {}, totalSessions: 1, sessions: [{ threadId: 't1', title: 'Chat' }], recentItems: [] }, 'en-US'),
  )
  const revSessNodes = collectViewNodes(revSessionsOnly)
  assert.deepEqual(revSessNodes.filter((n) => n.type === 'list').map((n) => n.items?.$), ['data.sessionList'])
  assert.equal(revSessNodes.some((n) => n.type === 'textField'), true)

  // Active query with 0 matches while totalSessions > 0 MUST keep textField, list(data.sessionList), and confirm_delete mounted
  const revNoMatchWithSessionsRaw = {
    available: true,
    overview: {},
    totalSessions: 2,
    sessions: [],
    query: 'nonexistent',
    selectedSession: null,
    recentItems: [],
  }
  const revNoMatchQuery = buildReverieView(
    V2_FULL_CAPS,
    getReverieViewState(revNoMatchWithSessionsRaw, 'en-US'),
  )
  assertViewStyleCompliance(revNoMatchQuery, 'p1-5-rev-nomatch-has-total')
  const revNoMatchNodes = collectViewNodes(revNoMatchQuery)
  assert.equal(revNoMatchNodes.some((n) => n.type === 'textField'), true, 'active query with totalSessions > 0 keeps filter textField mounted')
  assert.deepEqual(
    revNoMatchNodes.filter((n) => n.type === 'list').map((n) => n.items?.$),
    ['data.sessionList'],
    'active query with totalSessions > 0 keeps list(data.sessionList) mounted so clearing query recovers without view refresh',
  )
  assert.equal(revNoMatchNodes.some((n) => n.type === 'confirm' && n.id === 'confirm_delete'), true, 'detail/delete card stays mounted when totalSessions > 0')
  const enNoMatchPatch = buildReverieFilterPatch(revNoMatchWithSessionsRaw, 'en-US')
  assert.deepEqual(enNoMatchPatch.sessionList, [])
  assert.equal(enNoMatchPatch.selectedTitle, 'No matching memories')
  assert.ok(enNoMatchPatch.selectedDetail.includes('clear the filter'))
  const zhNoMatchPatch = buildReverieFilterPatch(revNoMatchWithSessionsRaw, 'zh-CN')
  assert.deepEqual(zhNoMatchPatch.sessionList, [])
  assert.equal(zhNoMatchPatch.selectedTitle, '没有找到匹配的记忆')
  assert.ok(zhNoMatchPatch.selectedDetail.includes('清空筛选'))

  // Truly zero sessions (totalSessions === 0) even with stale query emits ONLY emptyState in Memories tab
  const revStaleQueryZeroTotal = buildReverieView(
    V2_FULL_CAPS,
    getReverieViewState({ available: true, overview: {}, totalSessions: 0, sessions: [], query: 'nonexistent', recentItems: [] }, 'en-US'),
  )
  const revZeroTotalNodes = collectViewNodes(revStaleQueryZeroTotal)
  assert.equal(revZeroTotalNodes.some((n) => n.type === 'textField'), false, 'totalSessions === 0 omits filter textField even if stale query exists')
  assert.equal(revZeroTotalNodes.some((n) => n.type === 'list'), false, 'totalSessions === 0 omits session list')
  assert.equal(revZeroTotalNodes.some((n) => n.type === 'confirm'), false, 'totalSessions === 0 omits confirm_delete')
  assert.equal(revZeroTotalNodes.filter((n) => n.type === 'emptyState').length, 3)

  // 3. Live empty <-> non-empty transitions auto-trigger dshGo.refresh for BOTH companion & reverie
  let compDataState = compEmptyRaw
  let revDataState = revEmptyRaw
  const listeners = new Set()
  const notifyAll = () => { for (const fn of listeners) fn(null) }

  const host = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(host.ctx, {
      companionApi: {
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        getCompanionData: async () => compDataState,
        getReverieData: async () => revDataState,
        getSettingsFormData: async () => ({ form: {}, extractModelOptions: [], consolidateModelOptions: [] }),
        saveSettingsPatch: () => ({ ok: true }),
        appendQuickNote: async () => ({ ok: true }),
        consolidateReverie: async () => ({ ok: true }),
        deleteReverieSession: async () => ({ ok: true }),
        dismissUpgradeConfirm: () => ({ ok: true }),
      },
    })

    const compFrames = []
    const revFrames = []
    const cancelComp = host.panels.get('companion').data({ sessionId: 's-p15' }, (d) => compFrames.push(d), { locale: 'en-US' })
    const cancelRev = host.panels.get('reverie').data({ sessionId: 's-p15' }, (d) => revFrames.push(d), { locale: 'en-US' })
    try {
      assert.equal(await waitFor(() => compFrames.length === 1 && revFrames.length === 1), true)
      assert.equal(host.refreshes.length, 0, 'initial empty frame must not spuriously refresh')

      // Transition empty -> non-empty on BOTH panels
      compDataState = compNotesOnlyRaw
      revDataState = { available: true, overview: { summaryText: 'Ready summary' }, sessions: [{ threadId: 't1', title: 'Chat' }], recentItems: [] }
      notifyAll()
      assert.equal(await waitFor(() => compFrames.length === 2 && revFrames.length === 2), true)
      assert.equal(host.refreshes.filter((r) => r.panelId === 'companion').length, 1, 'companion refreshes on empty -> non-empty')
      assert.equal(host.refreshes.filter((r) => r.panelId === 'reverie').length, 1, 'reverie refreshes on empty -> non-empty')

      // Transition non-empty -> empty on BOTH panels
      compDataState = compEmptyRaw
      revDataState = revEmptyRaw
      notifyAll()
      assert.equal(await waitFor(() => compFrames.length === 3 && revFrames.length === 3), true)
      assert.equal(host.refreshes.filter((r) => r.panelId === 'companion').length, 2, 'companion refreshes on non-empty -> empty')
      assert.equal(host.refreshes.filter((r) => r.panelId === 'reverie').length, 2, 'reverie refreshes on non-empty -> empty')
    } finally {
      cancelComp()
      cancelRev()
    }
  } finally {
    host.dispose()
  }
})

test('P1-6 & P1-11: features consolidate (sessionId "") resolves primary workspace scope with 0 live sessions; deleteReverieSession unions RV-013 historical scopes while isolating _legacy_unassigned', async () => {
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-p16-')
  const wsDirA = makeTempDir('ic-dshgo-p16-wsa-')
  const wsDirB = makeTempDir('ic-dshgo-p16-wsb-')
  process.env.DSH_HOME = dshHome

  const scopeA = scopeKeyForWorkspacePath(wsDirA)
  const scopeB = scopeKeyForWorkspacePath(wsDirB)
  const nextRootDir = join(dshHome, 'storages', 'immersive-companion', 'memory', 'next')
  const recent = createReverieRecent({ nextRootDir })
  recent.upsertScope({ scopeKey: scopeA, kind: 'workspace', rootPath: wsDirA, displayName: 'Workspace A' })
  recent.upsertScope({ scopeKey: scopeB, kind: 'workspace', rootPath: wsDirB, displayName: 'Workspace B' })
  // Seed RV-013 historical scopes for multi-scope user delete & legacy-only isolation
  recent.recordSessionScope('thr-rv013-multi', scopeA, { kind: 'workspace', rootPath: wsDirA })
  recent.recordSessionScope('thr-rv013-multi', scopeB, { kind: 'workspace', rootPath: wsDirB })
  recent.recordSessionScope('thr-rv013-legacy', scopeA, { kind: 'workspace', rootPath: wsDirA })
  recent.recordSessionScope('thr-rv013-legacy', '_legacy_unassigned', { kind: 'legacy', rootPath: null })
  recent.close()

  // 0 live sessions in host.sessionMap!
  const host = createMockCordisHost({ withDshGo: true })
  try {
    const companionApi = registerLedger(host.ctx)

    // P1-6: consolidateReverie('') with 0 live sessions resolves primary workspace scope (NOT '' / 'legacy')
    const conRes = await companionApi.consolidateReverie('')
    assert.ok(conRes && conRes.scopeResults && typeof conRes.scopeResults === 'object')
    const consolidatedScopes = Object.keys(conRes.scopeResults)
    assert.equal(consolidatedScopes.includes('legacy'), false, `features consolidate must not fall back to legacy "": ${JSON.stringify(consolidatedScopes)}`)
    assert.ok(
      consolidatedScopes.includes(scopeA) || consolidatedScopes.includes(scopeB),
      `expected primary workspace scope in scopeResults, got ${JSON.stringify(consolidatedScopes)}`,
    )

    // P1-11: regular user delete unions requested scopeA with RV-013 historical scopeB
    const multiDel = await companionApi.deleteReverieSession('thr-rv013-multi', {
      scopeKey: scopeA,
      threadId: 'thr-rv013-multi',
    })
    assert.ok(Array.isArray(multiDel.scopes), `expected scopes array, got ${JSON.stringify(multiDel)}`)
    assert.ok(multiDel.scopes.includes(scopeA), 'multi-scope delete includes requested scopeA')
    assert.ok(multiDel.scopes.includes(scopeB), 'multi-scope delete unions RV-013 historical scopeB')

    // P1-11: explicit _legacy_unassigned delete keeps strict single-scope isolation
    const legacyDel = await companionApi.deleteReverieSession('thr-rv013-legacy', {
      scopeKey: '_legacy_unassigned',
      threadId: 'thr-rv013-legacy',
    })
    assert.deepEqual(legacyDel.scopes, ['_legacy_unassigned'], '_legacy_unassigned delete must remain strictly single-scope')

    // P1-11: upfront rejections return { ok: false, incomplete: false, error }
    const badScope = await companionApi.deleteReverieSession('', { scopeKey: 'bad-scope', threadId: 'thr-x' })
    assert.equal(badScope.ok, false)
    assert.equal(badScope.incomplete, false)
    assert.equal(badScope.error, 'invalid_scope_key')

    const missingTid = await companionApi.deleteReverieSession('', { scopeKey: scopeA, threadId: '' })
    assert.equal(missingTid.ok, false)
    assert.equal(missingTid.incomplete, false)
    assert.equal(missingTid.error, 'sessionId-required')
  } finally {
    await host.disposeAsync()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('P1-8 & P2-1: remember_note falls back to daybreak_saved_notes on saved_notes type conflict, notifies subscribers, and surfaces in companion with English "Saved notes" subtitle', async () => {
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-p18-')
  const wsDir = makeTempDir('ic-dshgo-p18-ws-')
  process.env.DSH_HOME = dshHome
  const workspace = { id: 'ws-p18', title: 'Fallback Project', path: wsDir }
  const host = createMockCordisHost({ withDshGo: true, workspace })
  host.sessionMap.set('sess-p18', { id: 'sess-p18', cwd: wsDir, header: { cwd: wsDir } })

  try {
    const openuiHandle = registerOpenui(host.ctx)
    const companionApi = registerLedger(host.ctx)
    registerDshGo(host.ctx, { companionApi, openuiHandle })

    // Pre-create `saved_notes` with type: 'text' on both session & project ledgers
    await host.tools.immersive_state.execute(
      {
        op: 'set',
        key: 'saved_notes',
        type: 'text',
        label: 'Legacy text note',
        value: 'Keep existing text asset intact',
        opId: 'op-p18-seed-text',
      },
      { agent: { id: 'sess-p18' } },
    )

    const notifiedSids = []
    const unsubSpy = companionApi.subscribe((changedSid) => notifiedSids.push(changedSid))
    const remember = host.messageActions.get('remember_note')
    try {
      // Must NOT throw type-mismatch; writes cleanly to daybreak_saved_notes
      const res = await remember({ sessionId: 'sess-p18', message: 'Use deterministic tie-breaking' }, { locale: 'en-US' })
      assert.ok(res && typeof res.toast === 'string' && cpLen(res.toast) <= 40)
      assert.equal(res.toast, 'Saved to Companion board')

      assert.ok(notifiedSids.includes('sess-p18'), 'remember_note must notify companion subscribers')

      const rawComp = await companionApi.getCompanionData('sess-p18')
      assert.equal(rawComp.sessionBoard.assets.saved_notes.type, 'text', 'existing text saved_notes untouched')
      assert.equal(rawComp.sessionBoard.assets.daybreak_saved_notes.type, 'set')
      assert.deepEqual(rawComp.sessionBoard.assets.daybreak_saved_notes.value, ['Use deterministic tie-breaking'])
      assert.equal(rawComp.projectBoard.assets.daybreak_saved_notes.type, 'set')
      assert.deepEqual(rawComp.projectBoard.assets.daybreak_saved_notes.value, ['Use deterministic tie-breaking'])

      // Surfaces in companion panel data with English subtitle "Saved notes" (zero Chinese) and bookmark icon (P2-1)
      const enPanelData = buildCompanionPanelData(rawComp, [], 'en-US')
      const sessNote = enPanelData.sessionNotes.find((n) => n.title.includes('deterministic tie-breaking'))
      const projNote = enPanelData.projectNotes.find((n) => n.title.includes('deterministic tie-breaking'))
      assert.ok(sessNote, 'daybreak_saved_notes surfaces in companion sessionNotes')
      assert.ok(projNote, 'daybreak_saved_notes surfaces in companion projectNotes')
      assert.equal(sessNote.subtitle, 'Saved notes')
      assert.equal(projNote.subtitle, 'Saved notes')
      assert.equal(sessNote.icon, 'bookmark')
      assert.equal(/[\u4e00-\u9fff]/.test(sessNote.subtitle), false, 'English Saved notes subtitle must contain zero Chinese')

      // Normal `saved_notes` (set) also gets English "Saved notes" subtitle (zero Chinese) & zh "已记笔记"
      const normalEn = buildCompanionPanelData(
        { sessionBoard: { assets: { saved_notes: { type: 'set', label: '已记笔记', value: ['Normal note'] } } }, projectBoard: null },
        [],
        'en-US',
      )
      assert.equal(normalEn.sessionNotes[0].subtitle, 'Saved notes')
      assert.equal(normalEn.sessionNotes[0].icon, 'bookmark')

      const normalZh = buildCompanionPanelData(rawComp, [], 'zh-CN')
      assert.equal(normalZh.sessionNotes[0].subtitle, '已记笔记')

      // Dual type conflict (both saved_notes & daybreak_saved_notes are type: 'text') degrades cleanly without throwing
      host.sessionMap.set('sess-p18-dual', { id: 'sess-p18-dual' })
      await host.tools.immersive_state.execute(
        { op: 'set', key: 'saved_notes', type: 'text', label: 'A', value: 'x', opId: 'op-dual-1' },
        { agent: { id: 'sess-p18-dual' } },
      )
      await host.tools.immersive_state.execute(
        { op: 'set', key: 'daybreak_saved_notes', type: 'text', label: 'B', value: 'y', opId: 'op-dual-2' },
        { agent: { id: 'sess-p18-dual' } },
      )
      const dualRes = await companionApi.appendQuickNote('sess-p18-dual', 'Should fail gracefully')
      assert.equal(dualRes.ok, false)
      assert.equal(dualRes.error, 'type-mismatch')
    } finally {
      unsubSpy()
    }
  } finally {
    await host.disposeAsync()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('P1-12, P2-2, P2-3, P2-6: llm/adapters-updated & settings.data shape refresh, customModelActive readOnly selects, sync cancel & serialized push on all 3 feeds, save_settings I/O catch & run_card_action control-only guard', async () => {
  // 1. P1-12 (part A): real registerLedger + llm/adapters-updated event refreshes settings panel
  const prevHome = process.env.DSH_HOME
  const dshHome = makeTempDir('ic-dshgo-p112-')
  process.env.DSH_HOME = dshHome
  const ledgerHost = createMockCordisHost({ withDshGo: true, withLlm: true, llmModels: [{ id: 'm1', name: 'M1' }] })
  try {
    const openuiHandle = registerOpenui(ledgerHost.ctx)
    const companionApi = registerLedger(ledgerHost.ctx)
    registerDshGo(ledgerHost.ctx, { companionApi, openuiHandle })

    const before = ledgerHost.refreshes.filter((r) => r.panelId === 'settings').length
    ledgerHost.emitSessionEvent('llm/adapters-updated', {})
    const after = ledgerHost.refreshes.filter((r) => r.panelId === 'settings').length
    assert.equal(after, before + 1, 'llm/adapters-updated must trigger dshGo.refresh("settings")')
  } finally {
    await ledgerHost.disposeAsync()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }

  // 2. P2-2: customModelActive sets readOnly: true on BOTH model select nodes (and omits readOnly when false)
  const roView = buildSettingsView(
    { ...V2_FULL_CAPS, locale: 'en-US' },
    { customModelActive: true, extractModelOptions: [], consolidateModelOptions: [] },
  )
  const roSelects = collectViewNodes(roView).filter((n) => n.type === 'select')
  assert.equal(roSelects.length, 2)
  assert.equal(roSelects[0].readOnly, true, 'extract select must be readOnly when customModelActive')
  assert.equal(roSelects[1].readOnly, true, 'consolidate select must be readOnly when customModelActive')

  const rwView = buildSettingsView(
    { ...V2_FULL_CAPS, locale: 'en-US' },
    { customModelActive: false, extractModelOptions: [], consolidateModelOptions: [] },
  )
  const rwSelects = collectViewNodes(rwView).filter((n) => n.type === 'select')
  assert.equal(rwSelects[0].readOnly, undefined, 'extract select editable when customModelActive is false')
  assert.equal(rwSelects[1].readOnly, undefined, 'consolidate select editable when customModelActive is false')

  // 3. P1-12 (part B) + P2-3 + P2-6 on controlled stub host
  const subscribers = new Set()
  const triggerSub = () => { for (const fn of subscribers) fn(null) }

  let settingsState = {
    customModelActive: false,
    form: { uiDensity: 'balanced', memoryRetentionDays: 30, memoryExtractChoice: FOLLOW_MODEL_VALUE, memoryConsolidateChoice: FOLLOW_MODEL_VALUE },
    extractModelOptions: [{ value: FOLLOW_MODEL_VALUE, label: 'Follow' }],
    consolidateModelOptions: [{ value: FOLLOW_MODEL_VALUE, label: 'Follow' }],
  }

  const makeGate = () => {
    let release = null
    const promise = new Promise((r) => { release = r })
    return { promise, release }
  }

  const concurrency = {
    companion: { active: 0, max: 0, gate: null, tick: 0 },
    reverie: { active: 0, max: 0, gate: null, tick: 0 },
    settings: { active: 0, max: 0, gate: null, tick: 0 },
  }

  const controlledHost = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(controlledHost.ctx, {
      openuiHandle: {
        getCardActions: () => [
          { id: 'ctrl-ins', kind: 'insert', label: 'Bad insert', text: '\u0000\u0007\u001b\r\n   ' },
          { id: 'ctrl-copy', kind: 'copy', label: 'Bad copy', text: '\u0001\u0002\t  \n' },
        ],
        subscribeCardActions: () => () => {},
      },
      companionApi: {
        subscribe(fn) {
          subscribers.add(fn)
          return () => subscribers.delete(fn)
        },
        getCompanionData: async () => {
          const c = concurrency.companion
          c.active += 1
          if (c.active > c.max) c.max = c.active
          try {
            if (c.gate) await c.gate.promise
            c.tick += 1
            return { sessionBoard: { assets: { k: { type: 'text', label: 'Tick', value: `t-${c.tick}` } } }, projectBoard: null }
          } finally {
            c.active -= 1
          }
        },
        getReverieData: async () => {
          const c = concurrency.reverie
          c.active += 1
          if (c.active > c.max) c.max = c.active
          try {
            if (c.gate) await c.gate.promise
            c.tick += 1
            return { available: true, overview: { summaryText: `Rev ${c.tick}` }, sessions: [], recentItems: [] }
          } finally {
            c.active -= 1
          }
        },
        getSettingsFormData: async () => {
          const c = concurrency.settings
          c.active += 1
          if (c.active > c.max) c.max = c.active
          try {
            if (c.gate) await c.gate.promise
            c.tick += 1
            return settingsState
          } finally {
            c.active -= 1
          }
        },
        saveSettingsPatch: () => {
          throw new Error('EACCES: read-only file system')
        },
        appendQuickNote: async () => ({ ok: true }),
        consolidateReverie: async () => ({ ok: true }),
        deleteReverieSession: async () => ({ ok: true }),
        dismissUpgradeConfirm: () => ({ ok: true }),
      },
    })

    // P2-3 (part A): sync cancel before initial fetch resolves suppresses emit on ALL 3 feeds
    for (const panelId of ['companion', 'reverie', 'settings']) {
      const gate = makeGate()
      concurrency[panelId].gate = gate
      const emitted = []
      const cancel = controlledHost.panels.get(panelId).data({ sessionId: 's-cancel' }, (d) => emitted.push(d), { locale: 'en-US' })
      assert.equal(typeof cancel, 'function', `${panelId}.data must return cancel synchronously`)
      assert.equal(typeof cancel.then, 'undefined', `${panelId}.data must NOT return a Promise`)
      cancel()
      gate.release()
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(emitted.length, 0, `${panelId}.data sync cancel before first fetch resolves must suppress emit`)
      concurrency[panelId].gate = null
      concurrency[panelId].max = 0
    }

    // P2-3 (part B): serialized push() on ALL 3 feeds (maxConcurrent === 1 and queued push flushes!)
    await Promise.all(
      ['companion', 'reverie', 'settings'].map(async (panelId) => {
        const gate = makeGate()
        concurrency[panelId].gate = gate
        concurrency[panelId].max = 0
        const emitted = []
        const cancel = controlledHost.panels.get(panelId).data({ sessionId: 's-ser' }, (d) => emitted.push(d), { locale: 'en-US' })
        try {
          // Trigger subscription while first push is blocked in-flight; wait past FEED_DEBOUNCE_MS (150ms)
          triggerSub()
          await new Promise((r) => setTimeout(r, 200))
          assert.equal(concurrency[panelId].max, 1, `${panelId}: concurrent push() must never overlap`)
          assert.equal(emitted.length, 0)

          // Unblock first push -> queued second push should run strictly after first finishes
          concurrency[panelId].gate = null
          gate.release()
          assert.equal(await waitFor(() => emitted.length >= 2), true, `${panelId}: queued push must flush after in-flight finishes`)
          assert.equal(concurrency[panelId].max, 1, `${panelId}: maxConcurrent must stay 1 across queued flush`)
        } finally {
          cancel()
        }
      }),
    )

    // P1-12 (part B): settings.data refreshes settings panel when customModelActive or model choices/options change
    const setFrames = []
    const cancelSet = controlledHost.panels.get('settings').data({}, (d) => setFrames.push(d), { locale: 'en-US' })
    try {
      assert.equal(await waitFor(() => setFrames.length >= 1), true)
      const ref0 = controlledHost.refreshes.filter((r) => r.panelId === 'settings').length

      // Change customModelActive false -> true
      settingsState = { ...settingsState, customModelActive: true }
      triggerSub()
      assert.equal(await waitFor(() => setFrames.length >= 2), true)
      const ref1 = controlledHost.refreshes.filter((r) => r.panelId === 'settings').length
      assert.equal(ref1, ref0 + 1, 'settings.data must refresh when customModelActive changes')

      // Change extractModelOptions
      settingsState = {
        ...settingsState,
        extractModelOptions: [
          { value: FOLLOW_MODEL_VALUE, label: 'Follow' },
          { value: 'deepseek::r1', label: 'DeepSeek R1' },
        ],
      }
      triggerSub()
      assert.equal(await waitFor(() => setFrames.length >= 3), true)
      const ref2 = controlledHost.refreshes.filter((r) => r.panelId === 'settings').length
      assert.equal(ref2, ref1 + 1, 'settings.data must refresh when model options change')

      // Unrelated field change (memoryRetentionDays) must NOT spuriously refresh
      settingsState = { ...settingsState, form: { ...settingsState.form, memoryRetentionDays: 60 } }
      triggerSub()
      assert.equal(await waitFor(() => setFrames.length >= 4), true)
      const ref3 = controlledHost.refreshes.filter((r) => r.panelId === 'settings').length
      assert.equal(ref3, ref2, 'settings.data must not spuriously refresh when settings shape is unchanged')
    } finally {
      cancelSet()
    }

    // P2-6: save_settings catches thrown I/O errors cleanly and returns calm toast
    const setPanel = controlledHost.panels.get('settings')
    for (const locale of ['en-US', 'zh-CN']) {
      const saveErr = await setPanel.actions.save_settings({}, { locale, value: { uiDensity: 'rich' } })
      assert.ok(saveErr && typeof saveErr.toast === 'string' && cpLen(saveErr.toast) > 0 && cpLen(saveErr.toast) <= 40)
    }

    // P2-6: run_card_action rejects control-only text for insert & copy
    const compPanel = controlledHost.panels.get('companion')
    for (const locale of ['en-US', 'zh-CN']) {
      const badIns = compPanel.actions.run_card_action({ sessionId: 's-ctrl' }, { locale, value: { actionId: 'ctrl-ins' } })
      assert.equal(badIns.insert, undefined, 'control-only insert must not emit insert effect')
      assert.ok(typeof badIns.toast === 'string' && cpLen(badIns.toast) <= 40)

      const badCopy = compPanel.actions.run_card_action({ sessionId: 's-ctrl' }, { locale, value: { actionId: 'ctrl-copy' } })
      assert.equal(Array.isArray(badCopy), false, 'control-only copy must not emit copy effect array')
      assert.ok(typeof badCopy.toast === 'string' && cpLen(badCopy.toast) <= 40)
    }
  } finally {
    controlledHost.dispose()
  }
})

test('P2-5 & P2-7: EACCES/EPERM/ENOSYS + sync spawn throw trigger pythonMissing & onUnavailableChange; configureJournalMode single export identity; strip_status omits card-action subscription', async () => {
  // P2-5: Async child.on('error') AND synchronous spawnFn throw for ENOENT, EACCES, EPERM, ENOSYS
  for (const mode of ['async', 'sync']) {
    for (const code of ['ENOENT', 'EACCES', 'EPERM', 'ENOSYS']) {
      const rtDir = makeTempDir(`ic-dshgo-p25-${mode}-${code}-`)
      const unavailableReasons = []
      const fakeSpawn = () => {
        const err = new Error(`${mode} ${code}`)
        err.code = code
        if (mode === 'sync') throw err
        return {
          stdin: { write() {}, end() {}, on() {} },
          stdout: { on() {} },
          stderr: { on() {} },
          on(ev, fn) {
            if (ev === 'error') queueMicrotask(() => fn(err))
          },
          kill() {},
        }
      }
      const rt = createMempipeRuntime({
        homeDir: rtDir,
        loadSettings: () => normalizeSettings({ memoryBoardEnabled: true }),
        pythonBin: 'python3',
        spawnFn: fakeSpawn,
        onUnavailableChange: (reason) => unavailableReasons.push(reason),
      })
      try {
        assert.equal(rt.available, true)
        await rt.list({ scopeKey: 'ws_1111111111111111' }).catch(() => {})
        assert.equal(rt.available, false, `${mode} ${code} must mark mempipe unavailable`)
        assert.equal(rt.unavailableReason, 'python-missing', `${mode} ${code} must set python-missing`)
        assert.deepEqual(unavailableReasons, ['python-missing'], `${mode} ${code} must trigger onUnavailableChange once`)
      } finally {
        await rt.close()
      }
    }
  }

  // P2-7: configureJournalMode is a single shared export identity across store.js and reverie-recent.js
  assert.strictEqual(
    configureStoreJournalMode,
    configureRecentJournalMode,
    'store.js and reverie-recent.js must export the exact same configureJournalMode function identity',
  )

  // P2-7: strip_status does NOT subscribe to card actions (dead subscription removed)
  let cardSubCalls = 0
  const stripHost = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(stripHost.ctx, {
      openuiHandle: {
        getCardActions: () => [],
        subscribeCardActions: () => {
          cardSubCalls += 1
          return () => {}
        },
      },
      companionApi: {
        subscribe: () => () => {},
        getCompanionData: async () => ({ sessionBoard: { assets: {} }, projectBoard: null }),
        getReverieData: async () => ({ available: true, overview: {}, sessions: [], recentItems: [] }),
        getSettingsFormData: async () => ({ form: {}, extractModelOptions: [], consolidateModelOptions: [] }),
        saveSettingsPatch: () => ({ ok: true }),
        appendQuickNote: async () => ({ ok: true }),
        consolidateReverie: async () => ({ ok: true }),
        deleteReverieSession: async () => ({ ok: true }),
        dismissUpgradeConfirm: () => ({ ok: true }),
      },
    })
    const unsubStrip = await stripHost.strips.get('strip_status')({ sessionId: 's1' }, () => {}, { locale: 'en-US' })
    try {
      assert.equal(cardSubCalls, 0, 'strip_status must not create a dead openuiHandle.subscribeCardActions subscription')
    } finally {
      unsubStrip()
    }
  } finally {
    stripHost.dispose()
  }
})

test('F1 (P1-5): reverie Memories tab keeps list mounted on 0-match filter across background refresh & sheet reopen, recovers cleanly on filter clear/change, and blocks confirm_delete', async () => {
  const allSessions = [
    {
      threadId: 'thr-f1-alpha',
      scopeKey: 'ws_1111111111111111',
      title: 'Alpha design review',
      subtitle: 'Discussed database indexing',
      detail: 'Alpha design review\nDiscussed database indexing',
    },
    {
      threadId: 'thr-f1-beta',
      scopeKey: 'ws_1111111111111111',
      title: 'Beta release checklist',
      subtitle: 'Prepared Android QA build',
      detail: 'Beta release checklist\nPrepared Android QA build',
    },
  ]
  let currentSessions = allSessions.slice()
  let deleteCalls = 0
  const listeners = new Set()
  const notifyAll = () => {
    for (const fn of listeners) fn(null)
  }

  const host = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(host.ctx, {
      companionApi: {
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        getCompanionData: async () => ({ sessionBoard: { assets: {} }, projectBoard: null }),
        getReverieData: async (_sid, { query = '', selectedThreadId = '' } = {}) => {
          const q = String(query || '').trim().toLowerCase()
          const filtered = q
            ? currentSessions.filter((s) => `${s.title}\n${s.detail}\n${s.threadId}`.toLowerCase().includes(q))
            : currentSessions.slice()
          const selectedSession = selectedThreadId
            ? filtered.find((s) => s.threadId === selectedThreadId) || null
            : null
          return {
            available: true,
            overview: {},
            crossProjectItems: [],
            query: String(query || ''),
            totalSessions: currentSessions.length,
            sessions: filtered,
            selectedSession,
            recentCount: 0,
            recentItems: [],
          }
        },
        getSettingsFormData: async () => ({ form: {}, extractModelOptions: [], consolidateModelOptions: [] }),
        saveSettingsPatch: () => ({ ok: true }),
        appendQuickNote: async () => ({ ok: true }),
        consolidateReverie: async () => ({ ok: true }),
        deleteReverieSession: async () => {
          deleteCalls += 1
          return { ok: true, incomplete: false }
        },
        dismissUpgradeConfirm: () => ({ ok: true }),
      },
    })

    const panel = host.panels.get('reverie')
    const scope = { sessionId: 'sess-f1' }
    const frames = []
    const initialView = await panel.view(scope, { ...V2_FULL_CAPS, locale: 'en-US' })
    const initialNodes = collectViewNodes(initialView)
    assert.deepEqual(initialNodes.filter((n) => n.type === 'list').map((n) => n.items?.$), ['data.sessionList'])
    assert.equal(initialNodes.some((n) => n.type === 'textField'), true)

    const cancelData = panel.data(scope, (d) => frames.push(d), { locale: 'en-US' })
    try {
      assert.equal(await waitFor(() => frames.length === 1), true)
      assert.equal(frames[0].sessionList.length, 2)
      assert.equal(host.refreshes.length, 0)

      // Select first item before filtering to 0 matches
      const selPatch = await panel.actions.select_session(scope, {
        locale: 'en-US',
        value: { threadId: 'thr-f1-alpha', scopeKey: 'ws_1111111111111111' },
      })
      assert.equal(selPatch.patch.selectedTitle, 'Alpha design review')

      // 1. Filter to 0 matches: returns ONLY { patch } (no query, no toast), clears selection, shows no-match guidance
      const zeroRes = await panel.actions.filter(scope, { locale: 'en-US', value: 'zzz-no-match' })
      assert.deepEqual(Object.keys(zeroRes), ['patch'])
      assert.equal('query' in zeroRes.patch, false, 'filter patch must omit query')
      assert.deepEqual(zeroRes.patch.sessionList, [])
      assert.equal(zeroRes.patch.selectedTitle, 'No matching memories')
      assert.ok(zeroRes.patch.selectedDetail.includes('clear the filter'))

      // Confirm zh-CN no-match guidance as well
      const zeroResZh = await panel.actions.filter(scope, { locale: 'zh-CN', value: 'zzz-no-match' })
      assert.deepEqual(Object.keys(zeroResZh), ['patch'])
      assert.deepEqual(zeroResZh.patch.sessionList, [])
      assert.equal(zeroResZh.patch.selectedTitle, '没有找到匹配的记忆')
      assert.ok(zeroResZh.patch.selectedDetail.includes('清空筛选'))

      // confirm_delete MUST still block when !ui.selectedThreadId
      const blockedDel = await panel.actions.confirm_delete(scope, { locale: 'en-US', value: { confirmed: true } })
      assert.equal(blockedDel.pending, undefined, 'confirm_delete must not start deferred delete when filtered to 0 matches')
      assert.equal(blockedDel.toast, 'Select a memory item first')
      assert.equal(deleteCalls, 0)

      // 2. Background refresh fires while filtered to 0 matches -> MUST NOT unmount list or trigger dshGo.refresh
      notifyAll()
      assert.equal(await waitFor(() => frames.length === 2), true)
      assert.deepEqual(frames[1].sessionList, [])
      assert.equal(frames[1].selectedTitle, 'No matching memories')
      assert.equal(host.refreshes.filter((r) => r.panelId === 'reverie').length, 0, '0-match filter must not flip reverieShapeSig on background refresh')

      // 3. Sheet reopens while filtered to 0 matches -> view MUST keep textField, list(data.sessionList), and confirm_delete mounted
      const reopenedView = await panel.view(scope, { ...V2_FULL_CAPS, locale: 'en-US' })
      assertViewStyleCompliance(reopenedView, 'f1-reopened-zero-match')
      const reopenedNodes = collectViewNodes(reopenedView)
      assert.equal(reopenedNodes.some((n) => n.type === 'textField'), true, 'reopened view keeps filter textField mounted')
      assert.deepEqual(
        reopenedNodes.filter((n) => n.type === 'list').map((n) => n.items?.$),
        ['data.sessionList'],
        'reopened view keeps list(data.sessionList) mounted so filter clear recovers cleanly',
      )
      assert.equal(reopenedNodes.some((n) => n.type === 'confirm' && n.id === 'confirm_delete'), true)

      // 4. Clear filter -> list & all items + default selection guidance recover cleanly via { patch } alone
      const clearRes = await panel.actions.filter(scope, { locale: 'en-US', value: '' })
      assert.deepEqual(Object.keys(clearRes), ['patch'])
      assert.equal('query' in clearRes.patch, false)
      assert.equal(clearRes.patch.sessionList.length, 2)
      assert.deepEqual(
        clearRes.patch.sessionList.map((item) => item.action.args.threadId),
        ['thr-f1-alpha', 'thr-f1-beta'],
      )
      assert.equal(clearRes.patch.selectedTitle, 'Tap a chat above to inspect or remove it')

      // 5. Change filter to match single item -> recovers cleanly and can select that item
      const betaRes = await panel.actions.filter(scope, { locale: 'en-US', value: 'beta' })
      assert.equal(betaRes.patch.sessionList.length, 1)
      assert.equal(betaRes.patch.sessionList[0].action.args.threadId, 'thr-f1-beta')
      const selBeta = await panel.actions.select_session(scope, {
        locale: 'en-US',
        value: { threadId: 'thr-f1-beta', scopeKey: 'ws_1111111111111111' },
      })
      assert.equal(selBeta.patch.selectedTitle, 'Beta release checklist')

      // 6. When totalSessions actually drops to 0, background refresh DOES flip shape sig and view shows emptyState
      currentSessions = []
      notifyAll()
      assert.equal(await waitFor(() => frames.length === 3), true)
      assert.equal(host.refreshes.filter((r) => r.panelId === 'reverie').length, 1, 'totalSessions 2 -> 0 must refresh view to emptyState')
      const emptyAfterDeleteView = await panel.view(scope, { ...V2_FULL_CAPS, locale: 'en-US' })
      const emptyNodes = collectViewNodes(emptyAfterDeleteView)
      assert.equal(emptyNodes.some((n) => n.type === 'list'), false)
      assert.equal(emptyNodes.some((n) => n.type === 'textField'), false)
      assert.equal(emptyNodes.filter((n) => n.type === 'emptyState').length, 3)
    } finally {
      cancelData()
    }
  } finally {
    host.dispose()
  }
})

test('F2 (P1-11): runDeleteMemorySession commits zero persisted mutations on upfront worker crash (exit 1), keeps session visible/retryable, and succeeds on retry', async () => {
  const prevHome = process.env.DSH_HOME
  const prevPy = process.env.DAYBREAK_PYTHON
  const dshHome = makeTempDir('ic-dshgo-f2-')
  const wsDir = makeTempDir('ic-dshgo-f2-ws-')
  const binDir = makeTempDir('ic-dshgo-f2-bin-')
  process.env.DSH_HOME = dshHome

  const realPython = resolvePythonBinary('python3')
  const failMarkerPath = join(binDir, 'fail-write-once.flag')
  const fakePyPath = join(binDir, 'fail-once-python.sh')
  const shellQuote = (p) => `'${String(p).replace(/'/g, "'\\''")}'`
  writeFileSync(
    fakePyPath,
    [
      '#!/bin/sh',
      'case "$*" in',
      '  *"--role write"*)',
      `    if [ -f ${shellQuote(failMarkerPath)} ]; then`,
      '      IFS= read -r _line || true',
      `      rm -f ${shellQuote(failMarkerPath)}`,
      '      exit 1',
      '    fi',
      '    ;;',
      'esac',
      `exec ${shellQuote(realPython)} "$@"`,
      '',
    ].join('\n'),
    'utf8',
  )
  chmodSync(fakePyPath, 0o755)
  process.env.DAYBREAK_PYTHON = fakePyPath

  const targetSid = 'thr-f2-upfront-crash'
  const scopeA = scopeKeyForWorkspacePath(wsDir)
  const nextRootDir = join(dshHome, 'storages', 'immersive-companion', 'memory', 'next')
  const sidecarDir = join(nextRootDir, 'scopes', scopeA, 'memories_v2', 'rollout_summaries')
  const sidecarPath = join(sidecarDir, `${targetSid}.md`)
  const globalProfilePath = join(nextRootDir, 'global_profile.md')
  mkdirSync(sidecarDir, { recursive: true })
  writeFileSync(
    sidecarPath,
    [
      `thread_id: ${targetSid}`,
      'updated_at: 2026-12-27T10:00:00Z',
      '---',
      '# Crash Safety Session',
      'Important project detail that must survive an upfront delete worker crash.',
      '',
    ].join('\n'),
    'utf8',
  )

  // Seed control.sqlite with recent turn, usage spool, scope metadata, and pre-v030 marker
  const seedRecent = createReverieRecent({ nextRootDir })
  seedRecent.upsertScope({ scopeKey: scopeA, kind: 'workspace', rootPath: wsDir, displayName: 'Crash Safety WS' })
  seedRecent.recordSessionScope(targetSid, scopeA, { kind: 'workspace', rootPath: wsDir })
  const capRes = seedRecent.captureHumanMessage({
    scopeKey: scopeA,
    sessionId: targetSid,
    text: 'Recent note remembered from crash safety session',
  })
  assert.equal(capRes.stored, true)
  seedRecent.spoolUsageEvent({
    scopeKey: scopeA,
    callerSessionId: targetSid,
    threadId: targetSid,
    eventKind: 'l1_inject',
  })
  seedRecent.addPreV030ThreadIds([targetSid])

  // Verify read-only peekRecentTextsForSession helper does NOT delete recent_turns or usage_spool
  const peekedBefore = seedRecent.peekRecentTextsForSession(targetSid)
  assert.deepEqual(peekedBefore, ['Recent note remembered from crash safety session'])
  assert.equal(seedRecent.countActiveRecent(scopeA), 1, 'peekRecentTextsForSession must be read-only')
  assert.equal(seedRecent.getUnflushedUsage(scopeA).length, 1, 'peekRecentTextsForSession must not touch usage_spool')
  seedRecent.close()

  const workspace = { id: 'ws-f2', title: 'Crash Safety WS', path: wsDir }
  const host = createMockCordisHost({ withDshGo: true, workspace })
  host.sessionMap.set('sess-f2-viewer', { id: 'sess-f2-viewer', cwd: wsDir, header: { cwd: wsDir } })

  try {
    const companionApi = registerLedger(host.ctx)
    registerDshGo(host.ctx, { companionApi })

    const beforeData = await companionApi.getReverieData('sess-f2-viewer')
    assert.equal(beforeData.totalSessions, 1)
    assert.equal(beforeData.sessions.length, 1)
    assert.equal(beforeData.sessions[0].threadId, targetSid)

    // 1. Direct API upfront crash: fail-once marker causes write worker exit 1
    writeFileSync(failMarkerPath, '1', 'utf8')
    const directCrash = await companionApi.deleteReverieSession('sess-f2-viewer', {
      scopeKey: scopeA,
      threadId: targetSid,
    })
    assert.equal(directCrash.ok, false)
    assert.equal(directCrash.incomplete, false, 'upfront worker exit 1 must return incomplete: false')
    assert.equal(directCrash.error, 'worker_exited')

    // Assert ZERO persisted mutations after direct upfront crash
    const checkAfterDirect = createReverieRecent({ nextRootDir })
    try {
      assert.equal(checkAfterDirect.isDenied(targetSid, 'session'), false, 'isDeniedNow must stay false on upfront worker crash')
      assert.deepEqual(
        checkAfterDirect.peekRecentTextsForSession(targetSid),
        ['Recent note remembered from crash safety session'],
        'recent_turns must stay intact on upfront worker crash',
      )
      assert.equal(checkAfterDirect.getUnflushedUsage(scopeA).length, 1, 'usage_spool must stay intact on upfront worker crash')
      assert.equal(checkAfterDirect.getMeta('legacy_root_tainted', ''), '', 'legacy_root_tainted must not be mutated on upfront worker crash')
    } finally {
      checkAfterDirect.close()
    }
    assert.equal(existsSync(sidecarPath), true, 'sidecar file must stay intact on upfront worker crash')
    assert.equal(existsSync(globalProfilePath), false, 'global_profile.md must not be persisted on upfront worker crash')

    const visibleAfterDirect = await companionApi.getReverieData('sess-f2-viewer')
    assert.equal(visibleAfterDirect.totalSessions, 1, 'session must remain visible after upfront worker crash')
    assert.equal(visibleAfterDirect.sessions[0].threadId, targetSid)

    // 2. End-to-end dsh-Go confirm_delete upfront crash -> matches toast, keeps selection & zero persisted mutations
    const reveriePanel = host.panels.get('reverie')
    const scope = { sessionId: 'sess-f2-viewer' }
    const selRes = await reveriePanel.actions.select_session(scope, {
      locale: 'zh-CN',
      value: { threadId: targetSid, scopeKey: scopeA },
    })
    assert.equal(selRes.patch.selectedTitle, 'Crash Safety Session')

    writeFileSync(failMarkerPath, '1', 'utf8')
    const crashDeferred = await reveriePanel.actions.confirm_delete(scope, {
      locale: 'zh-CN',
      value: { confirmed: true },
    })
    assert.ok(crashDeferred && typeof crashDeferred.result === 'function')
    const crashEffects = await crashDeferred.result(new AbortController().signal)
    const crashToast = crashEffects.find((e) => e && e.type === 'toast')
    const crashPatch = crashEffects.find((e) => e && e.type === 'patch')
    assert.ok(crashToast, 'confirm_delete upfront crash must return a toast')
    assert.equal(crashToast.text, '暂时无法删除这段记忆')
    assert.ok(crashPatch && Array.isArray(crashPatch.data.sessionList) && crashPatch.data.sessionList.length === 1, 'session remains listed in UI patch after upfront crash')

    const checkAfterUiCrash = createReverieRecent({ nextRootDir })
    try {
      assert.equal(checkAfterUiCrash.isDenied(targetSid, 'session'), false)
      assert.deepEqual(
        checkAfterUiCrash.peekRecentTextsForSession(targetSid),
        ['Recent note remembered from crash safety session'],
      )
      assert.equal(checkAfterUiCrash.getMeta('legacy_root_tainted', ''), '')
    } finally {
      checkAfterUiCrash.close()
    }
    assert.equal(existsSync(sidecarPath), true)

    // 3. User retry after brief 2nd-crash backoff (without re-selecting, because selection stayed intact on incomplete: false) succeeds cleanly!
    await new Promise((r) => setTimeout(r, 260))
    const retryDeferred = await reveriePanel.actions.confirm_delete(scope, {
      locale: 'zh-CN',
      value: { confirmed: true },
    })
    assert.ok(retryDeferred && typeof retryDeferred.result === 'function', 'selection stayed intact so user can immediately retry confirm_delete')
    const retryEffects = await retryDeferred.result(new AbortController().signal)
    const retryToast = retryEffects.find((e) => e && e.type === 'toast')
    const retryPatch = retryEffects.find((e) => e && e.type === 'patch')
    assert.ok(retryToast)
    assert.equal(retryToast.text, '已删除这段对话记忆')
    assert.ok(retryPatch && Array.isArray(retryPatch.data.sessionList) && retryPatch.data.sessionList.length === 0)

    const checkAfterRetry = createReverieRecent({ nextRootDir })
    try {
      assert.equal(checkAfterRetry.isDenied(targetSid, 'session'), true, 'retry must deny targetSid after mempipe.deleteSession succeeds')
      assert.deepEqual(checkAfterRetry.peekRecentTextsForSession(targetSid), [], 'retry must delete recent_turns')
      assert.equal(checkAfterRetry.getUnflushedUsage(scopeA).length, 0, 'retry must delete usage_spool')
      assert.equal(checkAfterRetry.getMeta('legacy_root_tainted', ''), '0', 'pre-v030 legacy_root_tainted must be cleared after successful legacy purge')
    } finally {
      checkAfterRetry.close()
    }
    assert.equal(existsSync(sidecarPath), false, 'sidecar file must be removed on successful retry')
    const afterRetryData = await companionApi.getReverieData('sess-f2-viewer')
    assert.equal(afterRetryData.totalSessions, 0)
    assert.equal(afterRetryData.sessions.length, 0)
  } finally {
    await host.disposeAsync()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevPy === undefined) delete process.env.DAYBREAK_PYTHON
    else process.env.DAYBREAK_PYTHON = prevPy
  }
})

test('F1 concurrency & lifecycle: out-of-order filter, in-flight data push vs typing, stale query reset across 1->0->1, double-tap confirm_delete guard, and type/surrogate boundaries', async () => {
  // 1. Edge cases: non-number totalSessions (e.g. boolean true) must NOT falsely report hasAnySessions: true
  assert.equal(
    getReverieViewState({ available: true, overview: {}, totalSessions: true, sessions: [], recentItems: [] }, 'en-US').hasAnySessions,
    false,
  )
  assert.equal(
    getReverieViewState({ available: true, overview: {}, totalSessions: -1, sessions: [], recentItems: [] }, 'en-US').hasAnySessions,
    false,
  )

  let currentSessions = [
    {
      threadId: 'thr-race-alpha',
      scopeKey: 'ws_1111111111111111',
      title: 'Alpha architecture',
      subtitle: 'Alpha notes',
      detail: 'Alpha architecture\nAlpha notes',
    },
    {
      threadId: 'thr-race-beta',
      scopeKey: 'ws_1111111111111111',
      title: 'Beta launch',
      subtitle: 'Beta notes',
      detail: 'Beta launch\nBeta notes',
    },
  ]
  const listeners = new Set()
  const notifyAll = () => {
    for (const fn of listeners) fn(null)
  }

  let gateForQuery = null
  let gateRelease = null
  let deleteCalls = 0
  let deleteGate = null
  let lastSeenQuery = ''

  const host = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(host.ctx, {
      companionApi: {
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        getCompanionData: async () => ({ sessionBoard: { assets: {} }, projectBoard: null }),
        getReverieData: async (_sid, { query = '', selectedThreadId = '' } = {}) => {
          lastSeenQuery = String(query || '')
          if (gateForQuery !== null && query === gateForQuery) {
            const p = new Promise((r) => { gateRelease = r })
            gateForQuery = null
            await p
          }
          const q = String(query || '').trim().toLowerCase()
          const filtered = q
            ? currentSessions.filter((s) => `${s.title}\n${s.detail}\n${s.threadId}`.toLowerCase().includes(q))
            : currentSessions.slice()
          const selectedSession = selectedThreadId
            ? filtered.find((s) => s.threadId === selectedThreadId) || null
            : null
          return {
            available: true,
            overview: {},
            crossProjectItems: [],
            query: String(query || ''),
            totalSessions: currentSessions.length,
            sessions: filtered,
            selectedSession,
            recentCount: 0,
            recentItems: [],
          }
        },
        getSettingsFormData: async () => ({ form: {}, extractModelOptions: [], consolidateModelOptions: [] }),
        saveSettingsPatch: () => ({ ok: true }),
        appendQuickNote: async () => ({ ok: true }),
        consolidateReverie: async () => ({ ok: true }),
        deleteReverieSession: async (_sid, { threadId }) => {
          deleteCalls += 1
          if (deleteGate) {
            const g = deleteGate
            deleteGate = null
            await g
          }
          currentSessions = currentSessions.filter((s) => s.threadId !== threadId)
          notifyAll()
          return { ok: true, incomplete: false }
        },
        dismissUpgradeConfirm: () => ({ ok: true }),
      },
    })

    const panel = host.panels.get('reverie')
    const scope = { sessionId: 'sess-f1-race' }
    const frames = []
    const cancelData = panel.data(scope, (d) => frames.push(d), { locale: 'en-US' })
    try {
      assert.equal(await waitFor(() => frames.length === 1), true)
      assert.equal(frames[0].sessionList.length, 2)

      // 2. Out-of-order actions.filter: slow 'alpha' resolves AFTER fast 'zzz' -> returns no-op { patch: {} }
      await panel.actions.select_session(scope, {
        locale: 'en-US',
        value: { threadId: 'thr-race-alpha', scopeKey: 'ws_1111111111111111' },
      })
      gateForQuery = 'alpha'
      const slowFilterPromise = panel.actions.filter(scope, { locale: 'en-US', value: 'alpha' })
      await new Promise((r) => setTimeout(r, 10))
      const fastZeroRes = await panel.actions.filter(scope, { locale: 'en-US', value: 'zzz' })
      assert.deepEqual(fastZeroRes.patch.sessionList, [])
      assert.equal(fastZeroRes.patch.selectedTitle, 'No matching memories')
      gateRelease()
      const staleSlowRes = await slowFilterPromise
      assert.deepEqual(staleSlowRes, { patch: {} }, 'superseded out-of-order filter must return no-op { patch: {} }')

      // 3. In-flight reverie.data push() racing with actions.filter -> MUST NOT emit stale query/list; re-fetches with latest query
      gateForQuery = 'zzz'
      notifyAll() // triggers debounced push() for current query 'zzz'
      assert.equal(await waitFor(() => typeof gateRelease === 'function'), true)
      const releaseStalePush = gateRelease
      gateRelease = null
      const framesBeforeRace = frames.length
      // User clears filter while background push for 'zzz' is still in flight
      const clearRes = await panel.actions.filter(scope, { locale: 'en-US', value: '' })
      assert.equal(clearRes.patch.sessionList.length, 2)
      releaseStalePush()
      // Next emitted frame MUST be the re-fetched frame for query '', NEVER stale query 'zzz'!
      assert.equal(await waitFor(() => frames.length > framesBeforeRace), true)
      const latestFrame = frames[frames.length - 1]
      assert.equal(latestFrame.query, '', 'in-flight background push must not clobber active filter query with stale draft')
      assert.equal(latestFrame.sessionList.length, 2)

      // 4. Emoji surrogate boundary at 80 codepoints in actions.filter
      const longEmojiQuery = 'a'.repeat(79) + '🚀' + 'tail'
      await panel.actions.filter(scope, { locale: 'en-US', value: longEmojiQuery })
      assert.equal(Array.from(lastSeenQuery).length, 80)
      assert.equal(lastSeenQuery.endsWith('🚀'), true, '80-codepoint filter slice must not split UTF-16 surrogate pairs')
      await panel.actions.filter(scope, { locale: 'en-US', value: '' })

      // 5. Rapid double-tap on confirm_delete while delete #1 is in flight blocks duplicate deleteReverieSession
      await panel.actions.select_session(scope, {
        locale: 'en-US',
        value: { threadId: 'thr-race-beta', scopeKey: 'ws_1111111111111111' },
      })
      let releaseDelete = null
      deleteGate = new Promise((r) => { releaseDelete = r })
      const del1 = await panel.actions.confirm_delete(scope, { locale: 'en-US', value: { confirmed: true } })
      const del1Promise = del1.result(new AbortController().signal)
      assert.equal(await waitFor(() => deleteCalls === 1), true)
      const del2 = await panel.actions.confirm_delete(scope, { locale: 'en-US', value: { confirmed: true } })
      assert.equal(del2.pending, undefined, 'concurrent double-tap while delete is in flight must not start second deferred delete')
      assert.equal(del2.toast, 'Deletion already in progress')
      assert.equal(deleteCalls, 1)
      releaseDelete()
      await del1Promise
      assert.equal(currentSessions.length, 1)

      // 6. Stale ui.query across totalSessions 1 -> 0 -> 1:
      // Filter 'alpha', delete the last session ('thr-race-alpha') -> totalSessions becomes 0 -> ui.query clears!
      // Later consolidate a brand-new non-matching session ('Gamma') -> appears immediately without stale 'alpha' trap!
      await panel.actions.filter(scope, { locale: 'en-US', value: 'alpha' })
      await panel.actions.select_session(scope, {
        locale: 'en-US',
        value: { threadId: 'thr-race-alpha', scopeKey: 'ws_1111111111111111' },
      })
      const framesBeforeLastDel = frames.length
      const delLast = await panel.actions.confirm_delete(scope, { locale: 'en-US', value: { confirmed: true } })
      const delLastEffs = await delLast.result(new AbortController().signal)
      const delLastPatch = delLastEffs.find((e) => e && e.type === 'patch')
      assert.equal(delLastPatch.data.query, '', 'deleting last session clears stale query when totalSessions drops to 0')
      assert.equal(await waitFor(() => frames.length > framesBeforeLastDel && host.refreshes.filter((r) => r.panelId === 'reverie').length >= 1), true)

      const refreshesBeforeNew = host.refreshes.filter((r) => r.panelId === 'reverie').length
      const framesBeforeNew = frames.length
      currentSessions = [
        {
          threadId: 'thr-race-gamma',
          scopeKey: 'ws_1111111111111111',
          title: 'Gamma fresh memory',
          subtitle: 'Does not contain old alpha filter',
          detail: 'Gamma fresh memory\nDoes not contain old alpha filter',
        },
      ]
      notifyAll()
      assert.equal(await waitFor(() => frames.length > framesBeforeNew && host.refreshes.filter((r) => r.panelId === 'reverie').length > refreshesBeforeNew), true)
      const afterNewFrame = frames[frames.length - 1]
      assert.equal(afterNewFrame.query, '', 'stale query must stay cleared when totalSessions grows from 0 -> 1')
      assert.equal(afterNewFrame.sessionList.length, 1, 'new non-matching session must be immediately visible')
      assert.equal(afterNewFrame.sessionList[0].action.args.threadId, 'thr-race-gamma')
    } finally {
      cancelData()
    }
  } finally {
    host.dispose()
  }
})

test('F2 multi-scope partial worker crash (scopeA crash + scopeB ok, and scopeA ok + scopeB crash) enqueues durable delete_scope retry and resolves cleanly', async () => {
  const prevHome = process.env.DSH_HOME
  const prevPy = process.env.DAYBREAK_PYTHON
  const dshHome = makeTempDir('ic-dshgo-f2-multi-')
  const wsDirA = makeTempDir('ic-dshgo-f2-wsa-')
  const wsDirB = makeTempDir('ic-dshgo-f2-wsb-')
  const binDir = makeTempDir('ic-dshgo-f2-multibin-')
  process.env.DSH_HOME = dshHome

  const realPython = resolvePythonBinary('python3')
  const failCountPath = join(binDir, 'fail-on-call.txt')
  const proxyPyPath = join(binDir, 'fail-nth-proxy.py')
  const fakePyPath = join(binDir, 'fail-nth-write-python.sh')
  const shellQuote = (p) => `'${String(p).replace(/'/g, "'\\''")}'`
  writeFileSync(
    proxyPyPath,
    [
      'import json, os, subprocess, sys, threading',
      `fail_file = ${JSON.stringify(failCountPath)}`,
      `real_py = ${JSON.stringify(realPython)}`,
      'args = sys.argv[1:]',
      'proc = subprocess.Popen([real_py, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=sys.stderr)',
      'def pump_out():',
      '    while True:',
      '        line = proc.stdout.readline()',
      '        if not line:',
      '            break',
      '        sys.stdout.buffer.write(line)',
      '        sys.stdout.buffer.flush()',
      't = threading.Thread(target=pump_out, daemon=True)',
      't.start()',
      'for raw in sys.stdin.buffer:',
      '    try:',
      '        msg = json.loads(raw.decode("utf-8"))',
      '    except Exception:',
      '        msg = {}',
      '    if msg.get("method") == "delete_session" and os.path.exists(fail_file):',
      '        try:',
      '            n = int(open(fail_file, "r", encoding="utf-8").read().strip() or "0")',
      '        except Exception:',
      '            n = 0',
      '        if n == 1:',
      '            try:',
      '                os.remove(fail_file)',
      '            except OSError:',
      '                pass',
      '            proc.kill()',
      '            proc.wait()',
      '            sys.exit(1)',
      '        elif n > 1:',
      '            open(fail_file, "w", encoding="utf-8").write(str(n - 1))',
      '    proc.stdin.write(raw)',
      '    proc.stdin.flush()',
      'proc.stdin.close()',
      't.join(timeout=5)',
      'sys.exit(proc.wait())',
      '',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(
    fakePyPath,
    [
      '#!/bin/sh',
      'case "$*" in',
      '  *"--role write"*)',
      `    exec ${shellQuote(realPython)} -u ${shellQuote(proxyPyPath)} "$@"`,
      '    ;;',
      'esac',
      `exec ${shellQuote(realPython)} "$@"`,
      '',
    ].join('\n'),
    'utf8',
  )
  chmodSync(fakePyPath, 0o755)
  process.env.DAYBREAK_PYTHON = fakePyPath

  const scopeA = scopeKeyForWorkspacePath(wsDirA)
  const scopeB = scopeKeyForWorkspacePath(wsDirB)
  const nextRootDir = join(dshHome, 'storages', 'immersive-companion', 'memory', 'next')
  const writeSidecar = (scopeKey, tid, title) => {
    const dir = join(nextRootDir, 'scopes', scopeKey, 'memories_v2', 'rollout_summaries')
    mkdirSync(dir, { recursive: true })
    const fp = join(dir, `${tid}.md`)
    writeFileSync(fp, `thread_id: ${tid}\nupdated_at: 2026-12-27T10:00:00Z\n---\n# ${title}\nDetail for ${tid}\n`, 'utf8')
    return fp
  }

  const tid1 = 'thr-f2-multi-a-crash'
  const tid2 = 'thr-f2-multi-b-crash'
  const sc1A = writeSidecar(scopeA, tid1, 'Multi Crash A1')
  const sc1B = writeSidecar(scopeB, tid1, 'Multi Crash B1')
  const sc2A = writeSidecar(scopeA, tid2, 'Multi Crash A2')
  const sc2B = writeSidecar(scopeB, tid2, 'Multi Crash B2')

  const seed = createReverieRecent({ nextRootDir })
  // Null/empty guard check on peekRecentTextsForSession / deleteRecentForSession
  assert.deepEqual(seed.peekRecentTextsForSession(null), [])
  assert.deepEqual(seed.peekRecentTextsForSession(''), [])
  assert.deepEqual(seed.deleteRecentForSession(''), { deletedTurns: 0, extraTexts: [] })

  seed.upsertScope({ scopeKey: scopeA, kind: 'workspace', rootPath: wsDirA, displayName: 'WS A' })
  seed.upsertScope({ scopeKey: scopeB, kind: 'workspace', rootPath: wsDirB, displayName: 'WS B' })
  for (const tid of [tid1, tid2]) {
    seed.recordSessionScope(tid, scopeA, { kind: 'workspace', rootPath: wsDirA })
    seed.recordSessionScope(tid, scopeB, { kind: 'workspace', rootPath: wsDirB })
    seed.captureHumanMessage({ scopeKey: scopeA, sessionId: tid, text: `Recent text for ${tid}` })
  }
  seed.addPreV030ThreadIds([tid1])
  seed.close()

  const host = createMockCordisHost({ withDshGo: true, workspace: { id: 'ws-a', title: 'WS A', path: wsDirA } })
  try {
    const companionApi = registerLedger(host.ctx)

    // Case A: 1st delete_session (scopeA) crashes with exit 1; 2nd (scopeB) respawns immediately (backoff=0) and succeeds!
    writeFileSync(failCountPath, '1', 'utf8')
    const res1 = await companionApi.deleteReverieSession('', { scopeKey: scopeA, threadId: tid1 })
    assert.equal(res1.ok, false)
    assert.equal(res1.incomplete, true, 'partial multi-scope delete (scopeA crash, scopeB ok) must report incomplete: true')
    assert.equal(existsSync(sc1B), false, 'scopeB sidecar must be removed')
    assert.equal(existsSync(sc1A), true, 'scopeA sidecar remains until background retry runs')

    const chk1 = createReverieRecent({ nextRootDir })
    try {
      assert.equal(chk1.isDenied(tid1, 'session'), true, 'target is denied once scopeB succeeded')
      assert.deepEqual(chk1.peekRecentTextsForSession(tid1), [], 'recent turns deleted once scopeB succeeded')
      assert.equal(chk1.getMeta('legacy_root_tainted', ''), '1', 'legacy_root_tainted must stay 1 while scopeA delete_scope is still pending')
      const pending1 = chk1.listPendingDeletePropagations()
      const rowA = pending1.find((p) => p.scopeKey === scopeA && p.sourceThreadId === tid1)
      assert.ok(rowA, `expected pending delete_scope row for (${scopeA}, ${tid1}), got ${JSON.stringify(pending1)}`)
      assert.equal(rowA.stage, 'delete_scope')
    } finally {
      chk1.close()
    }

    // Background retry (via consolidateReverie -> retryPendingDeletePropagations) MUST delete scopeA cleanly & clear legacy_root_tainted!
    await companionApi.consolidateReverie('', { scopeKey: scopeA })
    assert.equal(existsSync(sc1A), false, 'background delete_scope retry must remove scopeA sidecar')
    const chk1After = createReverieRecent({ nextRootDir })
    try {
      const stillPending = chk1After.listPendingDeletePropagations().filter((p) => p.sourceThreadId === tid1)
      assert.equal(stillPending.length, 0, 'delete_scope pending row must resolve to done after retry')
      assert.equal(chk1After.getMeta('legacy_root_tainted', ''), '0', 'legacy_root_tainted must clear to 0 once all scopes finish')
    } finally {
      chk1After.close()
    }

    // Case B: 1st delete_session (scopeA) succeeds; 2nd (scopeB) crashes with exit 1!
    writeFileSync(failCountPath, '2', 'utf8')
    const res2 = await companionApi.deleteReverieSession('', { scopeKey: scopeA, threadId: tid2 })
    assert.equal(res2.ok, false)
    assert.equal(res2.incomplete, true, 'partial multi-scope delete (scopeA ok, scopeB crash) must report incomplete: true')
    assert.equal(existsSync(sc2A), false, 'scopeA sidecar must be removed')
    assert.equal(existsSync(sc2B), true, 'scopeB sidecar remains until background retry runs')

    const chk2 = createReverieRecent({ nextRootDir })
    try {
      const pending2 = chk2.listPendingDeletePropagations()
      const rowB = pending2.find((p) => p.scopeKey === scopeB && p.sourceThreadId === tid2)
      assert.ok(rowB, `expected pending delete_scope row for (${scopeB}, ${tid2}), got ${JSON.stringify(pending2)}`)
      assert.equal(rowB.stage, 'delete_scope')
    } finally {
      chk2.close()
    }

    await companionApi.consolidateReverie('', { scopeKey: scopeB })
    assert.equal(existsSync(sc2B), false, 'background delete_scope retry must remove scopeB sidecar')
    const chk2After = createReverieRecent({ nextRootDir })
    try {
      assert.equal(chk2After.listPendingDeletePropagations().filter((p) => p.sourceThreadId === tid2).length, 0)
    } finally {
      chk2After.close()
    }
  } finally {
    await host.disposeAsync()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevPy === undefined) delete process.env.DAYBREAK_PYTHON
    else process.env.DAYBREAK_PYTHON = prevPy
  }
})

test('real-device UI polish: single-line defaultScope label, compact progress ring caption, and single open_reverie action in empty Companion view', () => {
  // 1. defaultScope segmented options stay compact & single-line
  const zhSettingsView = buildSettingsView({ ...V2_FULL_CAPS, locale: 'zh-CN' }, { form: {} })
  const zhDefaultScope = collectViewNodes(zhSettingsView).find(
    (n) => n.type === 'segmented' && n.bind === 'data.defaultScope',
  )
  assert.ok(zhDefaultScope, 'zh settings view must include defaultScope segmented control')
  assert.deepEqual(
    zhDefaultScope.options.map((o) => o.label),
    ['仅本对话', '项目共用', '记忆板'],
  )

  const enSettingsView = buildSettingsView({ ...V2_FULL_CAPS, locale: 'en-US' }, { form: {} })
  const enDefaultScope = collectViewNodes(enSettingsView).find(
    (n) => n.type === 'segmented' && n.bind === 'data.defaultScope',
  )
  assert.ok(enDefaultScope, 'en settings view must include defaultScope segmented control')
  assert.deepEqual(
    enDefaultScope.options.map((o) => o.label),
    ['This chat', 'Project', 'Memory'],
  )

  // 2. Compact ring captions while keeping descriptive progressLabel for v1 / summary
  const idleData = buildCompanionPanelData({ sessionBoard: { assets: {} }, projectBoard: { assets: {} } }, [], 'zh-CN')
  assert.equal(idleData.sessionProgressRingCaption, '—')
  assert.equal(idleData.projectProgressRingCaption, '—')
  assert.equal(idleData.sessionProgressLabel, '暂无进行中任务')

  const smallRatioData = buildCompanionPanelData(
    {
      sessionBoard: { assets: { dsh_live_progress: { type: 'progress', value: { current: 3, total: 6 } } } },
      projectBoard: { assets: { dsh_live_progress: { type: 'progress', value: { current: 3, total: 6 } } } },
    },
    [],
    'zh-CN',
  )
  assert.equal(smallRatioData.sessionProgressRingCaption, '3/6')
  assert.equal(smallRatioData.projectProgressRingCaption, '3/6')
  assert.equal(smallRatioData.sessionProgressLabel, '已完成 3/6')

  const largeRatioData = buildCompanionPanelData(
    {
      sessionBoard: { assets: { dsh_live_progress: { type: 'progress', value: { current: 1200, total: 2400 } } } },
      projectBoard: { assets: { dsh_live_progress: { type: 'progress', value: { current: 1200, total: 2400 } } } },
    },
    [],
    'zh-CN',
  )
  assert.equal(largeRatioData.sessionProgressRingCaption, '50%')
  assert.equal(largeRatioData.projectProgressRingCaption, '50%')
  assert.equal(largeRatioData.sessionProgressLabel, '已完成 1200/2400')

  // 3. Companion v2 view binds ring captions to compact fields & has only 1 open_reverie action when empty
  const emptyCompView = buildCompanionView({ ...V2_FULL_CAPS, locale: 'zh-CN' }, getCompanionViewState({}, [], 'zh-CN'))
  const compNodes = collectViewNodes(emptyCompView)
  const rings = compNodes.filter((n) => n.type === 'progress' && n.shape === 'ring')
  assert.equal(rings.length, 2)
  assert.deepEqual(rings[0].caption, { $: 'data.sessionProgressRingCaption' })
  assert.deepEqual(rings[1].caption, { $: 'data.projectProgressRingCaption' })

  const emptyStates = compNodes.filter((n) => n.type === 'emptyState')
  assert.equal(emptyStates.length, 3)
  assert.equal(emptyStates.every((n) => n.action === undefined), true, 'emptyStates must not duplicate the footer open_reverie button')

  const openReverieActions = []
  for (const n of compNodes) {
    if (n.type === 'actions' && Array.isArray(n.items)) {
      for (const item of n.items) {
        if (item.action === 'open_reverie' || item.action?.id === 'open_reverie') openReverieActions.push(item)
      }
    }
    if (n.action === 'open_reverie' || n.action?.id === 'open_reverie') openReverieActions.push(n.action)
  }
  assert.equal(openReverieActions.length, 1, 'empty companion view must expose exactly one open_reverie action')
})

test('real-device UI polish round 2: deduplicate leading render_ui card Title & compact REVERIE list timestamps', () => {
  // 1a. Exact real-device render_ui inline card shape (Col([Card([Title, Badges, Checkboxes]), Button]))
  const realCardProg = [
    'root = Col([card, copyBtn])',
    '$done1 = true',
    '$done2 = false',
    'card = Card([Title("Starlight-77 · Daybreak v0.3.1 测试"), Row([Badge("Android"), Badge("1/2 已完成")]), Checkbox($done1, "确认应用启动与版本号"), Checkbox($done2, "检查伴侣面板与卡片渲染")])',
    'copyBtn = Button("复制清单", @CopyToClipboard("Starlight-77 checklist"))',
  ].join('\n')
  assert.equal(validateOpenuiProgram(realCardProg).ok, true)
  const realCard = buildDshGoToolCard(realCardProg)
  assertReadOnlyToolCard(realCard, 'polish2-real-card')
  assert.equal(realCard.v, 2)
  assert.equal(realCard.title, 'Starlight-77 · Daybreak v0.3.1 测试')
  const realCardNodes = collectViewNodes(realCard)
  assert.equal(
    realCardNodes.some((n) => n.type === 'text' && n.text === 'Starlight-77 · Daybreak v0.3.1 测试'),
    false,
    'inner Card must not repeat the outer card title heading',
  )
  assert.ok(realCardNodes.some((n) => n.type === 'stack' && n.style?.card === 'outlined'), 'bordered Card container remains intact')
  assert.ok(realCardNodes.some((n) => n.type === 'badge' && n.text === 'Android'))
  assert.ok(realCardNodes.some((n) => n.type === 'keyValue' && n.items.length === 2))
  assert.ok(realCardNodes.some((n) => n.type === 'text' && n.text.includes('伴生板')), 'Companion action hint stays intact')

  // 1b. Root Card([Title, Text, Button]), top-level Col([Title, Divider, Text]), header Row([Title, Spacer, Badge]), centered Row([Spacer, Title, Spacer])
  const rootCardProg = 'root = Card([Title("Pasta night"), Text("4 guests"), Button("Copy", @CopyToClipboard("pasta"))])'
  const rootCard = buildDshGoToolCard(rootCardProg, { lang: 'en' })
  assertReadOnlyToolCard(rootCard, 'polish2-root-card')
  assert.equal(rootCard.title, 'Pasta night')
  assert.equal(collectViewNodes(rootCard).some((n) => n.type === 'text' && n.text === 'Pasta night'), false)
  assert.ok(collectViewNodes(rootCard).some((n) => n.type === 'text' && n.text === '4 guests'))

  const dividerAfterTitleProg = 'root = Col([Title("Order Breakdown"), Divider(), Text("Total: $65.00")])'
  const dividerCard = buildDshGoToolCard(dividerAfterTitleProg, { lang: 'en' })
  assertReadOnlyToolCard(dividerCard, 'polish2-divider-after-title')
  assert.equal(dividerCard.title, 'Order Breakdown')
  assert.deepEqual(dividerCard.children, [{ type: 'text', text: 'Total: $65.00' }], 'leading Title and dangling Divider both stripped')

  const headerRowProg = 'root = Col([Card([Row([Title("Header Title"), Spacer(), Badge("v1")]), Text("Body copy")])])'
  const headerRowCard = buildDshGoToolCard(headerRowProg, { lang: 'en' })
  assertReadOnlyToolCard(headerRowCard, 'polish2-header-row')
  assert.equal(headerRowCard.title, 'Header Title')
  const headerRowNodes = collectViewNodes(headerRowCard)
  assert.equal(headerRowNodes.some((n) => n.type === 'text' && n.text === 'Header Title'), false)
  assert.equal(headerRowNodes.some((n) => n.type === 'spacer'), false, 'orphaned Spacer after stripped Title in Row is dropped')
  assert.ok(headerRowNodes.some((n) => n.type === 'badge' && n.text === 'v1'))
  assert.ok(headerRowNodes.some((n) => n.type === 'text' && n.text === 'Body copy'))

  const centeredRowProg = 'root = Col([Row([Spacer(), Title("Centered Title"), Spacer()]), Text("Below")])'
  const centeredRowCard = buildDshGoToolCard(centeredRowProg, { lang: 'en' })
  assertReadOnlyToolCard(centeredRowCard, 'polish2-centered-row')
  assert.equal(centeredRowCard.title, 'Centered Title')
  assert.deepEqual(centeredRowCard.children, [{ type: 'text', text: 'Below' }])

  // 1c. Secondary distinct section Title is preserved while leading Title is deduplicated
  const multiSectionProg = 'root = Col([Title("Build a bookcase"), Text("Four steps"), Card([Title("Step 1"), Text("Lay out parts")])])'
  const multiSectionCard = buildDshGoToolCard(multiSectionProg, { lang: 'en' })
  assertReadOnlyToolCard(multiSectionCard, 'polish2-multi-section')
  assert.equal(multiSectionCard.title, 'Build a bookcase')
  const multiSectionNodes = collectViewNodes(multiSectionCard)
  assert.equal(multiSectionNodes.some((n) => n.type === 'text' && n.text === 'Build a bookcase'), false)
  assert.ok(multiSectionNodes.some((n) => n.type === 'text' && n.text === 'Step 1' && n.style?.size === 'title'))

  // 1d. Peer multi-card / Grid / Row / Carousel layouts preserve ALL peer card titles symmetrically
  const peerCardsProg = 'root = Col([Card([Title("Step 1"), Text("Do X")]), Card([Title("Step 2"), Text("Do Y")])])'
  const peerCards = buildDshGoToolCard(peerCardsProg, { lang: 'en' })
  assertReadOnlyToolCard(peerCards, 'polish2-peer-cards')
  assert.ok(collectViewNodes(peerCards).some((n) => n.type === 'text' && n.text === 'Step 1'))
  assert.ok(collectViewNodes(peerCards).some((n) => n.type === 'text' && n.text === 'Step 2'))

  const gridCardsProg = 'root = Col([Grid([Card([Title("Plan A"), Text("$10")]), Card([Title("Plan B"), Text("$20")])], 2)])'
  const gridCards = buildDshGoToolCard(gridCardsProg, { lang: 'en' })
  assertReadOnlyToolCard(gridCards, 'polish2-grid-cards')
  assert.ok(collectViewNodes(gridCards).some((n) => n.type === 'text' && n.text === 'Plan A'))
  assert.ok(collectViewNodes(gridCards).some((n) => n.type === 'text' && n.text === 'Plan B'))

  const sideBySideRowProg = 'root = Col([Row([Card([Title("Left"), Text("1")]), Card([Title("Right"), Text("2")])])])'
  const sideBySideRow = buildDshGoToolCard(sideBySideRowProg, { lang: 'en' })
  assertReadOnlyToolCard(sideBySideRow, 'polish2-side-by-side-row')
  assert.ok(collectViewNodes(sideBySideRow).some((n) => n.type === 'text' && n.text === 'Left'))
  assert.ok(collectViewNodes(sideBySideRow).some((n) => n.type === 'text' && n.text === 'Right'))

  // Multi-column Row with non-container right siblings (List / Text / Table) preserves left-side Title
  const rowCardList = buildDshGoToolCard('root = Col([Row([Card([Title("Left"), Text("1")]), List([ListItem("Right item")])])])', { lang: 'en' })
  assertReadOnlyToolCard(rowCardList, 'polish2-row-card-list')
  assert.ok(collectViewNodes(rowCardList).some((n) => n.type === 'text' && n.text === 'Left'))

  const rowCardText = buildDshGoToolCard('root = Col([Row([Card([Title("Left"), Text("1")]), Text("Right side")])])', { lang: 'en' })
  assertReadOnlyToolCard(rowCardText, 'polish2-row-card-text')
  assert.ok(collectViewNodes(rowCardText).some((n) => n.type === 'text' && n.text === 'Left'))

  const rowColTable = buildDshGoToolCard('root = Col([Row([Col([Title("Left Col"), Text("Intro")]), Table(["A"], [[1]])])])', { lang: 'en' })
  assertReadOnlyToolCard(rowColTable, 'polish2-row-col-table')
  assert.ok(collectViewNodes(rowColTable).some((n) => n.type === 'text' && n.text === 'Left Col'))

  // Header Row with title+subtitle Col on the left and Badge companion on the right deduplicates Title cleanly
  const rowColBadge = buildDshGoToolCard('root = Col([Row([Col([Title("Page Title"), Caption("Subtitle")]), Spacer(), Badge("Active")]), Divider(), Text("Body")])', { lang: 'en' })
  assertReadOnlyToolCard(rowColBadge, 'polish2-row-col-badge')
  assert.equal(rowColBadge.title, 'Page Title')
  assert.equal(collectViewNodes(rowColBadge).some((n) => n.type === 'text' && n.text === 'Page Title'), false)
  assert.ok(collectViewNodes(rowColBadge).some((n) => n.type === 'text' && n.text === 'Subtitle'))
  assert.ok(collectViewNodes(rowColBadge).some((n) => n.type === 'badge' && n.text === 'Active'))

  // Peer titled non-card Col stacks & peer titled Rows stay symmetric, while page-header Col + nested Card deduplicates page header
  const peerGappedCols = buildDshGoToolCard('root = Col([Col([Title("Section 1"), Text("A")], 2), Col([Title("Section 2"), Text("B")], 2)])', { lang: 'en' })
  assertReadOnlyToolCard(peerGappedCols, 'polish2-peer-gapped-cols')
  assert.ok(collectViewNodes(peerGappedCols).some((n) => n.type === 'text' && n.text === 'Section 1'))
  assert.ok(collectViewNodes(peerGappedCols).some((n) => n.type === 'text' && n.text === 'Section 2'))

  const cardPeerGappedCols = buildDshGoToolCard('root = Col([Card([Col([Title("Part 1"), Text("A")], 2), Col([Title("Part 2"), Text("B")], 2)])])', { lang: 'en' })
  assertReadOnlyToolCard(cardPeerGappedCols, 'polish2-card-peer-gapped-cols')
  assert.ok(collectViewNodes(cardPeerGappedCols).some((n) => n.type === 'text' && n.text === 'Part 1'))
  assert.ok(collectViewNodes(cardPeerGappedCols).some((n) => n.type === 'text' && n.text === 'Part 2'))

  const peerTitledRows = buildDshGoToolCard('root = Col([Row([Title("Item 1"), Spacer(), Badge("OK")]), Row([Title("Item 2"), Spacer(), Badge("Wait")])])', { lang: 'en' })
  assertReadOnlyToolCard(peerTitledRows, 'polish2-peer-titled-rows')
  assert.ok(collectViewNodes(peerTitledRows).some((n) => n.type === 'text' && n.text === 'Item 1'))
  assert.ok(collectViewNodes(peerTitledRows).some((n) => n.type === 'text' && n.text === 'Item 2'))

  const pageHeadPlusCard = buildDshGoToolCard(
    'root = Col([Col([Title("Build a small bookcase"), Text("Four steps")], 2), Card([Row([Badge("Step 1"), Spacer(), Caption("25%")]), Title("Lay out"), Text("Parts")])])',
    { lang: 'en' },
  )
  assertReadOnlyToolCard(pageHeadPlusCard, 'polish2-page-head-plus-card')
  assert.equal(pageHeadPlusCard.title, 'Build a small bookcase')
  assert.equal(collectViewNodes(pageHeadPlusCard).some((n) => n.type === 'text' && n.text === 'Build a small bookcase'), false)
  assert.ok(collectViewNodes(pageHeadPlusCard).some((n) => n.type === 'text' && n.text === 'Lay out'))

  // 1e. Boundary cases: Title > 80 chars preserved intact, Title-only card stays valid non-empty v2, Title+Button deduplicates cleanly, fallback Text not stripped
  const longTitle = 'A'.repeat(95)
  const longTitleCard = buildDshGoToolCard(`root = Col([Title(${JSON.stringify(longTitle)}), Text("Body")])`, { lang: 'en' })
  assertReadOnlyToolCard(longTitleCard, 'polish2-long-title')
  assert.equal(longTitleCard.title.length, 80)
  assert.ok(
    collectViewNodes(longTitleCard).some((n) => n.type === 'text' && n.text === longTitle),
    'Title > 80 chars truncated in view.title must preserve full text in body',
  )

  const titleOnlyCard = buildDshGoToolCard('root = Col([Title("Only Heading")])', { lang: 'en' })
  assertReadOnlyToolCard(titleOnlyCard, 'polish2-title-only')
  assert.equal(titleOnlyCard.v, 2)
  assert.equal(titleOnlyCard.title, 'Only Heading')
  assert.ok(Array.isArray(titleOnlyCard.children) && titleOnlyCard.children.length === 1)

  const titleBtnOnlyCard = buildDshGoToolCard('root = Col([Title("Ready"), Button("Go", @ToAssistant("go"))])', { lang: 'en' })
  assertReadOnlyToolCard(titleBtnOnlyCard, 'polish2-title-btn-only')
  assert.equal(titleBtnOnlyCard.v, 2)
  assert.equal(titleBtnOnlyCard.title, 'Ready')
  assert.equal(collectViewNodes(titleBtnOnlyCard).some((n) => n.type === 'text' && n.text === 'Ready'), false)
  assert.equal(titleBtnOnlyCard.children.length, 1)

  const fallbackTextCard = buildDshGoToolCard('root = Col([Text("Plain lead line"), Table(["K", "V"], [["a", 1]])])', { lang: 'en' })
  assertReadOnlyToolCard(fallbackTextCard, 'polish2-fallback-text')
  assert.equal(fallbackTextCard.title, 'Plain lead line')
  assert.ok(
    collectViewNodes(fallbackTextCard).some((n) => n.type === 'text' && n.text === 'Plain lead line'),
    'regular non-Title Text used as fallback title must remain in body',
  )

  // 2. Compact list-row & overview timestamps in REVERIE and Companion (e.g. `12/28 04:11`, zero CJK 月/日)
  const dec28 = new Date(2026, 11, 28, 4, 11, 0).getTime()
  const jan5 = new Date(2026, 0, 5, 4, 5, 0).getTime()
  const revFixture = {
    overview: { lastUpdatedAt: dec28 },
    sessions: [
      { threadId: 't1', title: 'Single-turn verification chat', subtitle: 'The assistant confirmed launch', updatedAt: dec28 },
      { threadId: 't2', title: 'Single-digit date test', subtitle: 'Morning sync', updatedAt: jan5 },
      { threadId: 't3', title: 'No timestamp', subtitle: 'Fallback', updatedAt: '' },
      { threadId: 't4', title: 'Non-finite number', subtitle: 'Fallback', updatedAt: Number.POSITIVE_INFINITY },
      { threadId: 't5', title: 'Unparseable long label', subtitle: 'Fallback', updatedAt: 'very-long-unparseable-timestamp-label-value' },
      { threadId: 't6', title: 'Out-of-range finite ms', subtitle: 'Fallback', updatedAt: 1e20 },
      { threadId: 't7', title: 'Invalid Date object', subtitle: 'Fallback', updatedAt: new Date(Number.NaN) },
      { threadId: 't8', title: 'Boolean garbage', subtitle: 'Fallback', updatedAt: true },
    ],
    recentItems: [],
  }

  for (const locale of ['zh-CN', 'en-US']) {
    const revData = buildReveriePanelData(revFixture, locale)
    assert.equal(revData.sessionList[0].trailing, '12/28 04:11', `${locale} list trailing must use compact M/D HH:MM`)
    assert.equal(revData.sessionList[1].trailing, '1/5 04:05', `${locale} single-digit date stays compact`)
    assert.equal(revData.sessionList[2].trailing, '')
    assert.equal(revData.sessionList[3].trailing, '')
    assert.ok(cpLen(revData.sessionList[4].trailing) <= 16, `${locale} unparseable trailing must stay <= 16 codepoints`)
    assert.equal(revData.sessionList[5].trailing, '', `${locale} out-of-range timestamp must never render NaN/NaN`)
    assert.equal(revData.sessionList[6].trailing, '', `${locale} Invalid Date object must never render "Invalid Date"`)
    assert.equal(revData.sessionList[7].trailing, '', `${locale} non-string/non-date garbage must render empty`)
    assert.equal(/[月日]/.test(revData.sessionList[0].trailing), false, `${locale} list trailing must not contain 月/日`)

    const expectedUpdated = locale === 'en-US' ? 'Updated 12/28 04:11' : '更新于 12/28 04:11'
    assert.equal(revData.updatedCaption, expectedUpdated)

    // Invalid / blank lastUpdatedAt must fall back cleanly instead of emitting dangling "更新于 " / "Updated " / "NaN/NaN"
    const expectedWaiting = locale === 'en-US' ? 'Waiting for first sync' : '等待首次整理'
    for (const badTs of ['   ', Number.POSITIVE_INFINITY, 1e20, new Date(Number.NaN), true]) {
      const badRev = buildReveriePanelData({ overview: { lastUpdatedAt: badTs }, sessions: [], recentItems: [] }, locale)
      assert.equal(badRev.updatedCaption, expectedWaiting, `${locale} invalid lastUpdatedAt (${String(badTs)}) must fall back`)
    }

    const filterPatch = buildReverieFilterPatch(revFixture, locale)
    assert.equal(filterPatch.sessionList[0].trailing, '12/28 04:11')
    assert.equal(filterPatch.sessionList[1].trailing, '1/5 04:05')
    assert.equal(filterPatch.sessionList[5].trailing, '')

    const pastMs = Date.now() - 60_000
    const futureMs = Date.now() + 86_400_000
    const compDeadline = buildCompanionPanelData(
      {
        sessionBoard: {
          assets: {
            ddl: { type: 'deadline', label: '截止', value: dec28 },
            pastDdl: { type: 'deadline', label: '已超时', value: pastMs },
            futureDdl: { type: 'deadline', label: '未超时', value: futureMs },
            badDdl: { type: 'deadline', label: '无效', value: 1e20 },
          },
        },
        projectBoard: null,
      },
      [],
      locale,
    )
    assert.equal(compDeadline.sessionKeyValues.length, 3, 'invalid out-of-range deadline must be skipped cleanly')
    assert.equal(compDeadline.sessionKeyValues[0].value, '12/28 04:11')
    assert.equal(compDeadline.sessionKeyValues[1].tone, 'warn', 'numeric overdue deadline must get warn tone')
    assert.equal(compDeadline.sessionKeyValues[2].tone, 'info', 'numeric future deadline must get info tone')
  }
})

test('boost review P1-1: measureDshUiBytes charges 6 bytes per <0x20 char across tool cards, multiline Code/Text, and toolCard()', () => {
  // Direct unit checks matching dsh-Go plugin-kit view-check.js stringBytes / measureJson
  assert.equal(measureDshUiBytes('\n'), 8)
  assert.equal(measureDshUiBytes('\t'), 8)
  assert.equal(measureDshUiBytes('\r'), 8)
  assert.equal(measureDshUiBytes('"\\'), 6)
  assert.equal(measureDshUiBytes('🎉'), 6)
  assert.equal(measureDshUiBytes('中'), 5)
  assert.equal(measureDshUiBytes(null), 4)
  assert.equal(measureDshUiBytes(true), 4)
  assert.equal(measureDshUiBytes(false), 5)
  let deep = { x: 1 }
  for (let i = 0; i < 66; i++) deep = { a: deep }
  assert.equal(measureDshUiBytes(deep), Number.POSITIVE_INFINITY)

  // 1. Multiline Code card whose untrimmed jsonBytes would be <= 7600 while measureDshUiBytes > 8192
  const codeChunk = Array.from({ length: 160 }, (_, i) => `\tconst v${i} = ${i};`).join('\n').slice(0, 1150)
  const codeProg = [
    'root = Col([Title("Multiline Code Card"), c0, c1, c2, c3, c4])',
    `c0 = Code(${JSON.stringify(codeChunk)}, "js")`,
    `c1 = Code(${JSON.stringify(codeChunk)}, "js")`,
    `c2 = Code(${JSON.stringify(codeChunk)}, "js")`,
    `c3 = Code(${JSON.stringify(codeChunk)}, "js")`,
    `c4 = Code(${JSON.stringify(codeChunk)}, "js")`,
  ].join('\n')
  const rawCodeMock = {
    v: 2,
    type: 'stack',
    title: 'Multiline Code Card',
    children: Array.from({ length: 5 }, () => ({ type: 'codeBlock', code: codeChunk, language: 'js' })),
  }
  assert.ok(jsonBytes(rawCodeMock) <= 7600, `fixture raw jsonBytes ${jsonBytes(rawCodeMock)} must fit <= 7600`)
  assert.ok(measureDshUiBytes(rawCodeMock) > CARD_MAX_BYTES, `fixture raw measureDshUiBytes ${measureDshUiBytes(rawCodeMock)} must exceed 8192`)

  const codeCard = buildDshGoToolCard(codeProg, { lang: 'en' })
  assertReadOnlyToolCard(codeCard, 'boost-p1-multiline-code')
  assert.ok(jsonBytes(codeCard) <= CARD_MAX_BYTES)
  assert.ok(measureDshUiBytes(codeCard) <= CARD_MAX_BYTES)

  // 2. Multiline Text card whose untrimmed jsonBytes would be <= 7600 while measureDshUiBytes > 8192
  const textChunk = Array.from({ length: 300 }, (_, i) => `L${i}`).join('\n').slice(0, 1500)
  const textProg = [
    'root = Col([Title("Multiline Text Card"), t0, t1, t2, t3])',
    `t0 = Text(${JSON.stringify(textChunk)})`,
    `t1 = Text(${JSON.stringify(textChunk)})`,
    `t2 = Text(${JSON.stringify(textChunk)})`,
    `t3 = Text(${JSON.stringify(textChunk)})`,
  ].join('\n')
  const rawTextMock = {
    v: 2,
    type: 'stack',
    title: 'Multiline Text Card',
    children: Array.from({ length: 4 }, () => ({ type: 'text', text: textChunk })),
  }
  assert.ok(jsonBytes(rawTextMock) <= 7600, `fixture raw text jsonBytes ${jsonBytes(rawTextMock)} must fit <= 7600`)
  assert.ok(measureDshUiBytes(rawTextMock) > CARD_MAX_BYTES, `fixture raw text measureDshUiBytes ${measureDshUiBytes(rawTextMock)} must exceed 8192`)

  const textCard = buildDshGoToolCard(textProg, { lang: 'en' })
  assertReadOnlyToolCard(textCard, 'boost-p1-multiline-text')
  assert.ok(jsonBytes(textCard) <= CARD_MAX_BYTES)
  assert.ok(measureDshUiBytes(textCard) <= CARD_MAX_BYTES)

  // 3. toolCard() rejects view whose jsonBytes <= 8192 but measureDshUiBytes > 8192
  const oversizedControlView = {
    v: 2,
    type: 'stack',
    children: [{ type: 'codeBlock', code: '\t\n'.repeat(1000) }],
  }
  assert.ok(jsonBytes(oversizedControlView) < CARD_MAX_BYTES)
  assert.ok(measureDshUiBytes(oversizedControlView) > CARD_MAX_BYTES)

  const errors = []
  const guardReject = toolCard(() => oversizedControlView, { onError: (e) => errors.push(e) })
  assert.deepEqual(guardReject({}, {}), {}, 'toolCard must reject views exceeding measureDshUiBytes')
  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof RangeError)

  const smallMultilineView = { v: 2, type: 'stack', children: [{ type: 'codeBlock', code: 'a\nb\tc' }] }
  const guardAccept = toolCard(() => smallMultilineView)
  assert.deepEqual(guardAccept({}, {})[VIEW_KEY], smallMultilineView)

  // 4. All-whitespace / all-newline Code > 1200 chars is dropped instead of clipping to whitespace + ellipsis
  for (const blankCode of [' '.repeat(1300), '\n'.repeat(1300)]) {
    const blankCodeCard = buildDshGoToolCard(
      `root = Col([Title("Blank Code"), Code(${JSON.stringify(blankCode)}, "txt"), Text("Body")])`,
      { lang: 'en' },
    )
    assertReadOnlyToolCard(blankCodeCard, 'boost-p1-blank-code-over-max')
    assert.equal(
      collectViewNodes(blankCodeCard).some((n) => n.type === 'codeBlock'),
      false,
      'whitespace-only Code over MAX_CODE_CHARS must be dropped instead of emitting blank codeBlock',
    )
  }

  // 5. Pass 2 chart shrinking clips long control-char-dense series names cleanly within measureDshUiBytes budget
  const denseSeriesKeys = Array.from({ length: 6 }, (_, i) => `S${i}${'\u0001'.repeat(190)}`)
  const denseChartRows = Array.from({ length: 40 }, (_, r) => {
    const row = { cat: `C${r}${'\u0001'.repeat(100)}` }
    for (const k of denseSeriesKeys) row[k] = r + 1
    return row
  })
  const denseChartCard = buildDshGoToolCard(
    `root = Col([Title("Dense Chart"), Chart("bar", ${JSON.stringify(denseChartRows)}, "cat", ${JSON.stringify(denseSeriesKeys)})])`,
    { lang: 'en' },
  )
  assertReadOnlyToolCard(denseChartCard, 'boost-p1-dense-chart-pass2')
  const chartNode = collectViewNodes(denseChartCard).find((n) => n.type === 'chart')
  assert.ok(chartNode, 'dense control-char Chart must survive Pass 2 shrinking instead of collapsing')
  assert.ok(
    chartNode.series.every((s) => typeof s.name === 'string' && s.name.length <= 48 && s.name.isWellFormed()),
    'Pass 2 chart shrinking must clip series[].name <= 48 without lone surrogates',
  )
})

test('boost review P2-1: stripLeadingDuplicateTitle keeps multi-column Row([Title, Title]) and Row([Title, Card]) symmetric', () => {
  const rowTwoTitles = buildDshGoToolCard('root = Col([Row([Title("Col 1"), Title("Col 2")])])', { lang: 'en' })
  assertReadOnlyToolCard(rowTwoTitles, 'boost-p2-1-row-two-titles')
  const twoTitleNodes = collectViewNodes(rowTwoTitles)
  assert.ok(twoTitleNodes.some((n) => n.type === 'text' && n.text === 'Col 1'), 'left Title preserved in Row([Title, Title])')
  assert.ok(twoTitleNodes.some((n) => n.type === 'text' && n.text === 'Col 2'), 'right Title preserved in Row([Title, Title])')

  const rowTitleCard = buildDshGoToolCard(
    'root = Col([Row([Title("Left"), Card([Title("Right"), Text("R")])])])',
    { lang: 'en' },
  )
  assertReadOnlyToolCard(rowTitleCard, 'boost-p2-1-row-title-card')
  const titleCardNodes = collectViewNodes(rowTitleCard)
  assert.ok(titleCardNodes.some((n) => n.type === 'text' && n.text === 'Left'), 'left Title preserved in Row([Title, Card])')
  assert.ok(titleCardNodes.some((n) => n.type === 'text' && n.text === 'Right'), 'right Card Title preserved in Row([Title, Card])')

  // Header rows with companion nodes (Badge / Caption / muted Text) still strip cleanly
  const headerBadgeRow = buildDshGoToolCard(
    'root = Col([Row([Title("Header"), Spacer(), Badge("OK")]), Text("Body")])',
    { lang: 'en' },
  )
  assertReadOnlyToolCard(headerBadgeRow, 'boost-p2-1-header-badge')
  assert.equal(headerBadgeRow.title, 'Header')
  assert.equal(collectViewNodes(headerBadgeRow).some((n) => n.type === 'text' && n.text === 'Header'), false)
  assert.ok(collectViewNodes(headerBadgeRow).some((n) => n.type === 'badge' && n.text === 'OK'))

  const headerCaptionRow = buildDshGoToolCard(
    'root = Col([Row([Title("Header"), Caption("2m ago")]), Text("Body")])',
    { lang: 'en' },
  )
  assertReadOnlyToolCard(headerCaptionRow, 'boost-p2-1-header-caption')
  assert.equal(headerCaptionRow.title, 'Header')
  assert.equal(collectViewNodes(headerCaptionRow).some((n) => n.type === 'text' && n.text === 'Header'), false)
  assert.ok(collectViewNodes(headerCaptionRow).some((n) => n.type === 'text' && n.text === '2m ago'))
})

test('boost review P2-2: surrogate-pair safe clip never produces lone surrogates on emoji boundaries', () => {
  const hasLoneSurrogate = (s) => !s.isWellFormed()

  // Even emoji boundary: 45 * 2 = 90 UTF-16 code units clipped to 80
  const emojiTitleEven = '🎉'.repeat(45)
  const cardEven = buildDshGoToolCard(`root = Col([Title(${JSON.stringify(emojiTitleEven)}), Text("ok")])`, { lang: 'en' })
  assertReadOnlyToolCard(cardEven, 'boost-p2-2-emoji-even')
  assert.ok(cardEven.title.length <= 80)
  assert.equal(hasLoneSurrogate(cardEven.title), false, 'even emoji clip must have zero lone surrogates')
  assert.equal(cardEven.title, '🎉'.repeat(39) + '…')

  // Odd emoji boundary: 1 + 45 * 2 = 91 UTF-16 code units clipped to 80
  const emojiTitleOdd = 'a' + '🎉'.repeat(45)
  const cardOdd = buildDshGoToolCard(`root = Col([Title(${JSON.stringify(emojiTitleOdd)}), Text("ok")])`, { lang: 'en' })
  assertReadOnlyToolCard(cardOdd, 'boost-p2-2-emoji-odd')
  assert.equal(cardOdd.title.length, 80)
  assert.equal(hasLoneSurrogate(cardOdd.title), false, 'odd emoji clip must have zero lone surrogates')
  assert.equal(cardOdd.title, 'a' + '🎉'.repeat(39) + '…')

  // Badge (200), action label (40), action text (1500)
  const emojiProg = [
    'root = Col([b, btn])',
    `b = Badge(${JSON.stringify('🚀'.repeat(120))}, "info")`,
    `btn = Button(${JSON.stringify('🔥'.repeat(30))}, @ToAssistant(${JSON.stringify('🎯'.repeat(900))}))`,
  ].join('\n')
  const emojiCard = buildDshGoToolCard(emojiProg, { lang: 'en' })
  assertReadOnlyToolCard(emojiCard, 'boost-p2-2-emoji-badge')
  assert.equal(hasLoneSurrogate(JSON.stringify(emojiCard)), false, 'rendered card JSON must have zero lone surrogates')
  const badgeNode = collectViewNodes(emojiCard).find((n) => n.type === 'badge')
  assert.ok(badgeNode && badgeNode.text.length <= 200 && badgeNode.text.isWellFormed())

  const actions = extractCardActions(emojiProg)
  assert.equal(actions.length, 1)
  assert.ok(actions[0].label.length <= 40 && actions[0].label.isWellFormed())
  assert.ok(actions[0].text.length <= 1500 && actions[0].text.isWellFormed())
})

test('boost review P2-3: extractInputSummaryPair strips whitespace and empty HTML before fallback labels', () => {
  const inputProg = [
    'root = Form([i1, i2, ta, sel, seg, rad, sl, cb1, cb2, dp])',
    '$v = "val"',
    '$m = "opt_a"',
    '$n = 42',
    '$c = true',
    '$d = "2026-12-28"',
    'i1 = Input($v, "   ", "text", "   ")',
    'i2 = Input($v, "<b></b>", "text", "Email address")',
    'ta = TextArea($v, "  \\t ", "<i></i>")',
    'sel = Select($m, [{ value: "opt_a", label: "<b></b>" }], "   ")',
    'seg = SegmentedControl($m, [{ value: "opt_a", label: "A" }])',
    'rad = RadioGroup($m, [{ value: "opt_a", label: "A" }], "   ")',
    'sl = Slider($n, 0, 100, 1, "   ", "%")',
    'cb1 = Checkbox($c, "   ")',
    'cb2 = Checkbox($c, "<b></b>")',
    'dp = DatePicker($d, "<div></div>")',
  ].join('\n')
  assert.equal(validateOpenuiProgram(inputProg).ok, true, 'P2-3 input fixture must be valid OpenUI')

  for (const lang of ['en', 'zh']) {
    const view = buildDshGoToolCard(inputProg, { lang })
    assertReadOnlyToolCard(view, `boost-p2-3-inputs-${lang}`)
    const kv = collectViewNodes(view).find((n) => n.type === 'keyValue')
    assert.ok(kv && kv.items.length === 10, `${lang}: expected 10 keyValue items`)
    for (const [idx, pair] of kv.items.entries()) {
      assert.ok(typeof pair[0] === 'string' && pair[0].trim().length > 0, `${lang} item ${idx} label must be non-empty`)
      assert.ok(typeof pair[1] === 'string' && pair[1].trim().length > 0, `${lang} item ${idx} value must be non-empty`)
    }
    assert.equal(kv.items[0][0], lang === 'zh' ? '输入项' : 'Field')
    assert.equal(kv.items[1][0], 'Email address', 'HTML-only Input label falls back to cleaned placeholder')
    assert.equal(kv.items[2][0], lang === 'zh' ? '输入项' : 'Field')
    assert.equal(kv.items[3][0], lang === 'zh' ? '选项' : 'Selection')
    assert.equal(kv.items[3][1], 'opt_a', 'HTML-only option label falls back to option value')
    assert.equal(kv.items[4][0], lang === 'zh' ? '选项' : 'Selection')
    assert.equal(kv.items[5][0], lang === 'zh' ? '选项' : 'Selection')
    assert.equal(kv.items[6][0], lang === 'zh' ? '数值' : 'Value')
    assert.equal(kv.items[7][0], lang === 'zh' ? '选项' : 'Item')
    assert.equal(kv.items[8][0], lang === 'zh' ? '选项' : 'Item')
    assert.equal(kv.items[9][0], lang === 'zh' ? '日期' : 'Date')
  }

  // Standalone single Checkbox with whitespace / HTML-only / HTML-comment-only label stays valid non-empty keyValue
  const singleCb = buildDshGoToolCard('root = Col([Checkbox(true, "<b>   </b>")])', { lang: 'en' })
  assertReadOnlyToolCard(singleCb, 'boost-p2-3-single-cb')
  const singleKv = collectViewNodes(singleCb).find((n) => n.type === 'keyValue')
  assert.deepEqual(singleKv?.items, [['Item', 'Checked']])

  const commentDp = buildDshGoToolCard('root = Col([DatePicker("2026-12-28", "<!-- hidden -->")])', { lang: 'en' })
  assertReadOnlyToolCard(commentDp, 'boost-p2-3-comment-dp')
  const commentKv = collectViewNodes(commentDp).find((n) => n.type === 'keyValue')
  assert.deepEqual(commentKv?.items, [['Date', '2026-12-28']])
})

test('boost review P2-4: whitespace-only labels fall back cleanly across all 5 dsh-go-views sites, clipped workspaceTitle/scopeName, and reference-safe actionHintNode', () => {
  for (const locale of ['zh-CN', 'en-US']) {
    const isEn = locale === 'en-US'

    // 1. projectLedgerBoard asset labels + 2. cardActionList title + workspaceTitle clipping/fallback
    const compData = buildCompanionPanelData(
      {
        hasWorkspace: true,
        workspaceTitle: '   \t\n  ',
        sessionBoard: {
          assets: {
            goal: { type: 'text', label: '   ', value: 'Ship v0.3.1' },
            '   ': { type: 'number', label: '\t\n', value: 7 },
            rec: { type: 'record', label: '  ', value: { '   ': 'v1', env: 'prod' } },
            notes: { type: 'set', label: '   ', value: ['Remember tests'] },
            tasks: { type: 'set', label: 'Tasks', value: ['[x] \u0007', '[x] Real step'] },
          },
        },
        projectBoard: { assets: {} },
      },
      [{ id: 'act_1', kind: 'copy', label: '   ', text: 'npm test' }],
      locale,
    )
    assert.equal(compData.sessionKeyValues[0].label, 'goal', `${locale}: whitespace asset label falls back to key`)
    assert.equal(compData.sessionKeyValues[1].label, isEn ? 'Item' : '记录', `${locale}: whitespace label+key falls back cleanly`)
    assert.equal(compData.sessionKeyValues[2].label, 'rec', `${locale}: whitespace record subkey has no dangling separator`)
    assert.equal(compData.sessionKeyValues[3].label, 'rec · env')
    assert.equal(compData.sessionNotes[0].subtitle, 'notes')
    assert.equal(compData.sessionSteps.length, 1, `${locale}: control-char-only step is skipped`)
    assert.equal(compData.cardActionList[0].title, isEn ? 'Card action' : '卡片操作')
    assert.equal(compData.projectFocus, isEn ? 'Updates as you chat' : '随对话自动同步', `${locale}: whitespace workspaceTitle falls back`)
    assert.equal(compData.v1SummaryItems[2].value, '0', `${locale}: whitespace workspaceTitle leaves clean v1 count`)

    const longWsComp = buildCompanionPanelData(
      { hasWorkspace: true, workspaceTitle: 'W'.repeat(80) + '\n\tTail', sessionBoard: { assets: {} }, projectBoard: { assets: {} } },
      [],
      locale,
    )
    assert.ok(cpLen(longWsComp.projectFocus) <= 48, `${locale}: workspaceTitle clipped to <= 48 codepoints`)
    assert.equal(/[\r\n\t]/.test(longWsComp.projectFocus), false)

    // 3. projectReverieSelected selectedTitle, 4. projectReverieSessions title, 5. projectReverieOverview secTitle, scopeName
    const revInput = {
      scopeName: '   \n ',
      overview: {
        summaryText: 'Summary body',
        sections: [{ title: '   ', items: ['Key preference'] }],
      },
      sessions: [{ threadId: 't-ws', title: '   ', subtitle: 'Sub' }],
      selectedSession: { threadId: 't-ws', title: '   ', detail: 'Details' },
      recentItems: [],
    }
    const revData = buildReveriePanelData(revInput, locale)
    assert.equal(revData.selectedTitle, isEn ? 'Selected chat' : '已选记忆条目')
    assert.equal(revData.sessionList[0].title, isEn ? 'Past chat' : '历史对话')
    assert.equal(revData.overviewHighlights[0].label, isEn ? 'Highlight' : '记忆要点')
    assert.equal(revData.scopeCaption, isEn ? 'Current scope' : '当前范围')

    const selPatch = buildReverieSelectionPatch(revInput, locale)
    assert.equal(selPatch.selectedTitle, isEn ? 'Selected chat' : '已选记忆条目')
    const filterPatch = buildReverieFilterPatch(revInput, locale)
    assert.equal(filterPatch.sessionList[0].title, isEn ? 'Past chat' : '历史对话')

    // Whitespace / control-char-only selectedSession.detail falls back to selectedSession.subtitle before empty copy
    const wsDetailInput = {
      ...revInput,
      selectedSession: { threadId: 't-ws', title: '   ', detail: '  \n\t\u0007 ', subtitle: 'Subtitle fallback' },
    }
    assert.equal(buildReveriePanelData(wsDetailInput, locale).selectedDetail, 'Subtitle fallback')
    assert.equal(buildReverieSelectionPatch(wsDetailInput, locale).selectedDetail, 'Subtitle fallback')
    assert.equal(buildReverieFilterPatch(wsDetailInput, locale).selectedDetail, 'Subtitle fallback')

    const longScopeRev = buildReveriePanelData({ scopeName: 'S'.repeat(80) + '\t\nExtra', overview: {}, sessions: [], recentItems: [] }, locale)
    assert.ok(cpLen(longScopeRev.scopeCaption) <= 52, `${locale}: scopeName clipped in scopeCaption`)
    assert.equal(/[\r\n\t]/.test(longScopeRev.scopeCaption), false)
  }

  // Reference guard `c !== actionHintNode` in Pass 2 preserves user Text whose text equals ACTION_HINT_EN
  const hintCopy = 'Open Companion → Card Actions to tap buttons'
  const manyBlocks = Array.from({ length: 20 }, (_, i) => `b${i} = Text("Block ${i}: ${'detail '.repeat(35)}")`)
  const bNames = Array.from({ length: 20 }, (_, i) => `b${i}`).join(', ')
  const hintClashProg = [
    `root = Col([userHint, ${bNames}, act])`,
    `userHint = Text(${JSON.stringify(hintCopy)})`,
    ...manyBlocks,
    'act = Button("Run", @ToAssistant("run now"))',
  ].join('\n')
  const hintClashCard = buildDshGoToolCard(hintClashProg, { lang: 'en' })
  assertReadOnlyToolCard(hintClashCard, 'boost-p2-4-action-hint-ref')
  const matchingHintNodes = collectViewNodes(hintClashCard).filter((n) => n.type === 'text' && n.text === hintCopy)
  assert.equal(matchingHintNodes.length, 2, 'Pass 2 must keep user-authored Text matching hint text plus appended actionHintNode')
})
