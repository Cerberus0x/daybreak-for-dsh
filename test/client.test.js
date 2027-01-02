import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import {
  DICTS,
  attachLocaleContext,
  getLocale,
  localizeLintHint,
  localizeMemoryLabel,
  normalizeLocale,
  setLocale,
  subscribeLocale,
  t,
} from '../src/i18n.ts'

import {
  MAX_PROGRAM_CHARS,
  autoFixProgram,
  lintProgram,
  normalizeOpenuiProgram,
} from '../src/lint.ts'

const require = createRequire(import.meta.url)
const BUNDLE = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const ENTRY = readFileSync(new URL('../src/client-entry.tsx', import.meta.url), 'utf8')
const OPENUI_SERVER = readFileSync(new URL('../src/server/openui.js', import.meta.url), 'utf8')
const PANEL = readFileSync(new URL('../src/panel.jsx', import.meta.url), 'utf8')
const SETTINGS = readFileSync(new URL('../src/settings-page.jsx', import.meta.url), 'utf8')
const TAIL = readFileSync(new URL('../src/openui-tail.tsx', import.meta.url), 'utf8')
const STYLES = readFileSync(new URL('../src/styles.ts', import.meta.url), 'utf8')
const MOTION = readFileSync(new URL('../src/motion.tsx', import.meta.url), 'utf8')

test('one bundle registers all three surfaces', () => {
  assert.ok(BUNDLE.includes('shell.overlay'), 'state panel')
  assert.ok(BUNDLE.includes('tool.call.toolview'), 'tool card')
  assert.ok(BUNDLE.includes('turnTail'), 'inline answer tail')
})

test('the panel imports the renderer directly instead of a runtime contract', () => {
  assert.ok(PANEL.includes("from '@openuidev/react-lang'"))
  assert.ok(PANEL.includes("from './vendor/openui/library'"))
  assert.equal(BUNDLE.includes('openuiRuntime'), false, 'no provide/inject handshake left')
  assert.equal(BUNDLE.includes('apiVersion'), false, 'no version gate left')
})

test('no second renderer survives', () => {
  assert.equal(BUNDLE.includes('renderBlockList'), false)
  assert.equal(BUNDLE.includes('BLOCKS'), false)
  assert.equal(/\bBUILTIN\b/.test(BUNDLE), false)
  assert.equal(BUNDLE.includes('window.__immersive'), false)
})

test('the panel is scoped to one conversation', () => {
  assert.ok(PANEL.includes('?sessionId='), 'the pull is scoped')
  assert.ok(PANEL.includes('if (session === null) return null'), 'no conversation, no panel')
  assert.ok(PANEL.includes("key: 'openui-' + session"), 'renderer remounts per conversation')
  assert.equal(PANEL.includes('props.sessionId'), false)
})

test('renderer is wrapped in an error boundary', () => {
  assert.ok(PANEL.includes('RendererBoundary'))
  assert.ok(PANEL.includes('getDerivedStateFromError'))
  assert.ok(PANEL.includes('data-theme'))
  assert.ok(PANEL.includes('ic-program dsh-openui'))
})

test('browser-local actions never enter the queue', () => {
  assert.ok(PANEL.includes("type === 'open_url'"))
  assert.ok(PANEL.includes('window.open(url'))
  assert.ok(PANEL.includes("type === 'CopyToClipboard'"))
  assert.ok(PANEL.includes('navigator.clipboard'))
})

test('polling uses syncKey, schedules next tick in finally, and remounts renderer per ledger', () => {
  assert.equal(PANEL.includes('body.ledgerId !== sessionLedger'), false, 'must not abort polling on project/global ledgers')
  assert.ok(PANEL.includes('syncKeyRef.current'), 'syncKey tracks ledgerId + bindingVersion + revision + permissions')
  assert.ok(PANEL.includes('finally {'), 'next poll scheduled in finally so loop never stalls')
  assert.ok(PANEL.includes("key: 'openui-' + session + ':'"), 'renderer remounts on ledger switch even at equal revision')
  assert.ok(PANEL.includes('revisionRef.current = -1'))
})

test('3-scope switcher in panel and native DSH settings page in bundle', () => {
  assert.ok(PANEL.includes('/plugins/immersive-companion/binding'), 'panel exposes 1-click binding switcher')
  assert.ok(
    PANEL.includes('panel.menu.grantWriteBtn') &&
      BUNDLE.includes('允许这条对话修改') &&
      BUNDLE.includes('Allow This Chat to Edit'),
    'explicit global write grant toggle present',
  )
  assert.ok(PANEL.includes('/plugins/immersive-companion/settle'), 'shared deadline atomic settle wired')
  assert.ok(BUNDLE.includes('plugins.bundle.config'), 'registers DSH native bundle settings slot')
  assert.ok(
    SETTINGS.includes('settings.defaultScope.title') &&
      BUNDLE.includes('新对话默认展示哪块面板') &&
      BUNDLE.includes('Default panel view for new chats'),
    'settings page renders default scope config',
  )
  assert.ok(
    PANEL.includes('memory-board-disabled') &&
      SETTINGS.includes('settings.memory.enableTitle') &&
      BUNDLE.includes('启用 REVERIE 记忆系统（独立开关）') &&
      BUNDLE.includes('Enable REVERIE Memory System'),
    'independent Memory Board switch present in panel & settings',
  )
  assert.ok(
    SETTINGS.includes('settings.memory.modeDsh') &&
      SETTINGS.includes('settings.memory.consolidateBtn') &&
      BUNDLE.includes('使用 DSH 已注册模型（免填密钥）') &&
      BUNDLE.includes('Use DSH Registered Models') &&
      BUNDLE.includes('立即整理一次') &&
      BUNDLE.includes('Organize Now'),
    'settings UI exposes DSH registered model selector and manual consolidate',
  )
  assert.ok(
    PANEL.includes('panel.menu.consolidateBtn') &&
      BUNDLE.includes('立即整理 REVERIE 记忆') &&
      BUNDLE.includes('Organize REVERIE Memories Now'),
    'panel scope menu exposes manual consolidate trigger',
  )
  assert.ok(PANEL.includes("ctx.inject(['pluginNavigation']"), 'injects Cordis pluginNavigation service asynchronously')
  assert.ok(PANEL.includes('const myGen = ++reqGenRef.current'), 'polling increments request generation cleanly')
  assert.ok(PANEL.includes('.ic-scope-menu{position:fixed;'), 'scope menu renders fixed outside panel overflow:hidden')
})

