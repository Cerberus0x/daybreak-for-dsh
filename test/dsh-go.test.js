import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildDshGoToolCard,
  CARD_MAX_BYTES,
  createCardActionHub,
  extractCardActions,
  jsonBytes,
  VIEW_KEY,
} from '../src/server/dsh-go-openui.js'
import { registerOpenui } from '../src/server/openui.js'
import { registerDshGo } from '../src/server/dsh-go.js'
import {
  buildCompanionPanelData,
  buildCompanionView,
  buildReveriePanelData,
  buildReverieView,
  buildSettingsPanelData,
  buildSettingsView,
  buildStripStatusData,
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
    'car = Carousel([Card([Text("轮播一")]), Card([Text("轮播二")])])',
    'fc = Flashcard(Text("正面问题"), Text("背面答案"), "小提示")',
    'tm = Timer(125, "专注倒计时")',
    'frm = Form([Input("姓名", "张三"), Select("模式", "fast", [{ value: "fast", label: "快速" }]), Slider("强度", 70, 0, 100, 1, "%"), Checkbox("开启提醒", true), DatePicker("日期", "2026-12-27")])',
    'lnk = Link("官方文档", "https://docs.example.com/guide")',
    `imgOk = Image(${JSON.stringify(VALID_PNG_DATA_URI)}, "小图标", 1)`,
    'imgExt = Image("https://cdn.example.com/banner.png", "外链配图说明")',
    'svgEl = Svg([Circle(10, 10, 5), SvgText(10, 20, "架构流")], 100, 50)',
    'htmlEl = HtmlView("<div>demo</div>", "交互演示")',
    'ytEl = YouTube("dQw4w9WgXcQ", "演示视频")',
    'btn = Button("继续追问", @ToAssistant("请展开细节"))',
  ].join('\n')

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
    (n) => n.type === 'text' && typeof n.text === 'string' && n.text.includes('Open the Companion sheet'),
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

    // Data feed emits both session + project boards + card actions <= 28 KiB
    const frames = []
    const unsub = await panel.data({ sessionId: 'sess-comp-1' }, (d) => frames.push(d), { locale: 'zh-CN' })
    try {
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

    // upgrade_consent dismisses banner & triggers refresh('reverie')
    const consentEffs = await panel.actions.upgrade_consent({ sessionId: 's1' }, { locale: 'zh-CN', value: { enabled: true } })
    assert.equal(upgradeConsentValue, true)
    assert.ok(Array.isArray(consentEffs) && consentEffs.some((e) => e.type === 'patch') && consentEffs.some((e) => e.type === 'toast'))
    assert.ok(host.refreshes.some((r) => r.panelId === 'reverie'))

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
    storageDir: rtDir,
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
    collectStringsFromObj(buildReveriePanelData({ overview: {}, sessions: [], recentItems: [], memoryRecentEnabled: true }, locale), bucket)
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
    { ok: false, reason: 'delete_propagation_pending' },
    { ok: false, status: 'disabled' },
    { ok: false, error: 'QUOTA' },
    { ok: false, error: 'AUTH' },
    { ok: false, error: 'cooldown' },
    { ok: false, error: 'unknown' },
  ]
  let nextConsolidateRes = { ok: true }
  const copyHost = createMockCordisHost({ withDshGo: true })
  try {
    registerDshGo(copyHost.ctx, {
      companionApi: {
        subscribe: () => () => {},
        getCompanionData: async () => ({ sessionBoard: { assets: {} }, projectBoard: null }),
        getReverieData: async () => ({ available: true, overview: {}, sessions: [], recentItems: [] }),
        getSettingsFormData: async () => ({ form: {}, extractModelOptions: [], consolidateModelOptions: [] }),
        consolidateReverie: async () => nextConsolidateRes,
        deleteReverieSession: async () => ({ ok: true }),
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
      await rev.actions.select_session({ sessionId: 's' }, { locale, value: { threadId: 't1', scopeKey: 'ws_1111111111111111' } })
      const delDef = await rev.actions.confirm_delete({ sessionId: 's' }, { locale, value: { confirmed: true } })
      bucket.push(delDef.pending.label)
      for (const e of await delDef.result(new AbortController().signal)) if (e.type === 'toast') bucket.push(e.text)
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