test('theme tokens adapt to both DSH light mode and dark mode cleanly', () => {
  assert.ok(PANEL.includes('--iui-ink'), 'neutral ink is set directly')
  assert.ok(PANEL.includes('color-scheme:light') && PANEL.includes('color-scheme:dark'))
  assert.ok(PANEL.includes('#0B0B0C'), 'flat black dark sheet')
  assert.ok(PANEL.includes('data-ds-dark-theme') && PANEL.includes('MutationObserver'), 'reactively observes DSH theme switch')
  assert.ok(PANEL.includes('body[data-ds-dark-theme] .ic-root'), 'panel scopes dark palette under DSH dark attribute')
  assert.ok(SETTINGS.includes('--dsw-alias-label-primary'), 'settings page binds DSH semantic label tokens')
  assert.ok(SETTINGS.includes('body[data-ds-dark-theme] .ic-cfg'), 'settings page supports light default + dark override')
})

test('right-edge sentinel and L2 cover fallback preserve single OpenUI renderer', () => {
  assert.ok(PANEL.includes('ic-sentinel-val'), 'right-edge sentinel summary')
  assert.ok(PANEL.includes('ic-cover-img'), 'optional L2 cover image slot')
  assert.ok(PANEL.includes('setCoverFailed(true)'), 'silent fallback on image load error')
  assert.ok(PANEL.includes('.ic-panel.is-closed{display:none'), 'keeps Renderer mounted when collapsed')
  assert.ok(PANEL.includes('@starting-style') && PANEL.includes('transition-behavior:allow-discrete'), 'smooth discrete open/close transition')
})

test('panel is draggable, detachable, 3-edge magnetic snapping, and avoids containing-block overflow', () => {
  assert.ok(PANEL.includes('setPointerCapture'), 'pointer-capture dragging')
  assert.ok(PANEL.includes('detectSnap'), 'edge magnetic snap detection')
  assert.ok(PANEL.includes("'bottom'") && PANEL.includes("'left'") && PANEL.includes("'right'") && PANEL.includes("'float'"))
  assert.equal(PANEL.includes("['left', Math.max(0, left)],\n    ['right', Math.max(0, vw - (left + w))],\n    ['top'"), false, 'no top-edge magnetic snap')
  assert.ok(PANEL.includes('ArrowUp'), 'keyboard arrow movement')
  assert.ok(PANEL.includes('-webkit-user-select:none'), 'Safari drag selection guard')
  assert.ok(PANEL.includes('-webkit-app-region:no-drag'), 'Electron titlebar hit-test guard')
  assert.ok(PANEL.includes('TOP_SAFE_INSET'), 'safe top boundary below Electron header')
  assert.ok(PANEL.includes('lastDragEndRef'), 'post-drag click suppression guard')
  assert.equal(PANEL.includes('.ic-root{position:fixed;right:0;top:50%;transform:translateY(-50%)'), false, 'no transform containing block on .ic-root')
})

test('ChatGPT-grade streaming & fluid motion across chat UI and floating panel', () => {
  assert.ok(TAIL.includes("event?.type === 'assistant/live-chunk'"), 'tail projects live streaming chunks')
  assert.ok(TAIL.includes('tool-call-delta') && TAIL.includes("animation-frame"), 'publishes streaming frames at animation-frame cadence')
  assert.ok(TAIL.includes("'conversation.chat.node'") && TAIL.includes("groupTree: 'turn'"), 'mounts live node outside process folding during streaming')
  assert.ok(TAIL.includes("event.type === 'tool/result'") && TAIL.includes('rejected'), 'hides rejected server-validation attempts automatically')
  assert.ok(MOTION.includes('extractStreamingProgram') && MOTION.includes('hasRenderableProgram'), 'streaming partial JSON extractor present')
  assert.ok(MOTION.includes('MotionGrow') && MOTION.includes('UISkeleton'), 'smooth height transition & skeleton present')
  assert.ok(STYLES.includes('cubic-bezier(0.22, 1, 0.36, 1)'), 'expo-out deceleration easing configured')
  assert.ok(STYLES.includes('.dsh-openui > div > div > .iui-col > *'), 'targets inside Renderer wrapper divs cleanly')
  assert.ok(STYLES.includes('animation-delay: 70ms'), '70ms stagger cascade configured')
  assert.ok(STYLES.includes('prefers-reduced-motion: no-preference'), 'spatial motion respects reduced-motion preference')
  assert.ok(STYLES.includes('ic-ui-skeleton') && STYLES.includes('iui-bar-grow'), 'skeleton shimmer & chart grow motion present')
  assert.ok(PANEL.includes('is-snapping') && PANEL.includes('MotionGrow'), 'panel snap glide and body height transition present')
  assert.ok(PANEL.includes('autoFixProgram('), 'panel applies deterministic math/lint autoFix before rendering')
  assert.ok(BUNDLE.includes('extractStreamingProgram') || BUNDLE.includes('ic-ui-skeleton'), 'bundled client contains streaming skeleton & motion')
})

test('Daybreak for DSH, REVERIE, and Built by Cerberus0x compile cleanly into built artifacts', () => {
  assert.ok(BUNDLE.includes('Daybreak for DSH'), 'client bundle contains Daybreak for DSH brand')
  assert.ok(BUNDLE.includes('REVERIE'), 'client bundle contains REVERIE memory engine brand')
  assert.ok(BUNDLE.includes('Built by Cerberus0x'), 'client bundle contains Built by Cerberus0x attribution')
  const serverBundle = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.ok(
    serverBundle.includes('REVERIE 记忆板') || serverBundle.includes('REVERIE \\u8BB0\\u5FC6\\u677F'),
    'server bundle contains REVERIE 记忆板 label',
  )
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, 'daybreak-for-dsh', 'package name updated to daybreak-for-dsh')
  assert.ok(pkg.description.includes('Daybreak for DSH') && pkg.description.includes('REVERIE'))
  assert.ok(pkg.author.includes('Cerberus0x'))
  for (const locFile of ['../locale/zh.json', '../locale/en.json']) {
    const loc = JSON.parse(readFileSync(new URL(locFile, import.meta.url), 'utf8'))
    assert.equal(loc.meta.title, 'Daybreak for DSH')
    assert.ok(loc.meta.description.includes('REVERIE') && loc.meta.description.includes('Built by Cerberus0x'))
  }
  assert.ok(pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-locale'), 'declares optional dsh locale inject')
})

test('i18n layer maintains 100% zh/en key & placeholder parity, optional locale inject, and live switching', () => {
  const zhKeys = Object.keys(DICTS.zh).sort()
  const enKeys = Object.keys(DICTS.en).sort()
  assert.deepEqual(zhKeys, enKeys, 'zh and en dictionaries must have identical keys')
  for (const k of zhKeys) {
    const phZh = (DICTS.zh[k].match(/\{[A-Za-z0-9_]+\}/g) || []).sort()
    const phEn = (DICTS.en[k].match(/\{[A-Za-z0-9_]+\}/g) || []).sort()
    assert.deepEqual(phZh, phEn, `placeholder parity for ${k}`)
  }

  // client-entry must NOT put 'locale' in top-level inject array
  assert.equal(/export const inject\s*=\s*\[[^\]]*['"]locale['"]/.test(ENTRY), false, 'locale must stay optional')
  assert.ok(ENTRY.includes('attachLocaleContext(ctx)'), 'client-entry attaches optional locale context')

  // normalizeLocale maps zh* -> zh, all other locales -> en
  assert.equal(normalizeLocale('zh'), 'zh')
  assert.equal(normalizeLocale('zh-CN'), 'zh')
  assert.equal(normalizeLocale('zh-TW'), 'zh')
  assert.equal(normalizeLocale('zh_HK'), 'zh')
  assert.equal(normalizeLocale('en'), 'en')
  assert.equal(normalizeLocale('en-US'), 'en')
  assert.equal(normalizeLocale('ja'), 'en')
  assert.equal(normalizeLocale('fr'), 'en')
  assert.equal(normalizeLocale(''), 'zh')
  assert.equal(getLocale(), 'zh', 'headless Node defaults to zh')

  // Panel expired-deadline matcher supports both Chinese and English prompt strings
  assert.ok(PANEL.includes('倒计时已归零') && PANEL.includes('countdown has expired'))

  // Server-projected memory labels localize cleanly in en
  assert.equal(localizeMemoryLabel('REVERIE 记忆板', 'en'), 'REVERIE Memory Board')
  assert.equal(localizeMemoryLabel('项目 · MyApp', 'en'), 'Project · MyApp')
  assert.equal(localizeMemoryLabel('上次整理 12月2日 17:00', 'en'), 'Last organized 12/2 17:00')
  assert.equal(localizeMemoryLabel('已沉淀 3 份对话笔记，正在等待汇总为长期摘要。', 'en'), 'Captured 3 chat notes, waiting to be consolidated into a summary.')
  assert.ok(localizeLintHint('plain-formula', '裸公式', 'en').includes('Math()'))

  // README bilingual links and content parity
  const readmeZh = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const readmeEn = readFileSync(new URL('../README.en.md', import.meta.url), 'utf8')
  assert.ok(readmeZh.startsWith('[中文](README.md) · [English](README.en.md)'))
  assert.ok(readmeEn.startsWith('[中文](README.md) · [English](README.en.md)'))
  assert.ok(readmeEn.includes('Daybreak for DSH') && readmeEn.includes('REVERIE') && readmeEn.includes('Built by Cerberus0x'))

  // attachLocaleContext safely no-ops if host lacks locale service, and updates live when present
  const seen = []
  const unsub = subscribeLocale((loc) => seen.push(loc))
  try {
    const disposeNoop = attachLocaleContext({ inject() { throw new Error('no locale service') } })
    disposeNoop()

    let changeHandler = null
    let activeLang = 'en-US'
    const disposeLive = attachLocaleContext({
      inject(deps, cb) {
        assert.deepEqual(deps, ['locale'])
        cb({
          locale: { getSnapshot: () => ({ active: activeLang }) },
          on(ev, fn) {
            if (ev === 'locale/change') changeHandler = fn
            return () => { changeHandler = null }
          },
          effect(fn) { fn() },
        })
      },
    })
    assert.equal(getLocale(), 'en')
    activeLang = 'zh-CN'
    changeHandler({ active: 'zh-CN' })
    assert.equal(getLocale(), 'zh')
    changeHandler({ active: 'ja' })
    assert.equal(getLocale(), 'en')
    disposeLive()
    assert.deepEqual(seen, ['en', 'zh', 'en'])
  } finally {
    unsub()
    setLocale(null)
  }
})

test('built bundle SettingsPage renders pure English under en locale and switches back to zh live', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const prevWindow = globalThis.window
  let captured = null
  let localeListener = null
  let currentLang = 'en-US'
  let SettingsComp = null

  try {
    globalThis.window = {
      __ModuleLoader__: { load: (m) => { captured = m } },
      dispatchEvent: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { reload: () => {} },
    }
    const modFn = new Function('window', BUNDLE + '; return true;')
    modFn(globalThis.window)
    assert.ok(captured && typeof captured.factory === 'function', 'bundle loaded module factory')
    const mod = captured.factory(require)

    mod.apply({
      effect: (fn) => fn(),
      inject: (deps, cb) => {
        if (Array.isArray(deps) && deps[0] === 'locale') {
          cb({
            locale: { getSnapshot: () => ({ active: currentLang }) },
            on: (ev, fn) => {
              if (ev === 'locale/change') localeListener = fn
              return () => { localeListener = null }
            },
            effect: (fn) => fn(),
          })
        }
      },
      slots: {
        inject: (_name, fn) => fn(),
        register: (opts, Comp) => {
          if (opts && opts.name === 'plugins.bundle.config') SettingsComp = Comp
        },
      },
      sessions: { binding: () => undefined },
      uiConversation: { events: { register: () => () => {} }, binding: () => ({ target: () => ({}) }) },
    })

    assert.equal(typeof SettingsComp, 'function', 'SettingsPage registered')
    const enHtml = renderToStaticMarkup(React.createElement(SettingsComp, {}))
    const enText = enHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    assert.ok(enText.includes('Daybreak for DSH') && enText.includes('Built by Cerberus0x'))
    assert.ok(enText.includes('REVERIE Memory System') && enText.includes('Default panel view for new chats'))
    assert.equal(/[\u4e00-\u9fff]/.test(enText), false, 'English mode renders zero Chinese characters')

    const enSummary = renderToStaticMarkup(React.createElement(SettingsComp, { view: 'summary' }))
    assert.equal(/[\u4e00-\u9fff]/.test(enSummary), false, 'English summary renders zero Chinese characters')

    // Switch live to Chinese
    currentLang = 'zh-CN'
    localeListener({ active: 'zh-CN' })
    const zhHtml = renderToStaticMarkup(React.createElement(SettingsComp, {}))
    assert.ok(zhHtml.includes('新对话默认展示哪块面板') && zhHtml.includes('启用 REVERIE 记忆系统（独立开关）'))
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('P1-9: lint.ts enforces MAX_PROGRAM_CHARS, strict background boundaries, comments, unclosed strings, and unified normalization', () => {
  assert.equal(MAX_PROGRAM_CHARS, 200_000)

  // Oversized input returns program-too-large and is left untouched by normalize/autoFix
  const oversized = 'root = Col([])\n// ' + 'x'.repeat(MAX_PROGRAM_CHARS)
  const overFindings = lintProgram(oversized)
  assert.equal(overFindings.length, 1)
  assert.equal(overFindings[0].rule, 'program-too-large')
  assert.equal(autoFixProgram(oversized), oversized)
  assert.equal(normalizeOpenuiProgram(oversized), oversized)

  // False-positive traps: my_background, background_color, "mutedBlue", // comments, prose text, unclosed string
  const trickySafe = [
    'root = Col([c1, c2, c3])',
    '// { background: "muted" } inside line comment must be ignored',
    'c1 = Card([Text("示例 { background: \\"muted\\" } 和 background: faint")], { my_background: "muted", background_color: "faint", background: "mutedBlue" })',
    'c2 = Card([Text("正常文本")], { background: "surface" })',
    'c3 = Text("trailing unclosed literal',
  ].join('\n')
  assert.equal(lintProgram(trickySafe).some((f) => f.rule === 'text-token-as-background'), false)
  assert.equal(normalizeOpenuiProgram(trickySafe), trickySafe)

  // Real background: faint / muted / "faint" / "muted" in object property positions are flagged and normalized
  const fixable = [
    'root = Col([a, b, c])',
    'a = Card([Text("公式 E = mc^2", "sm")], { background: "muted" })',
    'b = Card([Text("x", "sm")], { background: faint })',
    'c = Card([Text("y", "sm")], { "background": "faint" })',
  ].join('\n')
  const findings = lintProgram(fixable)
  assert.ok(findings.some((f) => f.rule === 'text-token-as-background'))
  assert.ok(findings.some((f) => f.rule === 'plain-formula'))

  const once = normalizeOpenuiProgram(fixable)
  const twice = normalizeOpenuiProgram(once)
  assert.equal(once, twice, 'normalizeOpenuiProgram must be idempotent')
  assert.ok(once.includes('{ background: "surface" }'))
  assert.ok(once.includes('{ "background": "surface" }'))
  assert.ok(once.includes('$E = mc^2$'))
  assert.equal(lintProgram(once).some((f) => f.rule === 'text-token-as-background' || f.rule === 'plain-formula'), false)

  // All 3 non-streaming entrypoints normalize via normalizeOpenuiProgram
  assert.ok(OPENUI_SERVER.includes('normalizeOpenuiProgram(program)'))
  assert.ok(TAIL.includes('streaming ? program : normalizeOpenuiProgram(program)'))
  assert.ok(ENTRY.includes('streaming ? program : normalizeOpenuiProgram(program)'))
})

test('P1-9 & P2-2: built bundle unifies OpenUIView/OpenUIChatNode normalization, suppresses terminal rejections, and gates watchBuild behind dev flag', async () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const prevWindow = globalThis.window
  const prevFetch = globalThis.fetch
  const prevDevFlag = globalThis.__DAYBREAK_DEV_RELOAD__

  function runBundle({ devReload }) {
    const fetchCalls = []
    const scheduled = []
    const cleared = []
    const effectDisposers = []
    let nextTimerId = 1
    let captured = null
    let toolView = null
    let chatNode = null
    let eventDef = null

    delete globalThis.__DAYBREAK_DEV_RELOAD__
    if (devReload) globalThis.__DAYBREAK_DEV_RELOAD__ = true

    globalThis.fetch = (url, opts) => {
      fetchCalls.push({ url: String(url), signal: opts && opts.signal })
      return Promise.resolve({
        ok: true,
        json: async () => ({ hash: 'h-1' }),
      })
    }
    globalThis.window = {
      __ModuleLoader__: { load: (m) => { captured = m } },
      dispatchEvent: () => {},
      setTimeout: (fn, ms) => {
        const id = nextTimerId++
        scheduled.push({ id, fn, ms, cleared: false })
        return id
      },
      clearTimeout: (id) => {
        cleared.push(id)
        const item = scheduled.find((s) => s.id === id)
        if (item) item.cleared = true
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { reload: () => {} },
    }

    const modFn = new Function('window', BUNDLE + '; return true;')
    modFn(globalThis.window)
    const mod = captured.factory(require)
    mod.apply({
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') effectDisposers.push(d)
      },
      inject: () => {},
      slots: {
        inject: (_n, fn) => fn(),
        register: (opts, Comp) => {
          if (opts && opts.name === 'tool.call.toolview') toolView = Comp
          if (opts && opts.name === 'conversation.chat.node') chatNode = Comp
        },
      },
      sessions: { binding: () => undefined },
      uiConversation: {
        events: {
          register: (def) => {
            eventDef = def
            return () => {}
          },
        },
        binding: () => ({ target: () => ({}) }),
      },
    })

    return { fetchCalls, scheduled, cleared, effectDisposers, toolView, chatNode, eventDef }
  }

  try {
    // 1. Production mode: zero /build requests and zero dev build timers
    const prod = runBundle({ devReload: false })
    for (const item of prod.scheduled) {
      if (!item.cleared) item.fn()
    }
    assert.equal(
      prod.fetchCalls.filter((c) => c.url.includes('/build')).length,
      0,
      'production mode must never poll /build',
    )

    // 2. OpenUIView and OpenUIChatNode normalize identical non-streaming program (no fallback <pre>, identical Card content)
    const rawProg = 'root = Col([c])\nc = Card([Text("E = mc^2", "sm")], { background: "muted" })'
    const viewHtml = renderToStaticMarkup(
      React.createElement(prod.toolView, { block: { args: { program: rawProg } }, phase: 'result' }),
    )
    const tailHtml = renderToStaticMarkup(
      React.createElement(prod.chatNode, { sessionId: 's1', node: { id: 'c1', data: { callId: 'c1', program: rawProg, streaming: false } } }),
    )
    assert.ok(viewHtml.includes('iui-') && tailHtml.includes('iui-'))
    assert.equal(viewHtml.includes('white-space:pre-wrap'), false)

    // 3. openuiDefinition suppresses terminal rejection message ("已达到自动修正次数上限")
    const started = prod.eventDef.start(
      {},
      { event: { type: 'tool/call', seq: 1, data: { callId: 'c-term', name: 'render_ui', arguments: JSON.stringify({ program: rawProg }) } } },
    )
    const updated = prod.eventDef.update(
      { state: started },
      {
        event: {
          type: 'tool/result',
          data: {
            message: {
              source: { callId: 'c-term' },
              content: [{ type: 'text', text: '已达到自动修正次数上限，请用简洁的纯文本回答用户，不要再反复调用 render_ui。' }],
            },
          },
        },
      },
    )
    assert.equal(updated.rejected, true)
    assert.equal(
      prod.eventDef.buildViewNode({ key: 'k', id: 'c-term', state: updated, start: { event: { seq: 1 }, location: 'main' } }),
      null,
    )

    // 3b. openuiDefinition suppresses companion_only pause message ("Daybreak 交互卡片已暂停")
    const startedPaused = prod.eventDef.start(
      {},
      { event: { type: 'tool/call', seq: 2, data: { callId: 'c-pause', name: 'render_ui', arguments: JSON.stringify({ program: rawProg }) } } },
    )
    const paused = prod.eventDef.update(
      { state: startedPaused },
      {
        event: {
          type: 'tool/result',
          data: {
            message: {
              source: { callId: 'c-pause' },
              content: [{ type: 'text', text: '当前处于「仅用伴生板」模式，Daybreak 交互卡片已暂停。请直接用清爽 Markdown 或宿主自带可视化回复回答用户，不要调用 render_ui。' }],
            },
          },
        },
      },
    )
    assert.equal(paused.rejected, true)
    assert.equal(
      prod.eventDef.buildViewNode({ key: 'k2', id: 'c-pause', state: paused, start: { event: { seq: 2 }, location: 'main' } }),
      null,
    )

    // 4. Dev reload enabled: schedules watcher timer, calls /build, and dispose clears timer + aborts active fetch
    const dev = runBundle({ devReload: true })
    const buildTimers = dev.scheduled.filter((s) => s.ms === 1500)
    assert.equal(buildTimers.length, 1, 'dev mode schedules initial build watcher timer')
    buildTimers[0].fn()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(dev.fetchCalls.filter((c) => c.url.includes('/build')).length, 1)
    assert.ok(dev.scheduled.some((s) => s.ms === 4000 && !s.cleared), 'reschedules 4s poll while mounted')

    // Simulate in-flight fetch on next tick, then dispose via ctx.effect cleanup
    let inFlightResolve
    globalThis.fetch = (url, opts) => {
      dev.fetchCalls.push({ url: String(url), signal: opts && opts.signal })
      return new Promise((resolve) => {
        inFlightResolve = resolve
      })
    }
    const nextPoll = dev.scheduled.find((s) => s.ms === 4000 && !s.cleared)
    nextPoll.fn()
    await new Promise((r) => setTimeout(r, 10))
    for (const d of dev.effectDisposers) d()
    const lastCall = dev.fetchCalls[dev.fetchCalls.length - 1]
    assert.equal(lastCall.signal && lastCall.signal.aborted, true, 'dispose aborts in-flight /build fetch')
    if (inFlightResolve) inFlightResolve({ ok: true, json: async () => ({ hash: 'h-2' }) })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(dev.scheduled.filter((s) => !s.cleared && s.ms === 4000).length, 1, 'no new poll scheduled after dispose')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = prevFetch
    if (prevDevFlag === undefined) delete globalThis.__DAYBREAK_DEV_RELOAD__
    else globalThis.__DAYBREAK_DEV_RELOAD__ = prevDevFlag
  }
})

test('P1-7 & P1-8: panel and settings UI enforce consolidate error handling and async session/ledger race guards', () => {
  // P1-7: both panel and settings inspect body.status === failed/partial/disabled before showing success
  assert.ok(PANEL.includes("status === 'failed' || status === 'partial' || status === 'disabled'"))
  assert.ok(SETTINGS.includes("status === 'failed' || status === 'partial' || status === 'disabled'"))

  // P1-8: panel validates sourceSessionId, bindingVersion, revision monotonicity, and uses AbortController + mutationGenRef
  assert.ok(PANEL.includes('body.sourceSessionId'))
  assert.ok(PANEL.includes('mutationGenRef'))
  assert.ok(PANEL.includes('pollAbortRef'))
  assert.ok(PANEL.includes('nextRev < revisionRef.current'))

  // P1-8: settings immediately clears ledgerDetail/selectedKeys/confirmClearId on switch and validates targetId + gen
  assert.ok(SETTINGS.includes('detailReqGenRef'))
  assert.ok(SETTINGS.includes('detailAbortRef'))
  assert.ok(SETTINGS.includes('setLedgerDetail(null)'))
  assert.ok(SETTINGS.includes('setSelectedKeys([])'))
  assert.ok(SETTINGS.includes("setConfirmClearId('')"))
  assert.ok(SETTINGS.includes('detail.ledgerId === ledgerId'))
})

test('close-verifier: OpenUIView & OpenUIChatNode enforce > MAX_PROGRAM_CHARS before Renderer, emit data-openui-fallback, and wire busy/nothing_pending/backoff UI', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const prevWindow = globalThis.window
  let captured = null
  let toolView = null
  let chatNode = null
  let localeListener = null
  let activeLang = 'zh-CN'

  try {
    globalThis.window = {
      __ModuleLoader__: { load: (m) => { captured = m } },
      dispatchEvent: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { reload: () => {} },
    }
    const modFn = new Function('window', BUNDLE + '; return true;')
    modFn(globalThis.window)
    const mod = captured.factory(require)
    mod.apply({
      effect: (fn) => fn(),
      inject: (deps, cb) => {
        if (Array.isArray(deps) && deps[0] === 'locale') {
          cb({
            locale: { getSnapshot: () => ({ active: activeLang }) },
            on: (ev, fn) => {
              if (ev === 'locale/change') localeListener = fn
              return () => { localeListener = null }
            },
            effect: (fn) => fn(),
          })
        }
      },
      slots: {
        inject: (_n, fn) => fn(),
        register: (opts, Comp) => {
          if (opts && opts.name === 'tool.call.toolview') toolView = Comp
          if (opts && opts.name === 'conversation.chat.node') chatNode = Comp
        },
      },
      sessions: { binding: () => undefined },
      uiConversation: { events: { register: () => () => {} }, binding: () => ({ target: () => ({}) }) },
    })

    // 1. Both source entrypoints check MAX_PROGRAM_CHARS strictly before hasRenderableProgram / <Renderer>
    assert.ok(ENTRY.includes('MAX_PROGRAM_CHARS'))
    assert.ok(TAIL.includes('MAX_PROGRAM_CHARS'))
    assert.ok(ENTRY.indexOf('MAX_PROGRAM_CHARS') < ENTRY.indexOf('hasRenderableProgram(displayProgram)'))
    assert.ok(TAIL.indexOf('MAX_PROGRAM_CHARS') < TAIL.indexOf('hasRenderableProgram(displayProgram)'))
    assert.ok(ENTRY.includes('data-openui-fallback="true"'))

    // 2. Program exceeding MAX_PROGRAM_CHARS (even valid Col/Text syntax) bypasses Renderer completely in both streaming & final states
    const prefix = 'root = Col([Text("'
    const suffix = '")])'
    const overLen = MAX_PROGRAM_CHARS + 10
    const overProg = prefix + 'A'.repeat(overLen - prefix.length - suffix.length) + suffix
    assert.ok(overProg.length > MAX_PROGRAM_CHARS)

    for (const phase of ['result', 'streaming']) {
      const html = renderToStaticMarkup(
        React.createElement(toolView, { block: { args: { program: overProg } }, phase }),
      )
      assert.ok(html.includes('data-openui-oversized="true"'), `OpenUIView (${phase}) must render oversized notice`)
      assert.ok(html.includes(String(MAX_PROGRAM_CHARS)))
      assert.ok(html.includes('卡片内容过长'))
      assert.equal(html.includes('iui-col'), false, 'oversized OpenUIView must not render OpenUI components')
      assert.equal(html.includes('iui-text'), false)
      assert.equal(html.includes('ic-ui-skeleton'), false)
      assert.equal(html.includes('data-openui-fallback'), false)
    }

    for (const streaming of [false, true]) {
      const html = renderToStaticMarkup(
        React.createElement(chatNode, {
          sessionId: 's-over',
          node: { id: 'n-over', data: { callId: 'c-over', program: overProg, streaming } },
        }),
      )
      assert.ok(html.includes('data-openui-oversized="true"'), `OpenUIChatNode (streaming=${streaming}) must render oversized notice`)
      assert.ok(html.includes(String(MAX_PROGRAM_CHARS)))
      assert.ok(html.includes('卡片内容过长'))
      assert.equal(html.includes('iui-col'), false, 'oversized OpenUIChatNode must not render OpenUI components')
      assert.equal(html.includes('iui-text'), false)
      assert.equal(html.includes('ic-ui-skeleton'), false)
    }

    // Switch locale to en and check English oversized notice
    activeLang = 'en-US'
    localeListener({ active: 'en-US' })
    const enOverHtml = renderToStaticMarkup(
      React.createElement(chatNode, {
        sessionId: 's-over-en',
        node: { id: 'n-over-en', data: { callId: 'c-over-en', program: overProg, streaming: false } },
      }),
    )
    assert.ok(enOverHtml.includes('Interactive card is too large'))
    assert.ok(enOverHtml.includes(String(MAX_PROGRAM_CHARS)))
    assert.equal(enOverHtml.includes('iui-col'), false)

    // 3. Exact boundary length (=== MAX_PROGRAM_CHARS) renders normally through <Renderer>
    const exactProg = prefix + 'B'.repeat(MAX_PROGRAM_CHARS - prefix.length - suffix.length) + suffix
    assert.equal(exactProg.length, MAX_PROGRAM_CHARS)
    const exactViewHtml = renderToStaticMarkup(
      React.createElement(toolView, { block: { args: { program: exactProg } }, phase: 'result' }),
    )
    const exactTailHtml = renderToStaticMarkup(
      React.createElement(chatNode, {
        sessionId: 's-exact',
        node: { id: 'n-exact', data: { callId: 'c-exact', program: exactProg, streaming: false } },
      }),
    )
    assert.ok(exactViewHtml.includes('iui-col') && exactViewHtml.includes('iui-text'))
    assert.ok(exactTailHtml.includes('iui-col') && exactTailHtml.includes('iui-text'))
    assert.equal(exactViewHtml.includes('data-openui-oversized'), false)
    assert.equal(exactTailHtml.includes('data-openui-oversized'), false)

    // 4. Empty non-streaming OpenUIView emits data-openui-fallback="true"
    const emptyFallbackHtml = renderToStaticMarkup(
      React.createElement(toolView, { block: { args: { program: '   ' } }, phase: 'result' }),
    )
    assert.ok(emptyFallbackHtml.includes('data-openui-fallback="true"'))

    // 5. Panel & SettingsPage handle workspace_busy / nothing_pending / retry_backoff accurately in zh & en
    assert.ok(PANEL.includes("reason === 'workspace_busy'") && PANEL.includes('panel.toast.memoryBusy'))
    assert.ok(PANEL.includes("reason === 'nothing_pending'") && PANEL.includes('panel.toast.memoryUpToDate'))
    assert.ok(PANEL.includes("reason === 'retry_backoff'") && PANEL.includes('panel.toast.memoryBackoff'))
    assert.ok(SETTINGS.includes("reason === 'workspace_busy'") && SETTINGS.includes('settings.memory.consolidateBusy'))
    assert.ok(SETTINGS.includes("reason === 'nothing_pending'") && SETTINGS.includes('settings.memory.consolidateUpToDate'))
    assert.ok(SETTINGS.includes("reason === 'retry_backoff'") && SETTINGS.includes('settings.memory.consolidateBackoff'))
    for (const k of [
      'tail.programTooLarge',
      'panel.toast.memoryBusy',
      'panel.toast.memoryUpToDate',
      'panel.toast.memoryBackoff',
      'panel.toast.memoryCooldown',
      'settings.memory.consolidateBusy',
      'settings.memory.consolidateUpToDate',
      'settings.memory.consolidateBackoff',
      'settings.memory.consolidateCooldown',
      'settings.err.providerUnavailable',
      'settings.err.invalidCustomEndpoint',
      'settings.err.pythonMissing',
      'settings.err.keyReadError',
    ]) {
      assert.ok(typeof DICTS.zh[k] === 'string' && DICTS.zh[k].length > 0, `zh missing ${k}`)
      assert.ok(typeof DICTS.en[k] === 'string' && DICTS.en[k].length > 0, `en missing ${k}`)
      assert.ok(BUNDLE.includes(DICTS.en[k]), `bundle missing en text for ${k}`)
      assert.ok(BUNDLE.includes(DICTS.zh[k]), `bundle missing zh text for ${k}`)
    }
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    setLocale(null)
  }
})

test('P1-f: src/i18n.ts cooldown keys have 100% zh/en parity and panel/settings UI handle cooldown_deferred distinctly', () => {
  // 1. Full dictionary parity including cooldown keys
  const zhKeys = Object.keys(DICTS.zh).sort()
  const enKeys = Object.keys(DICTS.en).sort()
  assert.deepEqual(zhKeys, enKeys)
  assert.ok(zhKeys.includes('panel.toast.memoryCooldown'))
  assert.ok(zhKeys.includes('settings.memory.consolidateCooldown'))
  assert.equal(
    t('panel.toast.memoryCooldown', undefined, 'zh'),
    DICTS.zh['panel.toast.memoryCooldown'],
  )
  assert.equal(
    t('panel.toast.memoryCooldown', undefined, 'en'),
    DICTS.en['panel.toast.memoryCooldown'],
  )
  assert.equal(
    t('settings.memory.consolidateCooldown', undefined, 'zh'),
    DICTS.zh['settings.memory.consolidateCooldown'],
  )
  assert.equal(
    t('settings.memory.consolidateCooldown', undefined, 'en'),
    DICTS.en['settings.memory.consolidateCooldown'],
  )
  assert.notEqual(DICTS.zh['panel.toast.memoryCooldown'], DICTS.en['panel.toast.memoryCooldown'])
  assert.notEqual(
    DICTS.zh['settings.memory.consolidateCooldown'],
    DICTS.en['settings.memory.consolidateCooldown'],
  )

  // Assert both zh and en cooldown messages describe pending status + later chat update or manual retry
  // without promising automatic consolidation on an idle/quiet session
  for (const key of ['panel.toast.memoryCooldown', 'settings.memory.consolidateCooldown']) {
    const zhVal = DICTS.zh[key]
    const enVal = DICTS.en[key]
    assert.ok(zhVal.includes('暂存') && zhVal.includes('待整理'), `${key} zh must indicate pending status`)
    assert.ok(zhVal.includes('后续对话更新') && zhVal.includes('手动整理'), `${key} zh must mention later chat update or manual retry`)
    assert.equal(/空闲|闲置|静默自动|后台自动汇总|稍后会自动/.test(zhVal), false, `${key} zh must not promise idle auto-consolidation`)

    assert.ok(/\bpending\b/i.test(enVal), `${key} en must indicate pending status`)
    assert.ok(/later chat update/i.test(enVal) && /\bretry\b/i.test(enVal), `${key} en must mention later chat update or manual retry`)
    assert.equal(/\bidle\b|auto[- ]?consolidat|automatically later/i.test(enVal), false, `${key} en must not promise idle auto-consolidation`)
  }

  // 2. Panel and SettingsPage handle reason === 'cooldown_deferred' distinctly from nothing_pending and error states
  assert.ok(PANEL.includes("reason === 'cooldown_deferred'") && PANEL.includes('panel.toast.memoryCooldown'))
  assert.ok(PANEL.includes('!isCooldown') && PANEL.includes('if (isCooldown)'))
  assert.ok(SETTINGS.includes("reason === 'cooldown_deferred'") && SETTINGS.includes('settings.memory.consolidateCooldown'))
  assert.ok(SETTINGS.includes("msg.includes('cooldown_deferred')") && SETTINGS.includes('!isCooldown'))
  assert.ok(BUNDLE.includes('cooldown_deferred'))
  assert.ok(BUNDLE.includes(DICTS.zh['panel.toast.memoryCooldown']))
  assert.ok(BUNDLE.includes(DICTS.en['panel.toast.memoryCooldown']))
  assert.ok(BUNDLE.includes(DICTS.zh['settings.memory.consolidateCooldown']))
  assert.ok(BUNDLE.includes(DICTS.en['settings.memory.consolidateCooldown']))
})

test('UX copy audit: current behavior alignment, zero dev jargon, exact guide cross-references, and zh/en hygiene', () => {
  const zhForbidden = [
    /存到哪里/,
    /保存位置/,
    /互不干扰/,
    /自动存到/,
    /长期记忆引擎/,
    /总记忆/,
    /鉴权/,
    /来源校验/,
    /为您/,
    /为你/,
    /畅享/,
    /开启.*之旅/,
    /您/,
    /不记入日志/,
    /修正请求/,
    /授权异常/,
    /遇到异常/,
    /[!！～]/,
  ]
  const enForbidden = [
    /\bdestinations?\b/i,
    /origin verification/i,
    /\bAPI Key\b/i,
    /rejected the request/i,
    /never logged/i,
    /[!~]/,
    /[\u4e00-\u9fff]/,
  ]

  for (const [key, val] of Object.entries(DICTS.zh)) {
    for (const re of zhForbidden) {
      assert.equal(re.test(val), false, `zh[${key}] must not match ${re}: ${val}`)
    }
    if (key !== 'view.deadline.settleMsg') {
      assert.equal(/。$/.test(val), false, `zh[${key}] must not end with trailing period: ${val}`)
    }
  }

  for (const [key, val] of Object.entries(DICTS.en)) {
    for (const re of enForbidden) {
      assert.equal(re.test(val), false, `en[${key}] must not match ${re}: ${val}`)
    }
    if (key !== 'view.deadline.settleMsg') {
      assert.equal(/\.$/.test(val), false, `en[${key}] must not end with trailing period: ${val}`)
    }
  }

  assert.ok(
    DICTS.zh['settings.guide.s1Item1'].includes(DICTS.zh['settings.defaultScope.title']),
    'zh guide s1Item1 must reference exact defaultScope title',
  )
  assert.ok(
    DICTS.en['settings.guide.s1Item1'].includes(DICTS.en['settings.defaultScope.title']),
    'en guide s1Item1 must reference exact defaultScope title',
  )
  assert.ok(
    DICTS.zh['settings.guide.s2Item2'].includes(DICTS.zh['panel.menu.consolidateBtn']),
    'zh guide s2Item2 must reference exact consolidate button label',
  )
  assert.ok(
    DICTS.en['settings.guide.s2Item2'].includes(DICTS.en['panel.menu.consolidateBtn']),
    'en guide s2Item2 must reference exact consolidate button label',
  )
  assert.ok(
    DICTS.zh['settings.memory.recentDesc'].includes('默认开启'),
    'zh recentDesc must state on by default',
  )
  assert.match(
    DICTS.en['settings.memory.recentDesc'],
    /on by default/i,
    'en recentDesc must state on by default',
  )
})
