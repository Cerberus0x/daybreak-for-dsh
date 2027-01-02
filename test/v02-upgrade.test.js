import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import { build } from 'esbuild'

import { DICTS, localizeMemoryLabel, setLocale, t } from '../src/i18n.ts'
import { MAX_PROGRAM_CHARS, autoFixProgram, lintProgram, normalizeOpenuiProgram } from '../src/lint.ts'
import { projectMemorySnapshotToAssets } from '../src/server/memory-provider.js'
import { createLoopbackBridge, createMempipeRuntime, parseSummaryMarkdown } from '../src/server/mempipe-runtime.js'
import { ALLOWED_UI_DENSITIES, DEFAULT_SETTINGS, normalizeSettings } from '../src/server/settings.js'
import { buildProgram } from '../src/view.js'

const require = createRequire(import.meta.url)
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const { Renderer, useTriggerAction, defineComponent, createLibrary } = require('@openuidev/react-lang')
const { createParser, createStore, evaluate, evaluateRoot } = require('@openuidev/lang-core')
const { z } = require('zod/v4')

const ROOT = new URL('..', import.meta.url)
const read = (rel) => readFileSync(new URL(rel, ROOT), 'utf8')

const BUNDLE = read('lib/client.js')
const OPENUI_SCHEMA = JSON.parse(read('src/server/openui-schema.json'))
const openuiParser = createParser(OPENUI_SCHEMA.schema, OPENUI_SCHEMA.root)

const tempDirs = []
const serverCleanups = []

after(async () => {
  for (const fn of serverCleanups.splice(0)) {
    await fn()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Bundle a TypeScript/TSX source entry in memory (zero temp files on disk) and load it. */
async function loadTsModule(entryPoint) {
  const res = await build({
    entryPoints: [new URL(entryPoint, ROOT).pathname],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: ['node20'],
    jsx: 'automatic',
    loader: { '.css': 'text', '.txt': 'text' },
    external: [
      'react',
      'react/jsx-runtime',
      'react-dom',
      'react-dom/server',
      'lucide-react',
      'katex',
      '@openuidev/react-lang',
      '@openuidev/lang-core',
      'zod',
      'zod/v4',
      '@deepseek-ai/*',
    ],
  })
  const mod = { exports: {} }
  const fn = new Function('require', 'module', 'exports', res.outputFiles[0].text)
  fn(require, mod, mod.exports)
  return mod.exports
}

const [
  libraryMod,
  actionsMod,
  htmlViewMod,
  markdownMod,
  controlsMod,
  tableMod,
  errorBoundaryMod,
  clientSettingsMod,
  motionMod,
  stateStoreMod,
  lintNoticeMod,
] = await Promise.all([
  loadTsModule('src/vendor/openui/library.ts'),
  loadTsModule('src/vendor/openui/actions.ts'),
  loadTsModule('src/vendor/openui/components/html-view.tsx'),
  loadTsModule('src/vendor/openui/components/markdown.tsx'),
  loadTsModule('src/vendor/openui/components/controls.tsx'),
  loadTsModule('src/vendor/openui/components/table.tsx'),
  loadTsModule('src/error-boundary.tsx'),
  loadTsModule('src/client-settings.ts'),
  loadTsModule('src/motion.tsx'),
  loadTsModule('src/state-store.ts'),
  loadTsModule('src/lint-notice.tsx'),
])

function loadClientBundle({ lang = 'zh-CN', devDiagnostics } = {}) {
  const prevWindow = globalThis.window
  const prevDiag = globalThis.__DAYBREAK_DEV_DIAGNOSTICS__
  let captured = null
  let toolView = null
  let chatNode = null
  let settingsComp = null
  let eventDef = null
  let localeListener = null
  let activeLang = lang
  const dispatchedEvents = []

  if (devDiagnostics === undefined) delete globalThis.__DAYBREAK_DEV_DIAGNOSTICS__
  else globalThis.__DAYBREAK_DEV_DIAGNOSTICS__ = devDiagnostics

  globalThis.window = {
    __ModuleLoader__: { load: (m) => { captured = m } },
    dispatchEvent: (ev) => { dispatchedEvents.push(ev) },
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
        if (opts && opts.name === 'plugins.bundle.config') settingsComp = Comp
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

  return {
    toolView,
    chatNode,
    settingsComp,
    eventDef,
    dispatchedEvents,
    setLang(next) {
      activeLang = next
      if (localeListener) localeListener({ active: next })
    },
    restore() {
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
      if (prevDiag === undefined) delete globalThis.__DAYBREAK_DEV_DIAGNOSTICS__
      else globalThis.__DAYBREAK_DEV_DIAGNOSTICS__ = prevDiag
      setLocale(null)
    },
  }
}

async function callRoute(handler, method, body, query = '') {
  const req = Object.assign(
    Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
    {
      method,
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
      url: '/x' + query,
    },
  )
  const res = { statusCode: 0, setHeader() {}, end(b) { this.body = b } }
  await handler(req, res)
  return { status: res.statusCode, json: JSON.parse(res.body) }
}

test('P0-1: Image renders verified http(s) URLs safely without Photo ReferenceError and falls back calmly on invalid URLs', () => {
  const mediaSrc = read('src/vendor/openui/components/media.tsx')
  assert.equal(mediaSrc.includes('<Photo'), false, 'broken <Photo> component call removed')
  assert.equal(/\bconst\s+searches\s*=/.test(mediaSrc), false, 'dead searches map removed')
  assert.ok(mediaSrc.includes('http(s)') && !mediaSrc.includes('a photo is found for alt'))

  // Valid http(s) URL renders lazy, no-referrer <img> with aspectRatio, radius, fit
  const validHtml = renderToStaticMarkup(
    React.createElement(Renderer, {
      library: libraryMod.library,
      response: 'root = Col([Image("https://example.com/photo.png", "Alpine ridge", 1.5, "md", "contain")])',
    }),
  )
  assert.ok(validHtml.includes('<img '))
  assert.ok(validHtml.includes('src="https://example.com/photo.png"'))
  assert.ok(validHtml.includes('alt="Alpine ridge"'))
  assert.ok(validHtml.includes('loading="lazy"'))
  assert.ok(validHtml.includes('referrerPolicy="no-referrer"') || validHtml.includes('referrerpolicy="no-referrer"'))
  assert.ok(validHtml.includes('aspect-ratio:1.5'))
  assert.ok(validHtml.includes('var(--iui-radius-md)'))
  assert.ok(validHtml.includes('is-contain'))

  // Dangerous or non-http(s) URLs never render <img> and show calm placeholder box with alt
  for (const badSrc of [
    'javascript:alert(1)',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'file:///etc/passwd',
    '/relative/path.png',
    '',
  ]) {
    const badHtml = renderToStaticMarkup(
      React.createElement(Renderer, {
        library: libraryMod.library,
        response: `root = Col([Image(${JSON.stringify(badSrc)}, "Diagram preview")])`,
      }),
    )
    assert.equal(badHtml.includes('<img'), false, `must reject unsafe/non-http URL: ${badSrc}`)
    assert.ok(badHtml.includes('iui-image is-error'), `marks placeholder error state for ${badSrc}`)
    assert.ok(badHtml.includes('iui-image-empty-box') && badHtml.includes('lucide-image'))
    assert.ok(badHtml.includes('Diagram preview'))
  }
})

test('P0-2: CardErrorBoundary wraps OpenUIChatNode & OpenUIView, auto-resets on resetKey, and never leaks raw <pre> unless devDiagnostics is true', () => {
  const { CardErrorBoundary, CardErrorFallback } = errorBoundaryMod
  const tailSrc = read('src/openui-tail.tsx')
  const entrySrc = read('src/client-entry.tsx')

  assert.ok(/<CardErrorBoundary[\s\S]*?<Renderer\b/.test(tailSrc), 'OpenUIChatNode wraps Renderer in CardErrorBoundary')
  assert.ok(/<CardErrorBoundary[\s\S]*?<Renderer\b/.test(entrySrc), 'OpenUIView wraps Renderer in CardErrorBoundary')

  // CardErrorBoundary lifecycle: error capture, consumer fallback without <pre>, devDiagnostics <pre>, resetKey auto-reset
  const rawCode = 'root = Col([BrokenWidget("SECRET_SOURCE_MARKER")])'
  const boundary = new CardErrorBoundary({
    resetKey: 'call-1:v1',
    locale: 'zh',
    rawFallback: rawCode,
    devDiagnostics: false,
    onAskFix: () => {},
    children: React.createElement('div', null, 'OK_CHILD'),
  })
  assert.equal(renderToStaticMarkup(boundary.render()), '<div>OK_CHILD</div>')

  const errPatch = CardErrorBoundary.getDerivedStateFromError(new Error('INTERNAL_STACK_LEAK'))
  boundary.state = { ...boundary.state, ...errPatch }
  const prodHtml = renderToStaticMarkup(boundary.render())
  assert.ok(prodHtml.includes(DICTS.zh['card.error.title']))
  assert.ok(prodHtml.includes(DICTS.zh['card.error.desc']))
  assert.ok(prodHtml.includes(DICTS.zh['card.error.retryBtn']))
  assert.ok(prodHtml.includes(DICTS.zh['card.error.askFixBtn']))
  assert.equal(prodHtml.includes('<pre'), false, 'production fallback must never render <pre>')
  assert.equal(prodHtml.includes('SECRET_SOURCE_MARKER'), false, 'production fallback must not leak raw OpenUI code')
  assert.equal(prodHtml.includes('INTERNAL_STACK_LEAK'), false, 'production fallback must not leak raw JS error')

  // English fallback with devDiagnostics: true shows diagnostic <pre>
  const devFallbackHtml = renderToStaticMarkup(
    React.createElement(CardErrorFallback, {
      locale: 'en',
      rawFallback: rawCode,
      devDiagnostics: true,
      onRetry: () => {},
      onAskFix: () => {},
      dataOpenuiFallback: true,
    }),
  )
  assert.ok(devFallbackHtml.includes(DICTS.en['card.error.title']))
  assert.ok(devFallbackHtml.includes('data-openui-fallback="true"'))
  assert.ok(devFallbackHtml.includes('<pre class="dsh-openui-error-raw">'))
  assert.ok(devFallbackHtml.includes('SECRET_SOURCE_MARKER'))

  // Same resetKey does not clear error; changing resetKey auto-resets error to null
  assert.equal(
    CardErrorBoundary.getDerivedStateFromProps({ ...boundary.props, resetKey: 'call-1:v1' }, boundary.state),
    null,
  )
  const resetPatch = CardErrorBoundary.getDerivedStateFromProps(
    { ...boundary.props, resetKey: 'call-1:v2' },
    boundary.state,
  )
  assert.deepEqual(resetPatch, { error: null, lastResetKey: 'call-1:v2' })

  // Built bundle OpenUIView: empty/fallback card uses CardErrorFallback with data-openui-fallback="true" and zero <pre> by default
  const envProd = loadClientBundle({ lang: 'zh-CN', devDiagnostics: false })
  try {
    const emptyHtml = renderToStaticMarkup(
      React.createElement(envProd.toolView, { block: { id: 'blk-1', args: { program: '   ' } }, phase: 'result' }),
    )
    assert.ok(emptyHtml.includes('data-openui-fallback="true"'))
    assert.ok(emptyHtml.includes(DICTS.zh['card.error.title']))
    assert.equal(emptyHtml.includes('<pre'), false, 'OpenUIView fallback hides raw <pre> when devDiagnostics is false')
  } finally {
    envProd.restore()
  }

  const envDev = loadClientBundle({ lang: 'en-US', devDiagnostics: true })
  try {
    const devFallback = renderToStaticMarkup(
      React.createElement(envDev.toolView, { block: { id: 'blk-2', args: { program: '   ' } }, phase: 'result' }),
    )
    assert.ok(devFallback.includes('data-openui-fallback="true"'))
    assert.ok(devFallback.includes(DICTS.en['card.error.title']))
  } finally {
    envDev.restore()
  }
})

test('P0-3: HtmlView enforces hardened CSP, sanitized --iui-* tokens, frozen user-activation bridge, and CopyToClipboard ActionPlan routing', async () => {
  const { HTML_VIEW_CSP, sanitizeCssTokenValue, buildHtmlViewDocument } = htmlViewMod
  const htmlViewSrc = read('src/vendor/openui/components/html-view.tsx')

  // 1. Strict CSP verification
  assert.ok(HTML_VIEW_CSP.includes("default-src 'none'"))
  assert.ok(HTML_VIEW_CSP.includes('img-src data: blob:;'), 'img-src must allow only data: and blob:')
  assert.equal(HTML_VIEW_CSP.includes('img-src data: blob: https:'), false, 'external https: img-src removed')
  assert.ok(HTML_VIEW_CSP.includes("connect-src 'none'"), 'connect-src must be none')
  assert.ok(HTML_VIEW_CSP.includes("frame-src 'none'"))
  assert.ok(HTML_VIEW_CSP.includes("form-action 'none'"))
  assert.ok(HTML_VIEW_CSP.includes("base-uri 'none'"))
  assert.ok(HTML_VIEW_CSP.includes('font-src https://fonts.gstatic.com data:'))
  assert.ok(HTML_VIEW_CSP.includes('media-src data: blob:'))

  // 2. CSS token sanitization
  assert.equal(sanitizeCssTokenValue('#171717'), '#171717')
  assert.equal(sanitizeCssTokenValue('rgb(0 0 0 / 60%)'), 'rgb(0 0 0 / 60%)')
  assert.equal(sanitizeCssTokenValue('var(--iui-ink)'), 'var(--iui-ink)')
  assert.equal(sanitizeCssTokenValue('color-mix(in srgb, var(--iui-ink) 6%, transparent)'), 'color-mix(in srgb, var(--iui-ink) 6%, transparent)')
  for (const evil of [
    'url(https://evil.invalid/x.png)',
    'red; } body { background: url(https://evil.invalid) }',
    '</style><script>alert(1)</script>',
    'expression(alert(1))',
    'image-set(url(a.png) 1x)',
    'javascript:alert(1)',
    '@import "evil.css"',
    'var(--dsw-secret-token)',
    '\\75rl(evil)',
    'a'.repeat(201),
    '   ',
  ]) {
    assert.equal(sanitizeCssTokenValue(evil), null, `must reject unsafe CSS token: ${evil}`)
  }

  // 3. srcDoc theme token injection & malicious fallback
  const docDark = buildHtmlViewDocument('<p>Demo</p>', 'dark', {
    '--iui-canvas': '#101012',
    '--iui-ink': 'red; } </style><script>evil()</script>',
  })
  assert.ok(docDark.includes('--iui-canvas:#101012'))
  assert.ok(docDark.includes('--iui-ink:#f5f5f5'), 'malicious token falls back to safe dark default')
  assert.equal(docDark.includes('evil()'), false)
  assert.ok(docDark.includes('body{background:var(--iui-canvas);color:var(--iui-ink);font-family:var(--iui-font)'))

  // 4. Execute the embedded iframe REPORTER script in an isolated VM sandbox
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(docDark)
  assert.ok(scriptMatch, 'srcDoc contains inline reporter/bridge script')
  const posted = []
  const sandbox = {
    window: {},
    navigator: { userActivation: { isActive: false } },
    document: { documentElement: { getBoundingClientRect: () => ({ height: 220 }) } },
    parent: { postMessage: (msg, target) => posted.push({ msg, target }) },
    addEventListener: () => {},
    ResizeObserver: class { observe() {} },
  }
  sandbox.window = sandbox
  vm.runInNewContext(scriptMatch[1], sandbox)

  assert.equal(Object.isFrozen(sandbox.window.daybreak), true, 'window.daybreak must be frozen')
  assert.equal(typeof sandbox.window.daybreak.sendMessage, 'function')
  assert.equal(typeof sandbox.window.daybreak.copy, 'function')

  // User-activation gate blocks programmatic calls when isActive === false
  posted.length = 0
  assert.equal(sandbox.window.daybreak.sendMessage('auto spam'), false)
  assert.equal(sandbox.window.daybreak.copy('auto copy'), false)
  assert.equal(posted.length, 0, 'must not post without user activation')

  // Active user gesture allows sendMessage / copy, caps at 2000 chars, ignores blank strings
  sandbox.navigator.userActivation.isActive = true
  assert.equal(sandbox.window.daybreak.sendMessage('   '), false)
  assert.equal(sandbox.window.daybreak.sendMessage('A'.repeat(2500)), true)
  assert.equal(sandbox.window.daybreak.copy('copied payload'), true)
  assert.equal(posted.length, 2)
  assert.deepEqual({ ...posted[0].msg }, { type: 'iui-html-view-action', action: 'send', text: 'A'.repeat(2000) })
  assert.deepEqual({ ...posted[1].msg }, { type: 'iui-html-view-action', action: 'copy', text: 'copied payload' })

  // 5. Parent message listener guards in html-view.tsx
  assert.ok(htmlViewSrc.includes('const ACTION_MOUNT_GUARD_MS = 400'))
  assert.ok(htmlViewSrc.includes('const ACTION_COOLDOWN_MS = 800'))
  assert.ok(htmlViewSrc.includes('const ACTION_MAX_TEXT_CHARS = 2000'))
  assert.ok(htmlViewSrc.includes('if (!win || event.source !== win) return'))
  assert.ok(htmlViewSrc.includes('if (!fixed && typeof data.height === "number"'))
  assert.ok(htmlViewSrc.includes('steps: [{ type: "custom_action", name: "CopyToClipboard", params: { text } }]'))

  // 6. Real @openuidev/react-lang@1.2.0 action routing check:
  //    Verify that ActionPlan custom_action routes CopyToClipboard to onAction (unlike shorthand { type: "CopyToClipboard" }).
  let capturedTrigger = null
  const Probe = defineComponent({
    name: 'Probe',
    props: z.object({}),
    description: 'test probe',
    component: () => {
      capturedTrigger = useTriggerAction()
      return React.createElement('span', null, 'probe')
    },
  })
  const probeLib = createLibrary({
    root: 'Probe',
    components: [Probe],
    actions: actionsMod.actions,
  })
  const receivedActions = []
  renderToStaticMarkup(
    React.createElement(Renderer, {
      library: probeLib,
      response: 'root = Probe()',
      onAction: (ev) => receivedActions.push(ev),
    }),
  )
  assert.equal(typeof capturedTrigger, 'function')
  // Shorthand CopyToClipboard is dropped by @openuidev/react-lang@1.2.0
  await capturedTrigger('Copy', undefined, { type: 'CopyToClipboard', params: { text: 'dropped' } })
  assert.equal(receivedActions.length, 0)
  // ActionPlan custom_action reaches onAction cleanly with exact CopyToClipboard payload
  await capturedTrigger('Copy', undefined, {
    steps: [{ type: 'custom_action', name: 'CopyToClipboard', params: { text: 'hello clipboard' } }],
  })
  await capturedTrigger('Send this', undefined, { type: 'continue_conversation' })
  assert.equal(receivedActions.length, 2)
  assert.equal(receivedActions[0].type, 'CopyToClipboard')
  assert.deepEqual(receivedActions[0].params, { text: 'hello clipboard' })
  assert.equal(receivedActions[1].type, 'continue_conversation')
  assert.equal(receivedActions[1].humanFriendlyMessage, 'Send this')
})

test('P0-4: KaTeX enforces trust: false, strict: "ignore", maxExpand: 500 across both markdown.tsx and extra.tsx', () => {
  assert.deepEqual(markdownMod.KATEX_OPTIONS, {
    throwOnError: false,
    trust: false,
    strict: 'ignore',
    maxExpand: 500,
    output: 'htmlAndMathml',
  })
  const extraSrc = read('src/vendor/openui/components/extra.tsx')
  assert.ok(extraSrc.includes('KATEX_OPTIONS') && extraSrc.includes('...KATEX_OPTIONS'))

  const started = Date.now()
  const html = renderToStaticMarkup(
    React.createElement(Renderer, {
      library: libraryMod.library,
      response: [
        'root = Col([mGood, mBomb, mHref, tInline, tBomb, tHref])',
        'mGood = Math("I_x = \\\\frac{bh^3}{12}")',
        'mBomb = Math("\\\\def\\\\a{\\\\a}\\\\a")',
        'mHref = Math("\\\\href{javascript:alert(1)}{click}")',
        'tInline = Text("Inline formula $E = mc^2$ ok")',
        'tBomb = Text("Inline bomb $\\\\def\\\\b{\\\\b}\\\\b$ ok")',
        'tHref = Text("Inline link $\\\\href{javascript:alert(1)}{click}$ ok")',
      ].join('\n'),
    }),
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1000, `KaTeX maxExpand must bound macro bombs promptly (took ${elapsed}ms)`)
  assert.ok(html.includes('class="katex"'), 'valid math renders KaTeX HTML')
  assert.equal(html.includes('<a '), false, 'trust: false must never render \\href anchor elements')
  assert.equal(html.includes('href='), false, 'trust: false must never emit href attributes')
})

test('P1-1: state-store memory cache avoids JSON parse thrash, survives quota errors, and OpenUIChatNode/OpenUIView memoize initialState & onStateUpdate', async () => {
  const { loadState, saveState } = stateStoreMod
  const prevStorage = globalThis.localStorage
  let getCalls = 0
  let setCalls = 0
  let throwOnSet = false
  const backing = new Map()

  try {
    globalThis.localStorage = {
      getItem: (k) => {
        getCalls += 1
        return backing.has(k) ? backing.get(k) : null
      },
      setItem: (k, v) => {
        setCalls += 1
        if (throwOnSet) throw new Error('QuotaExceededError')
        backing.set(k, String(v))
      },
      removeItem: (k) => {
        backing.delete(k)
      },
    }

    const sid = 'sess-cache-' + Date.now()
    const cid = 'call-1'
    const draft = { $count: 3, $tab: 'a' }
    saveState(sid, cid, draft)
    draft.$count = 999 // mutating caller object must not mutate cache

    getCalls = 0
    const first = loadState(sid, cid)
    const second = loadState(sid, cid)
    assert.deepEqual(first, { $count: 3, $tab: 'a' })
    assert.equal(first, second, 'memory cache returns stable cached object')
    assert.equal(getCalls, 0, 'cached loadState must not hit localStorage.getItem')
    assert.equal(setCalls, 1)

    // Quota error still preserves active session state in memory
    throwOnSet = true
    saveState(sid, 'call-quota', { $step: 2 })
    assert.deepEqual(loadState(sid, 'call-quota'), { $step: 2 })
    throwOnSet = false

    // Empty state clears both cache and localStorage
    saveState(sid, cid, {})
    assert.equal(loadState(sid, cid), undefined)
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  }

  // Both OpenUIChatNode and OpenUIView memoize hostBridge, initialState & onStateUpdate and pass them to <Renderer>
  const tailSrc = read('src/openui-tail.tsx')
  const entrySrc = read('src/client-entry.tsx')
  assert.ok(tailSrc.includes('useMemo(() => createDshDesktopBridge(ctx, sessionId), [ctx, sessionId])'))
  assert.ok(tailSrc.includes('useMemo(() => hostBridge.loadState(callId), [hostBridge, callId])'))
  assert.ok(tailSrc.includes('hostBridge.saveState(callId, state)'))
  assert.ok(tailSrc.includes('initialState={initialState}') && tailSrc.includes('onStateUpdate={handleStateUpdate}'))
  assert.ok(entrySrc.includes('useMemo(() => createDshDesktopBridge(ctx, sessionId), [ctx, sessionId])'))
  assert.ok(entrySrc.includes('useMemo(() => hostBridge.loadState(callId), [hostBridge, callId])'))
  assert.ok(entrySrc.includes('hostBridge.saveState(callId, state)'))
  assert.ok(entrySrc.includes('initialState={initialState}') && entrySrc.includes('onStateUpdate={onStateUpdate}'))
  assert.ok(entrySrc.includes("const callId = String(props.block?.id ?? 'view')"))

  // client-settings cache, live CustomEvent updates, override, and reset isolation
  const { getCachedClientSettings, resetClientSettingsCache, subscribeClientSettings } = clientSettingsMod
  const prevWindow = globalThis.window
  const prevDiag = globalThis.__DAYBREAK_DEV_DIAGNOSTICS__
  const listeners = new Map()
  try {
    delete globalThis.__DAYBREAK_DEV_DIAGNOSTICS__
    globalThis.window = {
      addEventListener: (type, fn) => listeners.set(type, fn),
      removeEventListener: (type) => listeners.delete(type),
    }
    resetClientSettingsCache()
    assert.deepEqual(getCachedClientSettings(), { uiDensity: 'balanced', devDiagnostics: false })

    const seen = []
    const unsub = subscribeClientSettings((s) => seen.push(s))
    const handler = listeners.get('daybreak:settings-changed')
    assert.equal(typeof handler, 'function')
    handler({ detail: { uiDensity: 'minimal', devDiagnostics: true } })
    assert.deepEqual(getCachedClientSettings(), { uiDensity: 'minimal', devDiagnostics: true })
    assert.deepEqual(seen[seen.length - 1], { uiDensity: 'minimal', devDiagnostics: true })

    globalThis.__DAYBREAK_DEV_DIAGNOSTICS__ = false
    assert.equal(getCachedClientSettings().devDiagnostics, false)
    delete globalThis.__DAYBREAK_DEV_DIAGNOSTICS__
    assert.equal(getCachedClientSettings().devDiagnostics, true)

    unsub()
    resetClientSettingsCache()
    assert.deepEqual(getCachedClientSettings(), { uiDensity: 'balanced', devDiagnostics: false })
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevDiag === undefined) delete globalThis.__DAYBREAK_DEV_DIAGNOSTICS__
    else globalThis.__DAYBREAK_DEV_DIAGNOSTICS__ = prevDiag
  }
})

test('P1-2: controls.tsx keeps local actions and Timer interactive mid-stream while disabling submit actions', () => {
  const { isSubmitAction } = controlsMod

  // Pure helper checks
  assert.equal(isSubmitAction({ steps: [{ type: 'set', target: '$x' }] }), false)
  assert.equal(isSubmitAction({ steps: [{ type: 'reset', targets: ['$x'] }] }), false)
  assert.equal(isSubmitAction({ steps: [{ type: 'open_url', url: 'https://example.com' }] }), false)
  assert.equal(isSubmitAction({ steps: [{ type: 'custom_action', name: 'CopyToClipboard', params: { text: 'a' } }] }), false)
  assert.equal(isSubmitAction({ steps: [{ type: 'run', refType: 'query', statementId: 'q1' }] }), false)
  assert.equal(
    isSubmitAction({ steps: [{ type: 'set', target: '$x' }, { type: 'custom_action', name: 'CopyToClipboard' }] }),
    false,
  )

  assert.equal(isSubmitAction(undefined, true), true)
  assert.equal(isSubmitAction(undefined, false), false)
  assert.equal(isSubmitAction({ type: 'continue_conversation' }), true)
  assert.equal(isSubmitAction({ steps: [{ type: 'continue_conversation', message: 'go' }] }), true)
  assert.equal(isSubmitAction({ steps: [{ type: 'run', refType: 'mutation', statementId: 'm1' }] }), true)
  assert.equal(
    isSubmitAction({ steps: [{ type: 'set', target: '$x' }, { type: 'continue_conversation', message: 'go' }] }),
    true,
  )
  assert.equal(isSubmitAction({ steps: [{ type: 'custom_action', name: 'UnknownServerAction' }] }), true)

  // Real <Renderer isStreaming={true}> check
  const html = renderToStaticMarkup(
    React.createElement(Renderer, {
      library: libraryMod.library,
      isStreaming: true,
      response: [
        'root = Col([bSet, bReset, bCopy, bOpen, bSend, bPlain, bMix, icLocal, icSend, prLocal, prSend, tm])',
        '$n = 1',
        'bSet = Button("Inc", @Set($n, $n + 1))',
        'bReset = Button("Reset", @Reset($n))',
        'bCopy = Button("Copy", @CopyToClipboard("hi"))',
        'bOpen = Button("Link", @OpenUrl("https://example.com"))',
        'bSend = Button("Send", @ToAssistant("go"))',
        'bPlain = Button("Plain")',
        'bMix = Button("Mix", Action([@Set($n, 2), @ToAssistant("go")]))',
        'icLocal = IconButton("copy", @CopyToClipboard("x"), "CopyIcon")',
        'icSend = IconButton("send", @ToAssistant("go"), "SendIcon")',
        'prLocal = Pressable([Text("LocalTile")], @Set($n, 3))',
        'prSend = Pressable([Text("SendTile")], @ToAssistant("go"))',
        'tm = Timer(60, "Focus")',
      ].join('\n'),
    }),
  )

  const buttonTag = (label) => {
    const m = new RegExp(`<button[^>]*>${label}</button>`).exec(html)
    assert.ok(m, `button ${label} rendered`)
    return m[0]
  }
  assert.equal(buttonTag('Inc').includes('disabled'), false, '@Set stays enabled while streaming')
  assert.equal(buttonTag('Reset').includes('disabled'), false, '@Reset stays enabled while streaming')
  assert.equal(buttonTag('Copy').includes('disabled'), false, '@CopyToClipboard stays enabled while streaming')
  assert.equal(buttonTag('Link').includes('disabled'), false, '@OpenUrl stays enabled while streaming')
  assert.equal(buttonTag('Send').includes('disabled'), true, '@ToAssistant is disabled while streaming')
  assert.equal(buttonTag('Plain').includes('disabled'), true, 'actionless Button is disabled while streaming')
  assert.equal(buttonTag('Mix').includes('disabled'), true, 'mixed local+submit Action is disabled while streaming')

  assert.equal(/<button[^>]*aria-label="CopyIcon"[^>]*>/.exec(html)[0].includes('disabled'), false)
  assert.equal(/<button[^>]*aria-label="SendIcon"[^>]*>/.exec(html)[0].includes('disabled'), true)
  assert.equal(/<div[^>]*class="iui-pressable"[^>]*>[^]*?LocalTile/.exec(html)[0].includes('aria-disabled'), false)
  assert.equal(/<div[^>]*aria-disabled="true"[^>]*class="iui-pressable"[^>]*>[^]*?SendTile/.exec(html) !== null, true)
  const timerActionsMatch = /<div class="iui-timer-actions"><button([^>]*)>/.exec(html)
  assert.ok(timerActionsMatch, 'Timer Start button rendered')
  assert.equal(timerActionsMatch[1].includes('disabled'), false, 'Timer Start stays enabled while streaming')
})

test('P1-3: incremental streaming scanner avoids JSON.parse & O(N^2) rescan, handles split escapes/decoys, and MotionGrow removes forced reflow', () => {
  const { createStreamingProgramExtractor, advanceStreamingProgramExtractor, extractStreamingProgram } = motionMod
  const motionSrc = read('src/motion.tsx')

  assert.equal(motionSrc.includes('JSON.parse'), false, 'motion.tsx must never call throwing JSON.parse per delta')
  assert.equal(motionSrc.includes('getBoundingClientRect'), false, 'MotionGrow must not force synchronous layout reflow')
  assert.ok(motionSrc.includes('requestAnimationFrame') && motionSrc.includes('borderBoxSize'))

  // Char-by-char streaming across decoys, escapes, unicode, and trailing escaped backslash
  const expectedProgram = 'root = Col([Text("你好\\n世界 \\"quoted\\" \\\\")])'
  const payload = JSON.stringify({
    meta: { program: 'DECOY_NESTED' },
    arr: [{ program: 'DECOY_IN_ARRAY' }],
    decoyText: '"program":"DECOY_IN_STRING"',
    program: expectedProgram,
    trailing: 'ignored',
  })

  let cursor = createStreamingProgramExtractor()
  const initialRef = cursor
  for (let i = 0; i < payload.length; i += 1) {
    cursor = advanceStreamingProgramExtractor(cursor, payload[i])
  }
  assert.equal(initialRef.program, '', 'cursor updates must be immutable')
  assert.equal(cursor.done, true)
  assert.equal(cursor.program, expectedProgram)
  assert.equal(extractStreamingProgram(payload), expectedProgram)

  // Unicode \uXXXX split across chunk boundaries
  let uCursor = createStreamingProgramExtractor()
  for (const part of ['{"pro', 'gram":"\\u4f', '60\\u597', 'd\\nOK"}']) {
    uCursor = advanceStreamingProgramExtractor(uCursor, part)
  }
  assert.equal(uCursor.program, '你好\nOK')

  // Linear O(N) performance on 60KB payload across 600 chunks
  const largeProgram = 'root = Col([Text("' + 'x'.repeat(60_000) + '")])'
  const largePayload = JSON.stringify({ program: largeProgram })
  const t0 = Date.now()
  let perfCursor = createStreamingProgramExtractor()
  const step = Math.ceil(largePayload.length / 600)
  for (let i = 0; i < largePayload.length; i += step) {
    perfCursor = advanceStreamingProgramExtractor(perfCursor, largePayload.slice(i, i + step))
  }
  const dt = Date.now() - t0
  assert.equal(perfCursor.program, largeProgram)
  assert.ok(dt < 250, `60KB incremental scan across 600 chunks must stay linear (took ${dt}ms)`)

  // Built openuiDefinition streams incrementally across tool-call-delta (even when name arrives on chunk 2)
  const env = loadClientBundle()
  try {
    let st = env.eventDef.start(
      {},
      { event: { type: 'assistant/live-chunk', seq: 1, data: { chunk: { type: 'tool-call-delta', id: 'c-inc', argumentsDelta: '{"pro' } } } },
    )
    st = env.eventDef.update(
      { state: st },
      { event: { type: 'assistant/live-chunk', seq: 2, data: { chunk: { type: 'tool-call-delta', id: 'c-inc', name: 'render_ui', argumentsDelta: 'gram":"root = Col([Text(\\"Hi\\")])"}' } } } },
    )
    assert.equal(st.streaming, true)
    assert.equal(st.program, 'root = Col([Text("Hi")])')

    // block-end without repeated arguments preserves streamed program cleanly
    st = env.eventDef.update(
      { state: st },
      { event: { type: 'assistant/live-chunk', seq: 3, data: { chunk: { type: 'block-end', block: { type: 'tool-call', id: 'c-inc', name: 'render_ui', arguments: '' } } } } },
    )
    assert.equal(st.streaming, false)
    assert.equal(st.program, 'root = Col([Text("Hi")])')
  } finally {
    env.restore()
  }
})

test('P1-4: autoFixProgram repairs flex % width, non-ASCII keys, and computed $var = @Call idempotently without false positives, and LintNotice is gated by devDiagnostics', () => {
  // 1. Row direct child width: "NN%" -> flex: NN (only when flex: absent)
  const rowIn = 'root = Row([Box([Text("A")], { width: "40%" }), Box([Text("B")], { width: "60%" }), Box([Text("C")], { width: "20%", flex: 1 })])'
  const rowFixed = autoFixProgram(rowIn)
  assert.equal(autoFixProgram(rowFixed), rowFixed, 'row width fix is idempotent')
  assert.ok(rowFixed.includes('{ flex: 40 }') && rowFixed.includes('{ flex: 60 }'))
  assert.ok(rowFixed.includes('{ width: "20%", flex: 1 }'), 'keeps existing flex untouched')

  const rowCleanOnly = 'root = Row([Box([Text("A")], { width: "40%" }), Box([Text("B")], { width: "60%" })])'
  assert.equal(lintProgram(autoFixProgram(rowCleanOnly)).length, 0)

  // 2. Non-ASCII object keys -> deterministic f1/f2 (skipping pre-existing f1), rewriting Chart/Table/dot refs,
  //    preserving visible labels & prose/HtmlView/unrelated objects under root = Col([...])
  const chartIn = [
    'root = Col([c, note, html, other])',
    'rows = [{f1: 0, 名称: "一月", "数值": 10}, {f1: 1, 名称: "二月", "数值": 25}]',
    'c = Chart("bar", rows, "名称", ["数值"])',
    'note = Text("名称 数值 保持原样")',
    'html = HtmlView("<div>名称 数值</div>")',
    'other = Card([Text("keep")], { key: "名称" })',
  ].join('\n')
  const chartFixed = autoFixProgram(chartIn)
  assert.equal(autoFixProgram(chartFixed), chartFixed, 'non-ASCII key fix is idempotent')
  assert.ok(chartFixed.includes('{f1: 0, f2: "一月", f3: 10}'), 'skips pre-existing f1 -> assigns f2, f3')
  assert.ok(chartFixed.includes('Chart("bar", rows, "f2", ["f3"])'))
  assert.ok(chartFixed.includes('note = Text("名称 数值 保持原样")'), 'prose untouched')
  assert.ok(chartFixed.includes('html = HtmlView("<div>名称 数值</div>")'), 'HtmlView untouched')
  assert.ok(chartFixed.includes('{ key: "名称" }'), 'unrelated object under layout Col([...]) must not be corrupted')

  // Table with @Each dot access validates cleanly with real OpenUI parser after autoFix
  const tableDotIn = [
    'root = Col([t])',
    'rows = [{名称: "A", 数值: 10}]',
    't = Table(["名称", "数值"], @Each(rows, "r", [r.名称, r.数值]))',
  ].join('\n')
  const tableDotFixed = autoFixProgram(tableDotIn)
  assert.equal(autoFixProgram(tableDotFixed), tableDotFixed)
  assert.ok(tableDotFixed.includes('Table(["名称", "数值"], @Each(rows, "r", [r.f1, r.f2]))'))
  assert.equal(lintProgram(tableDotFixed).length, 0)
  const parsedTable = openuiParser.parse(tableDotFixed)
  assert.equal((parsedTable.meta?.errors ?? []).length, 0)

  // Table Col("名称") & { key: "数值" } preserve original non-ASCII string as visible label when none exists
  const tableColIn = [
    'root = Col([t])',
    'rows = [{"名称": "A", "数值": 10}]',
    'cols = [Col("名称"), { key: "数值" }, { key: "名称", label: "自定义" }]',
    't = Table(rows, cols)',
  ].join('\n')
  const tableColFixed = autoFixProgram(tableColIn)
  assert.equal(autoFixProgram(tableColFixed), tableColFixed)
  assert.ok(tableColFixed.includes('Col("f1", "名称")'))
  assert.ok(tableColFixed.includes('{ key: "f2", label: "数值" }'))
  assert.ok(tableColFixed.includes('{ key: "f1", label: "自定义" }'))

  // 3. Computed $var = @Call(...) hoisting (collision-free; respects @Set, multi-arg @Reset, and two-way inputs)
  const compIn = [
    'root = Col([title, Text($total), Text("literal $total"), btnReset, inp])',
    'title = Title("Summary", "md")',
    'total = 99',
    '$total = @Sum([1, 2, 3])',
    '$a = 0',
    '$mutReset = @Sum([4, 5])',
    '$mutInput = @Sum([6, 7])',
    'btnReset = Button("Reset", @Reset($a, $mutReset))',
    'inp = Input($mutInput, "Value")',
  ].join('\n')
  const compFixed = autoFixProgram(compIn)
  assert.equal(autoFixProgram(compFixed), compFixed, 'computed $var fix is idempotent')
  assert.ok(compFixed.includes('total_derived = @Sum([1, 2, 3])'), 'avoids collision with existing `total`')
  assert.ok(compFixed.includes('Text(total_derived)'))
  assert.ok(compFixed.includes('Text("literal $total")'), 'never rewrites $var inside quoted string')
  assert.ok(compFixed.includes('$mutReset = @Sum([4, 5])') && compFixed.includes('@Reset($a, $mutReset)'), '2nd arg of @Reset stays unhoisted')
  assert.ok(compFixed.includes('$mutInput = @Sum([6, 7])') && compFixed.includes('Input($mutInput, "Value")'), 'two-way bound $var stays unhoisted')

  // Valid standalone computed $var passes real OpenUI parser cleanly after autoFix
  const simpleComp = 'root = Col([Text($sum)])\n$sum = @Sum([10, 20, 30])'
  const simpleCompFixed = autoFixProgram(simpleComp)
  assert.equal(lintProgram(simpleCompFixed).length, 0)
  assert.equal((openuiParser.parse(simpleCompFixed).meta?.errors ?? []).length, 0)

  // Oversized guard
  const over = 'root = Col([Text("' + 'z'.repeat(MAX_PROGRAM_CHARS) + '")])'
  assert.equal(autoFixProgram(over), over)
  assert.equal(normalizeOpenuiProgram(over), over)

  // LintNotice hidden prop & OpenUIChatNode devDiagnostics gating
  const { LintNotice } = lintNoticeMod
  const findings = [{ rule: 'plain-formula', hint: 'bare formula' }]
  assert.equal(renderToStaticMarkup(React.createElement(LintNotice, { findings, onFix: () => {}, hidden: true })), '')
  assert.ok(renderToStaticMarkup(React.createElement(LintNotice, { findings, onFix: () => {}, hidden: false })).includes('data-openui-lint'))
  const tailSrc = read('src/openui-tail.tsx')
  assert.ok(tailSrc.includes('!streaming && devDiagnostics && findings.length > 0'))
})

test('P2-1: Table client-side sorting handles numeric/currency/percent/string/empty-last without mutating rows, and Chart legend toggles series with all-off safeguard', () => {
  const { parseSortableNumber, sortTableRows } = tableMod

  assert.equal(parseSortableNumber(42), 42)
  assert.equal(parseSortableNumber('$1,250.50'), 1250.5)
  assert.equal(parseSortableNumber('¥2.5k'), 2500)
  assert.equal(parseSortableNumber('45%'), 45)
  assert.equal(parseSortableNumber('−12.5'), -12.5)
  assert.equal(parseSortableNumber('-$50'), -50)
  assert.equal(parseSortableNumber('$-50'), -50)
  assert.equal(parseSortableNumber('--50'), null)
  assert.equal(parseSortableNumber('Alpha'), null)

  // Numeric currency/suffix sorting + empty-last in BOTH asc and desc + non-mutating
  const rows = [
    ['Beta', '$1.2k'],
    ['Empty1', '—'],
    ['Alpha', '$90'],
    ['Gamma', '$350'],
    ['Empty2', null],
  ]
  const snapshot = rows.map((r) => [...r])
  const asc = sortTableRows(rows, 1, 'asc')
  const desc = sortTableRows(rows, 1, 'desc')
  assert.deepEqual(rows, snapshot, 'sortTableRows must never mutate input rows')
  assert.deepEqual(asc.map((r) => r[0]), ['Alpha', 'Gamma', 'Beta', 'Empty1', 'Empty2'])
  assert.deepEqual(desc.map((r) => r[0]), ['Beta', 'Gamma', 'Alpha', 'Empty1', 'Empty2'])

  // Smart string sorting (numeric-aware localeCompare, case-insensitive)
  const strRows = [['item10'], ['item2'], ['Item1'], ['']]
  assert.deepEqual(sortTableRows(strRows, 0, 'asc').map((r) => r[0]), ['Item1', 'item2', 'item10', ''])
  assert.deepEqual(sortTableRows(strRows, 0, 'desc').map((r) => r[0]), ['item10', 'item2', 'Item1', ''])

  // Table SSR renders interactive header buttons with aria-sort
  const tableHtml = renderToStaticMarkup(
    React.createElement(Renderer, {
      library: libraryMod.library,
      response: 'root = Col([Table(["Plan", "Price"], [["Starter", "$9"], ["Pro", "$29"]])])',
    }),
  )
  assert.ok(tableHtml.includes('aria-sort="none"'))
  assert.ok(tableHtml.includes('class="iui-table-sort"'))
  assert.ok(tableHtml.includes('<button type="button" class="iui-table-sort">'))

  // Chart SSR renders interactive aria-pressed legend toggles for multi-series charts
  const chartHtml = renderToStaticMarkup(
    React.createElement(Renderer, {
      library: libraryMod.library,
      response: 'root = Col([Chart("bar", [{m: "Q1", rev: 100, cost: 60}, {m: "Q2", rev: 140, cost: 70}], "m", ["rev", "cost"])])',
    }),
  )
  assert.ok(chartHtml.includes('class="iui-chart-legend"'))
  assert.ok(chartHtml.includes('class="iui-chart-legend-item"'))
  assert.ok(chartHtml.includes('aria-pressed="true"'))

  // Verify Chart all-off auto-restore, locked colorIndices, and visible-only axis rescaling
  const chartSrc = read('src/vendor/openui/components/chart.tsx')
  assert.ok(chartSrc.includes('if (next.size >= allSeries.length) return []'), 'auto-restores when all series toggled off')
  assert.ok(chartSrc.includes('colorIndices: effectiveEntries.map((e) => e.index)'), 'locks series colors across toggles')
  assert.ok(chartSrc.includes('<Cartesian spec={activeSpec}') && chartSrc.includes('<Scatter spec={activeSpec}'), 'passes filtered visible spec so axis rescales')
})

test('P2-2: uiDensity & devDiagnostics work end-to-end across settings.js, ledger.js, openui.js, prompt, SettingsPage, UX copy, and v0.1.0 anti-regression', async () => {
  // 1. settings.js schema & normalization
  assert.deepEqual(ALLOWED_UI_DENSITIES, ['rich', 'balanced', 'minimal'])
  assert.equal(DEFAULT_SETTINGS.uiDensity, 'balanced')
  assert.equal(DEFAULT_SETTINGS.devDiagnostics, false)
  assert.equal(normalizeSettings({ uiDensity: 'rich', devDiagnostics: true }).uiDensity, 'rich')
  assert.equal(normalizeSettings({ uiDensity: 'minimal', devDiagnostics: 1 }).devDiagnostics, true)
  assert.equal(normalizeSettings({ uiDensity: 'bogus', devDiagnostics: 0 }).uiDensity, 'balanced')
  assert.equal(normalizeSettings({ uiDensity: 'bogus', devDiagnostics: 0 }).devDiagnostics, false)

  // 2. End-to-end server plugin boot in isolated DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'ic-v02-'))
  tempDirs.push(tempHome)
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = tempHome
  const plugin = await import(`../lib/index.js?v02=${Date.now()}`)

  const tools = {}
  const routes = {}
  let panelSection = null
  let liveContext = null
  plugin.apply({
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') serverCleanups.push(d)
    },
    inject: (deps, cb) => {
      const name = deps[0]
      if (name === 'tools') {
        cb({
          effect: (fn) => void fn(),
          tools: { register: (def) => { tools[def.name] = def; return () => {} } },
        })
      }
      if (name === 'webServer') {
        cb({
          effect: (fn) => void fn(),
          webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } },
        })
      }
      if (name === 'systemPrompt') {
        cb({
          effect: (fn) => void fn(),
          systemPrompt: {
            section: (s) => { if (s.name === 'immersive-companion.panel') panelSection = s; return () => {} },
            context: (c) => { liveContext = c; return () => {} },
          },
        })
      }
    },
  })

  try {
    const settingsRoute = routes['/plugins/immersive-companion/settings']
    const get0 = await callRoute(settingsRoute, 'GET')
    assert.equal(get0.status, 200)
    assert.equal(get0.json.settings.uiDensity, 'balanced')
    assert.equal(get0.json.settings.devDiagnostics, false)

    const scopeArg = { scope: { id: 'sess-density' }, agent: { id: 'sess-density' } }
    const balancedPrompt = panelSection.text(scopeArg)
    const balancedCtx = liveContext.text(scopeArg)
    assert.ok(balancedPrompt.includes('Proactive UI rule:') && balancedPrompt.includes('均衡'))
    assert.ok(balancedCtx.includes('默认 UI 优先') && balancedCtx.includes('均衡'))

    // Switch to rich
    const putRich = await callRoute(settingsRoute, 'PUT', { uiDensity: 'rich', devDiagnostics: true })
    assert.equal(putRich.status, 200)
    assert.equal(putRich.json.settings.uiDensity, 'rich')
    assert.equal(putRich.json.settings.devDiagnostics, true)
    assert.ok(panelSection.text(scopeArg).includes('Proactive UI rule:') && panelSection.text(scopeArg).includes('丰富'))
    assert.ok(liveContext.text(scopeArg).includes('默认 UI 优先') && liveContext.text(scopeArg).includes('丰富'))

    // Switch to minimal
    const putMin = await callRoute(settingsRoute, 'PUT', { uiDensity: 'minimal', devDiagnostics: false })
    assert.equal(putMin.status, 200)
    assert.equal(putMin.json.settings.uiDensity, 'minimal')
    assert.equal(putMin.json.settings.devDiagnostics, false)
    assert.ok(panelSection.text(scopeArg).includes('Proactive UI rule:') && panelSection.text(scopeArg).includes('精简'))
    assert.ok(liveContext.text(scopeArg).includes('默认 UI 优先') && liveContext.text(scopeArg).includes('精简'))

    // proactiveAssist: false suppresses both
    await callRoute(settingsRoute, 'PUT', { proactiveAssist: false })
    assert.equal(panelSection.text(scopeArg).includes('Proactive UI rule:'), false)
    assert.equal(liveContext.text(scopeArg).includes('默认 UI 优先'), false)

    // 3. Balanced TOOL_DESCRIPTION & prompt hygiene
    const desc = tools.render_ui.description
    assert.ok(desc.includes('Proactively render') && desc.includes('@ToAssistant'))
    assert.equal(/3\+\s*bullet/i.test(desc), false, 'removed over-aggressive 3+ bullet rule')
    assert.ok(desc.includes('plain Markdown'))

    const promptTxt = read('src/server/prompt.txt')
    const promptOpts = read('src/vendor/openui/prompt-options.ts')
    assert.equal(promptTxt.includes('a photo is found for alt'), false, 'stale Image auto-search claim removed')
    assert.equal(promptOpts.includes('a photo is found for alt'), false)
    assert.ok(promptTxt.includes('When to stay in plain Markdown'))
    assert.ok(promptOpts.includes('When to stay in plain Markdown'))
    assert.ok(promptTxt.includes('window.daybreak.sendMessage') && promptTxt.includes('window.daybreak.copy'))
    assert.ok(promptOpts.includes('window.daybreak.sendMessage') && promptOpts.includes('window.daybreak.copy'))
    assert.ok(promptTxt.includes('column sorting') && promptTxt.includes('Legend items toggle series'))
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }

  // 4. SettingsPage renders uiDensity radiogroup and devDiagnostics toggle in both zh & en
  const env = loadClientBundle({ lang: 'zh-CN' })
  try {
    const zhHtml = renderToStaticMarkup(React.createElement(env.settingsComp, {}))
    assert.ok(zhHtml.includes('role="radiogroup"'))
    assert.ok(zhHtml.includes(DICTS.zh['settings.density.title']))
    assert.ok(zhHtml.includes(DICTS.zh['settings.density.richTitle']))
    assert.ok(zhHtml.includes(DICTS.zh['settings.density.balancedTitle']))
    assert.ok(zhHtml.includes(DICTS.zh['settings.density.minimalTitle']))
    assert.ok(zhHtml.includes(DICTS.zh['settings.diagnostics.title']))

    env.setLang('en-US')
    const enHtml = renderToStaticMarkup(React.createElement(env.settingsComp, {}))
    const enText = enHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    assert.ok(enText.includes(DICTS.en['settings.density.title']))
    assert.ok(enText.includes(DICTS.en['settings.diagnostics.title']))
    assert.equal(/[\u4e00-\u9fff]/.test(enText), false, 'SettingsPage English mode must contain zero Chinese chars')
  } finally {
    env.restore()
  }

  const settingsPageSrc = read('src/settings-page.jsx')
  assert.ok(settingsPageSrc.includes("new CustomEvent('daybreak:settings-changed'"))

  // 5. Consumer-grade UX copy audit across all 17 new v0.2.0 i18n keys
  const v02Keys = [
    'card.error.title',
    'card.error.desc',
    'card.error.retryBtn',
    'card.error.askFixBtn',
    'settings.density.title',
    'settings.density.desc',
    'settings.density.richTitle',
    'settings.density.richDesc',
    'settings.density.balancedTitle',
    'settings.density.balancedDesc',
    'settings.density.minimalTitle',
    'settings.density.minimalDesc',
    'settings.density.savedNotice',
    'settings.diagnostics.title',
    'settings.diagnostics.desc',
    'settings.diagnostics.onNotice',
    'settings.diagnostics.offNotice',
  ]
  for (const key of v02Keys) {
    const zh = t(key, { label: '均衡' }, 'zh')
    const en = t(key, { label: 'Balanced' }, 'en')
    assert.ok(zh.length > 0 && en.length > 0, `key ${key} exists in both locales`)
    assert.equal(zh.includes('您'), false, `${key} zh must use 你 not 您`)
    assert.equal(/[!！～]/.test(zh), false, `${key} zh must not contain ! / ！ / ～`)
    assert.equal(/[!！～]/.test(en), false, `${key} en must not contain ! / ！ / ～`)
    assert.equal(/[。.]$/.test(zh), false, `${key} zh short hint must not end with trailing period`)
    assert.equal(/[。.]$/.test(en), false, `${key} en short hint must not end with trailing period`)
    assert.equal(/\b(OpenUI|AST|JSON|lint|fallback|boundary)\b/i.test(zh + ' ' + en), false, `${key} must avoid dev jargon`)
  }

  // 6. v0.1.0 anti-regression & package version
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.version, /^0\.3\.\d+$/)
  const panelSrc = read('src/panel.jsx')
  assert.ok(panelSrc.includes('width:384px'), 'panel 384px width preserved')
  assert.ok(panelSrc.includes('.ic-launcher.is-vertical{width:38px'), '38px .ic-launcher preserved')
  assert.ok(BUNDLE.includes('Daybreak for DSH') && BUNDLE.includes('REVERIE') && BUNDLE.includes('Built by Cerberus0x'))
})

function postLoopback(baseUrl, apiKey, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl + '/responses')
    const data = Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + apiKey,
          'content-type': 'application/json',
          'content-length': data.length,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    req.end(data)
  })
}

test('REVERIE-1: parseSummaryMarkdown strips v1/v2 markers, ignores ###/#### & empty sections, and computes exact itemCount/effectiveChars/isEmpty', () => {
  // Empty v1 skeleton must report zero effective content
  const emptyV1 = "v1\n\n## User Profile\n\n## User preferences\n\n## General Tips\n\n## What's in Memory\n"
  assert.deepEqual(parseSummaryMarkdown(emptyV1), {
    summaryText: '',
    sections: [],
    itemCount: 0,
    effectiveChars: 0,
    isEmpty: true,
  })

  // Blank, null, v2 skeleton with empty ###/#### subheadings and bare bullets
  assert.equal(parseSummaryMarkdown('').isEmpty, true)
  assert.equal(parseSummaryMarkdown(null).isEmpty, true)
  const emptyV2 = 'v2.1\n# Top Title\n## Empty One\n### Bare Subheading\n#### Deep Empty\n-\n* \n•\n'
  assert.deepEqual(parseSummaryMarkdown(emptyV2), {
    summaryText: '',
    sections: [],
    itemCount: 0,
    effectiveChars: 0,
    isEmpty: true,
  })

  // Populated v1 summary with ##, ###, #### headings and empty sections filtered out
  const populated = [
    'v1',
    '',
    '## Empty Section',
    '### Empty Subheading',
    '',
    '## User Profile',
    '### Role',
    '- Principal engineer working on DSH plugins',
    '#### Tooling',
    '- Prefers ripgrep over grep',
    '-   ',
    '',
    '## Another Empty',
    '',
    '## User preferences',
    '- Concise Chinese replies',
    '',
  ].join('\n')

  const parsed = parseSummaryMarkdown(populated)
  assert.equal(parsed.isEmpty, false)
  assert.equal(parsed.sections.length, 2)
  assert.deepEqual(parsed.sections, [
    {
      id: 'sec_1',
      title: 'User Profile',
      items: ['Principal engineer working on DSH plugins', 'Prefers ripgrep over grep'],
    },
    {
      id: 'sec_2',
      title: 'User preferences',
      items: ['Concise Chinese replies'],
    },
  ])
  assert.equal(parsed.itemCount, 3)
  assert.equal(
    parsed.effectiveChars,
    'Principal engineer working on DSH plugins'.length +
      'Prefers ripgrep over grep'.length +
      'Concise Chinese replies'.length,
  )
  assert.equal(parsed.summaryText.includes('v1'), false, 'version marker must never enter summaryText')
  assert.equal(parsed.summaryText.includes('###'), false, 'raw subheading hashes must never leak')
  assert.equal(parsed.summaryText.includes('Empty Section'), false, 'empty sections must be excluded')
  assert.ok(parsed.summaryText.includes('User Profile') && parsed.summaryText.includes('User preferences'))

  // Intro-only summary without ## sections
  const introOnly = parseSummaryMarkdown('v1\n\nPrefers concise replies\n')
  assert.deepEqual(introOnly, {
    summaryText: 'Prefers concise replies',
    sections: [],
    itemCount: 1,
    effectiveChars: 'Prefers concise replies'.length,
    isEmpty: false,
  })
})

test('REVERIE-2: createLoopbackBridge maps QUOTA to HTTP 429, preserves 502 on response_too_large, fires onOutcome, and runtime clears lastErrorCode on success or reconfigure()', async () => {
  // 1. Direct createLoopbackBridge contract: 429 on QUOTA & rate_limit, 502 on response_too_large, 200 + onOutcome
  let mode = 'quota'
  const outcomes = []
  const seenSessionIds = []
  const logLines = []
  const bridge = createLoopbackBridge({
    noteLine: (line) => logLines.push(line),
    getLlm: () => ({
      listProviders: () => [{ id: 'p-mock', name: 'Mock' }],
      listModels: async () => [{ id: 'm-mock', name: 'Mock' }],
      async *stream(opts) {
        seenSessionIds.push(opts.sessionId)
        if (mode === 'quota') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'Quota exceeded' } } }
          return
        }
        if (mode === 'rate_limit') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'rate_limit_exceeded', message: 'Slow down' } } }
          return
        }
        if (mode === 'invalid_request') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', status: 400, message: 'Missing header' } } }
          return
        }
        if (mode === 'auth') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', status: 401, message: 'Bad key' } } }
          return
        }
        if (mode === 'too_large') {
          yield { type: 'text-delta', text: 'x'.repeat(2048) }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', text: 'hello ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
    maxResponseBytes: 256,
    onOutcome: (ev) => outcomes.push(ev),
  })

  try {
    const srv = await bridge.ensureStarted()
    const payload = {
      model: 'p-mock::m-mock',
      input: [{ type: 'message', role: 'user', content: [{ text: 'ping' }] }],
    }

    mode = 'quota'
    const quotaRes = await postLoopback(srv.baseUrl, srv.apiKey, payload)
    assert.equal(quotaRes.status, 429)
    assert.equal(JSON.parse(quotaRes.text).error, 'QUOTA')

    mode = 'rate_limit'
    const rlRes = await postLoopback(srv.baseUrl, srv.apiKey, payload)
    assert.equal(rlRes.status, 429)
    assert.equal(JSON.parse(rlRes.text).error, 'rate_limit_exceeded')

    mode = 'invalid_request'
    const invRes = await postLoopback(srv.baseUrl, srv.apiKey, payload)
    assert.equal(invRes.status, 400)
    assert.equal(JSON.parse(invRes.text).error, 'INVALID_REQUEST')
    assert.ok(logLines.some((l) => l.includes('code=INVALID_REQUEST status=400')))

    mode = 'auth'
    const authRes = await postLoopback(srv.baseUrl, srv.apiKey, payload)
    assert.equal(authRes.status, 401)
    assert.equal(JSON.parse(authRes.text).error, 'AUTH')
    assert.ok(logLines.some((l) => l.includes('code=AUTH status=401')))

    mode = 'too_large'
    const largeRes = await postLoopback(srv.baseUrl, srv.apiKey, payload)
    assert.equal(largeRes.status, 502)
    assert.equal(JSON.parse(largeRes.text).error, 'response_too_large')

    mode = 'ok'
    const okRes = await postLoopback(srv.baseUrl, srv.apiKey, payload)
    assert.equal(okRes.status, 200)
    assert.ok(okRes.text.includes('hello ok'))

    assert.equal(seenSessionIds.length, 6)
    for (const sid of seenSessionIds) {
      assert.equal(typeof sid, 'string')
      assert.ok(sid.startsWith('session-reverie-'), 'bridge must pass stable session-reverie-* sessionId for OpenCode routing')
    }
    assert.equal(new Set(seenSessionIds).size, 1, 'fallback sessionId stays stable per bridge instance')

    // Optional caller session_id overrides fallback sessionId
    const customSidRes = await postLoopback(srv.baseUrl, srv.apiKey, { ...payload, session_id: 'session-custom-1' })
    assert.equal(customSidRes.status, 200)
    assert.equal(seenSessionIds[6], 'session-custom-1')

    assert.deepEqual(outcomes, [
      { ok: false, code: 'QUOTA' },
      { ok: false, code: 'rate_limit_exceeded' },
      { ok: false, code: 'INVALID_REQUEST' },
      { ok: false, code: 'AUTH' },
      { ok: false, code: 'response_too_large' },
      { ok: true },
      { ok: true },
    ])
  } finally {
    await bridge.close()
  }

  // 2. createMempipeRuntime health tracking: empty v1 skeleton, QUOTA -> error, reconfigure() clear -> warning, success clear -> ok
  const memHome = mkdtempSync(join(tmpdir(), 'ic-reverie-health-'))
  tempDirs.push(memHome)
  const memV2 = join(memHome, 'memories_v2')
  mkdirSync(memV2, { recursive: true })
  writeFileSync(
    join(memV2, 'memory_summary.md'),
    "v1\n\n## User Profile\n\n## User preferences\n\n## General Tips\n\n## What's in Memory\n",
    'utf8',
  )

  let llmMode = 'quota'
  const fakeLlm = {
    listProviders: () => [{ id: 'dsh-q', name: 'DSH Quota Test' }],
    listModels: async () => [{ id: 'q-model', name: 'Q Model' }],
    async *stream(opts) {
      if (llmMode === 'quota') {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'quota exhausted' } } }
        return
      }
      const sys = String(opts.system || '')
      if (sys.includes('"rollout_summary"')) {
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            raw_memory: '用户喜欢使用 ripgrep',
            rollout_summary: '- 偏好 ripgrep',
            rollout_slug: 'prefer-rg',
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const userText = String(opts.messages?.[0]?.content?.[0]?.text || '')
      if (!userText.includes('产物已成功写入')) {
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            thought: 'write summary',
            action: 'write',
            path: 'memory_summary.md',
            content: [
              'v1',
              '',
              '## User Profile',
              '- DSH 插件开发者',
              '',
              '## User preferences',
              '- 偏好使用 ripgrep',
              '',
              '## General Tips',
              '',
              "## What's in Memory",
              '- rollout_summaries/prefer-rg.md: 偏好 ripgrep',
              '',
            ].join('\n'),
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

  const runtime = createMempipeRuntime({
    homeDir: memHome,
    keyFilePath: join(memHome, '.memory-key'),
    loadSettings: () => ({
      memoryBoardEnabled: true,
      memoryToolsEnabled: true,
      memoryModelMode: 'dsh',
      memoryExtractProvider: 'dsh-q',
      memoryExtractModel: 'q-model',
      memoryConsolidateProvider: 'dsh-q',
      memoryConsolidateModel: 'q-model',
    }),
    getLlm: () => fakeLlm,
  })

  try {
    // Empty v1 skeleton reports 0 effectiveChars, 0 itemCount, hasRealContent:false, lastUpdatedAt:null
    const emptyStats = runtime.getStatsSync()
    assert.equal(emptyStats.summaryChars, 0)
    assert.equal(emptyStats.itemCount, 0)
    assert.equal(emptyStats.hasRealContent, false)
    assert.equal(emptyStats.lastUpdatedAt, null)
    assert.equal(emptyStats.lastErrorCode, null)
    assert.equal(emptyStats.lastErrorAt, null)
    assert.equal(emptyStats.failedJobCount, 0)

    const emptySnap = await runtime.asProvider().getSnapshot()
    assert.deepEqual(emptySnap.health, { status: 'ok', errorCode: null, failedJobs: 0 })
    assert.equal(emptySnap.stats.total, 0)
    assert.equal(emptySnap.stats.lastConsolidatedAt, undefined)
    assert.equal(emptySnap.summaryText, '还没有沉淀下长期记忆，正常聊几轮后会自动整理到这里')

    // Trigger QUOTA failure during recordDshSession -> lastErrorCode='QUOTA' + error health
    const session = {
      id: 'sess-quota-1',
      header: { id: 'sess-quota-1', cwd: '/tmp/ws-q' },
      log: [
        { type: 'session', id: 'sess-quota-1', cwd: '/tmp/ws-q', createdAt: 1796180000000 },
        {
          type: 'user/message',
          time: 1796180001000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住我喜欢 ripgrep' }] },
        },
        {
          type: 'assistant/message',
          time: 1796180002000,
          data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的，已记下。' }] } },
        },
      ],
    }
    const failRec = await runtime.recordDshSession(session, { autoConsolidate: false })
    assert.equal(failRec.outcome, 'error')
    assert.equal(failRec.code, 'QUOTA')

    const errStats = runtime.getStatsSync()
    assert.equal(errStats.lastErrorCode, 'QUOTA')
    assert.equal(typeof errStats.lastErrorAt, 'string')
    assert.ok(Number.isFinite(Date.parse(errStats.lastErrorAt)))

    const errSnap = await runtime.asProvider().getSnapshot()
    assert.equal(errSnap.health.status, 'error')
    assert.equal(errSnap.health.errorCode, 'QUOTA')
    assert.equal(errSnap.summaryText, '当前选用的整理模型额度不足，请在设置里换一个可用模型')

    // reconfigure() clears lastErrorCode immediately and refreshes cached status (surfacing failed jobs as warning while empty)
    await runtime.reconfigure()
    const afterReconf = runtime.getStatsSync()
    assert.equal(afterReconf.lastErrorCode, null)
    assert.equal(afterReconf.lastErrorAt, null)
    assert.ok(afterReconf.failedJobCount >= 1, 'failed stage1 job in sqlite is counted in failedJobCount')
    const warnSnap = await runtime.asProvider().getSnapshot()
    assert.equal(warnSnap.health.status, 'warning')
    assert.equal(warnSnap.health.errorCode, null)
    assert.equal(warnSnap.health.failedJobs, afterReconf.failedJobCount)
    assert.equal(warnSnap.summaryText, '近期记忆整理未能完成，请检查设置里选用的模型是否可用')

    // Subsequent successful run clears errors and writes real content (filtering empty General Tips section)
    llmMode = 'ok'
    const okRec = await runtime.recordDshSession(
      {
        ...session,
        id: 'sess-quota-2',
        header: { id: 'sess-quota-2', cwd: '/tmp/ws-q' },
      },
      { autoConsolidate: false },
    )
    assert.equal(okRec.outcome, 'Claimed')
    const okCons = await runtime.consolidateNow([])
    assert.equal(okCons.ok, true)

    const goodStats = runtime.getStatsSync()
    assert.equal(goodStats.lastErrorCode, null)
    assert.equal(goodStats.hasRealContent, true)
    assert.ok(goodStats.summaryChars > 0)
    assert.equal(goodStats.itemCount, 3)
    assert.ok(typeof goodStats.lastUpdatedAt === 'string')

    const goodSnap = await runtime.asProvider().getSnapshot()
    assert.equal(goodSnap.health.status, 'ok')
    assert.equal(goodSnap.stats.total, 3)
    assert.equal(goodSnap.sections.length, 3, 'empty General Tips section filtered out')
    assert.ok(goodSnap.summaryText.includes('ripgrep'))
  } finally {
    await runtime.close()
  }
})

test('REVERIE-3: projectMemorySnapshotToAssets maps health error/warning to amber badge & quota vs generic subtitles while preserving asset contracts', () => {
  const quotaAssets = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    updateMemories: true,
    label: 'REVERIE 记忆板',
    summaryText: '当前选用的整理模型额度不足，请在设置里换一个可用模型',
    sections: [],
    stats: { total: 0, rollouts: 1 },
    health: { status: 'error', errorCode: 'QUOTA', failedJobs: 0 },
  })
  assert.equal(quotaAssets._badge.value, '需要检查模型')
  assert.equal(quotaAssets._tone.value, 'amber')
  assert.equal(quotaAssets._subtitle.value, '模型额度不足，暂未更新')
  assert.equal(quotaAssets.memory_summary.value, '当前选用的整理模型额度不足，请在设置里换一个可用模型')
  assert.deepEqual(quotaAssets.memory_stats, {
    type: 'record',
    label: '记忆概况',
    value: { 记忆条数: 0, 已归纳对话: 1 },
  })

  const warnAssets = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    updateMemories: true,
    summaryText: '近期记忆整理未能完成，请检查设置里选用的模型是否可用',
    sections: [{ id: 'prefs', title: '偏好', items: ['简洁回复'] }],
    stats: { total: 1, rollouts: 2 },
    health: { status: 'warning', errorCode: null, failedJobs: 3 },
  })
  assert.equal(warnAssets._badge.value, '需要检查模型')
  assert.equal(warnAssets._tone.value, 'amber')
  assert.equal(warnAssets._subtitle.value, '最近整理未完成，请检查模型')
  assert.deepEqual(warnAssets.mem_prefs.value, ['简洁回复'])
  assert.equal(warnAssets.memory_stats.value['记忆条数'], 1)

  const healthyNoTs = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    updateMemories: true,
    summaryText: '还没有沉淀下长期记忆，正常聊几轮后会自动整理到这里',
    sections: [],
    stats: { total: 0, rollouts: 0 },
    health: { status: 'ok', errorCode: null, failedJobs: 0 },
  })
  assert.equal(healthyNoTs._badge.value, '自动整理')
  assert.equal(healthyNoTs._tone.value, 'purple')
  assert.equal(healthyNoTs._subtitle.value, '跨对话长期记忆')

  // Disabled board stays neutral/paused even if snapshot carries error health
  const disabledAssets = projectMemorySnapshotToAssets({
    enabled: false,
    useMemories: false,
    health: { status: 'error', errorCode: 'QUOTA', failedJobs: 2 },
  })
  assert.equal(disabledAssets._badge.value, '已暂停')
  assert.equal(disabledAssets._tone.value, 'neutral')
  assert.equal(disabledAssets._subtitle.value, 'REVERIE 记忆板已关闭')

  const authAssets = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    health: { status: 'error', errorCode: 'AUTH', failedJobs: 1 },
  })
  assert.equal(authAssets._badge.value, '需要检查模型')
  assert.equal(authAssets._tone.value, 'amber')
  assert.equal(authAssets._subtitle.value, '模型授权未通过，暂未更新')

  const invalidAssets = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    health: { status: 'error', errorCode: 'INVALID_REQUEST', failedJobs: 1 },
  })
  assert.equal(invalidAssets._badge.value, '需要检查模型')
  assert.equal(invalidAssets._tone.value, 'amber')
  assert.equal(invalidAssets._subtitle.value, '当前模型暂不兼容，请更换')
})

test('REVERIE-4: ledger POST /memory/consolidate surfaces QUOTA (429) + fresh memoryStats, PUT /settings clears error in memoryStats, and missing llm keeps 502', async () => {
  const bootPlugin = async ({ withQuotaLlm = false, failCode = 'QUOTA' } = {}) => {
    const dshHome = mkdtempSync(join(tmpdir(), 'ic-reverie-ledger-'))
    tempDirs.push(dshHome)
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome
    const mod = await import(`../lib/index.js?rev=${Date.now()}-${Math.random()}`)
    const routes = {}
    const activeSessions = new Map()
    if (withQuotaLlm) {
      activeSessions.set('s-quota', {
        id: 's-quota',
        header: { id: 's-quota', cwd: '/tmp/ws-q' },
        log: [
          { type: 'session', id: 's-quota', cwd: '/tmp/ws-q', createdAt: 1796180000000 },
          {
            type: 'user/message',
            time: 1796180001000,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住我的偏好' }] },
          },
          {
            type: 'assistant/message',
            time: 1796180002000,
            data: { message: { role: 'assistant', content: [{ type: 'text', text: '已记住。' }] } },
          },
        ],
      })
    }

    mod.apply({
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') serverCleanups.push(d)
      },
      inject: (deps, cb) => {
        const name = deps[0]
        if (name === 'webServer') {
          cb({
            effect: (fn) => void fn(),
            webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } },
          })
        }
        if (name === 'sessions') {
          cb({
            effect: (fn) => void fn(),
            sessions: {
              get: (id) => activeSessions.get(id),
              values: () => activeSessions.values(),
            },
            on: () => () => {},
          })
        }
        if (name === 'llm' && withQuotaLlm) {
          cb({
            llm: {
              listProviders: () => [{ id: 'p-quota', name: 'Quota Provider' }],
              listModels: async () => [{ id: 'm-quota', name: 'Quota Model' }],
              async *stream() {
                yield { type: 'finish', reason: { kind: 'error', failure: { code: failCode, message: 'failed' } } }
              },
            },
          })
        }
      },
    })
    return {
      routes,
      restoreEnv() {
        if (prevHome === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = prevHome
      },
    }
  }

  // Case A: DSH llm fails with QUOTA -> POST /memory/consolidate returns 429 + QUOTA + fresh memoryStats
  const quotaHost = await bootPlugin({ withQuotaLlm: true })
  try {
    const consRoute = quotaHost.routes['/plugins/immersive-companion/memory/consolidate']
    const settingsRoute = quotaHost.routes['/plugins/immersive-companion/settings']

    const res = await callRoute(consRoute, 'POST', {})
    assert.equal(res.status, 429)
    assert.equal(res.json.ok, false)
    assert.equal(res.json.status, 'failed')
    assert.equal(res.json.error, 'QUOTA')
    assert.equal(res.json.reason, 'QUOTA')
    assert.ok(res.json.memoryStats)
    assert.equal(res.json.memoryStats.lastErrorCode, 'QUOTA')
    assert.equal(typeof res.json.memoryStats.lastErrorAt, 'string')

    // Switching memory model via PUT /settings immediately clears lastErrorCode in returned memoryStats
    const switchRes = await callRoute(settingsRoute, 'PUT', {
      memoryExtractProvider: 'p-quota',
      memoryExtractModel: 'm-quota',
    })
    assert.equal(switchRes.status, 200)
    assert.ok(switchRes.json.memoryStats)
    assert.equal(switchRes.json.memoryStats.lastErrorCode, null)
    assert.equal(switchRes.json.memoryStats.lastErrorAt, null)
  } finally {
    quotaHost.restoreEnv()
  }

  // Case B: DSH llm fails with INVALID_REQUEST -> POST /memory/consolidate surfaces INVALID_REQUEST + memoryStats
  const invHost = await bootPlugin({ withQuotaLlm: true, failCode: 'INVALID_REQUEST' })
  try {
    const consRoute = invHost.routes['/plugins/immersive-companion/memory/consolidate']
    const res = await callRoute(consRoute, 'POST', {})
    assert.equal(res.status, 502)
    assert.equal(res.json.ok, false)
    assert.equal(res.json.error, 'INVALID_REQUEST')
    assert.equal(res.json.reason, 'INVALID_REQUEST')
    assert.equal(res.json.memoryStats.lastErrorCode, 'INVALID_REQUEST')
  } finally {
    invHost.restoreEnv()
  }

  // Case C: DSH llm unavailable -> POST /memory/consolidate STILL returns 502 + provider_unavailable + memoryStats
  const noLlmHost = await bootPlugin({ withQuotaLlm: false })
  try {
    const consRoute = noLlmHost.routes['/plugins/immersive-companion/memory/consolidate']
    const res = await callRoute(consRoute, 'POST', {})
    assert.equal(res.status, 502)
    assert.equal(res.json.ok, false)
    assert.equal(res.json.error, 'provider_unavailable')
    assert.ok(res.json.memoryStats)
    assert.equal(res.json.memoryStats.lastErrorCode, 'provider_unavailable')
  } finally {
    noLlmHost.restoreEnv()
  }
})

test('REVERIE-5: view.js buildProgram renders borderless KPI Grid for 记忆概况 (zero SVG bar), slim 320x5 SVG bar for scoreboards, and borderless surface Box for text notes', () => {
  // 1. REVERIE snapshot: KPI grid with ZERO stacked SVG bar + quiet borderless surface Box for memory_summary + non-mutation
  const rawAssets = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    updateMemories: true,
    label: 'REVERIE 记忆板',
    summaryText: '当前选用的整理模型额度不足，请在设置里换一个可用模型',
    sections: [],
    stats: { total: 0, rollouts: 1 },
    health: { status: 'error', errorCode: 'QUOTA', failedJobs: 0 },
  })
  const zhProg = buildProgram({ revision: 1, assets: rawAssets }, { locale: 'zh', readOnly: true })
  assert.equal('_key' in rawAssets.memory_stats, false, 'buildProgram must not mutate caller asset objects')
  assert.equal('_key' in rawAssets.memory_summary, false, 'buildProgram must not mutate caller asset objects')

  assert.ok(
    zhProg.includes(
      'Col([Divider(), Row([Row([Caption("记忆条数"), Text("0", "md", "ink", "semibold", false, false, true)], 2, "center"), Row([Caption("已归纳对话"), Text("1", "md", "ink", "semibold", false, false, true)], 2, "center")], 2, "center", "between")], 2)',
    ),
    '记忆概况 renders frameless footer stat row',
  )
  assert.equal(zhProg.includes('Svg(['), false, '记忆概况 must render ZERO stacked proportion SVG bar')
  assert.ok(
    zhProg.includes(
      'Col([Caption("记忆摘要"), Text("当前选用的整理模型额度不足，请在设置里换一个可用模型", "sm", "muted", "normal")], 1)',
    ),
    'memory_summary renders frameless quiet note Col',
  )
  assert.equal(zhProg.includes('Quote('), false, 'memory_summary must not use Quote')
  assert.ok(zhProg.includes('Badge("需要检查模型", "warning")'))
  assert.equal((openuiParser.parse(zhProg).meta?.errors ?? []).length, 0, 'zh REVERIE program parses cleanly')

  // English REVERIE board renders zero CJK chars & parses cleanly
  const enProg = buildProgram({ revision: 1, assets: rawAssets }, { locale: 'en', readOnly: true })
  assert.equal(/[\u4e00-\u9fff]/.test(enProg), false, 'en REVERIE board must emit zero CJK chars')
  assert.ok(enProg.includes('Badge("Model Check Needed", "warning")'))
  assert.ok(enProg.includes('Caption("Model quota reached, paused for now")'))
  assert.ok(enProg.includes('Caption("Memories"), Text("0"'))
  assert.ok(enProg.includes('Caption("Chats Curated"), Text("1"'))
  assert.equal(enProg.includes('Svg(['), false)
  assert.equal(enProg.includes('Quote('), false)
  assert.equal((openuiParser.parse(enProg).meta?.errors ?? []).length, 0, 'en REVERIE program parses cleanly')

  // 2. Match scoreboard { 胜: 4, 负: 2, 平: 1 } renders slim 320x5 stacked SVG bar & regular text uses frameless Col
  const matchProg = buildProgram(
    {
      revision: 3,
      assets: {
        scoreboard: { type: 'record', label: '赛季战绩', value: { 胜: 4, 负: 2, 平: 1 } },
        enBreakdown: { type: 'record', label: 'Build Breakdown', value: { pass: 8, fail: 2 } },
        note: { type: 'text', label: '复盘笔记', value: '前期节奏很好' },
      },
    },
    { locale: 'zh' },
  )
  assert.ok(matchProg.includes('Svg([Rect('), 'ratio scoreboard records must still render stacked SVG bar')
  assert.ok(matchProg.includes('"0 0 320 5"'), 'ratio scoreboard bar uses slim 320x5 viewBox')
  assert.ok(matchProg.includes('胜 4 · 负 2 · 平 1'))
  assert.ok(
    matchProg.includes('Col([Caption("复盘笔记"), Text("前期节奏很好", "sm", "ink", "medium")], 1)'),
    'regular text assets render as frameless focus/note Col',
  )
  assert.equal(matchProg.includes('Quote('), false, 'regular text assets must not use Quote')
  assert.equal((openuiParser.parse(matchProg).meta?.errors ?? []).length, 0, 'match scoreboard program parses cleanly')
})

test('REVERIE-6: all 6 new i18n keys, localizeMemoryLabel mappings, consumer-grade UX copy rules, and SettingsPage health banner wiring', () => {
  const newKeys = [
    'settings.err.quotaExceeded',
    'settings.err.authFailed',
    'settings.err.modelRejected',
    'settings.memory.emptyStats',
    'settings.memory.warnQuota',
    'settings.memory.warnAuth',
    'settings.memory.warnInvalidRequest',
    'settings.memory.warnProvider',
    'settings.memory.warnFailedCount',
    'settings.memory.warnFailedGeneric',
  ]
  const jargonRe = /\b(HTTP\s*\d+|SQLite|loopback|stage1|API|timeout)\b/i

  for (const key of newKeys) {
    assert.ok(key in DICTS.zh, `zhDict has ${key}`)
    assert.ok(key in DICTS.en, `enDict has ${key}`)
    const zh = t(key, { count: 3 }, 'zh')
    const en = t(key, { count: 3 }, 'en')
    assert.ok(zh.length > 0 && en.length > 0)
    assert.equal(zh.includes('您'), false, `${key} zh uses 你 not 您`)
    assert.equal(/[!！～]/.test(zh), false, `${key} zh has no ! / ！ / ～`)
    assert.equal(/[!！～]/.test(en), false, `${key} en has no ! / ！ / ～`)
    assert.equal(/[。.]$/.test(zh), false, `${key} zh has no trailing period`)
    assert.equal(/[。.]$/.test(en), false, `${key} en has no trailing period`)
    assert.equal(jargonRe.test(zh), false, `${key} zh avoids dev jargon`)
    assert.equal(jargonRe.test(en), false, `${key} en avoids dev jargon`)
  }
  assert.ok(t('settings.memory.warnFailedCount', { count: 4 }, 'zh').includes('4'))
  assert.ok(t('settings.memory.warnFailedCount', { count: 4 }, 'en').includes('4'))

  // All new localizeMemoryLabel exact & pattern mappings produce clean English with zero CJK
  const expectedMappings = [
    ['需要检查模型', 'Model Check Needed'],
    ['模型额度不足，暂未更新', 'Model quota reached, paused for now'],
    ['模型授权未通过，暂未更新', 'Model authorization failed, paused for now'],
    ['当前模型暂不兼容，请更换', 'Current model incompatible, switch models'],
    ['最近整理未完成，请检查模型', 'Recent run incomplete, check your model'],
    ['跨对话长期记忆', 'Cross-chat long-term memory'],
    [
      '还没有沉淀下长期记忆，正常聊几轮后会自动整理到这里',
      'No long-term memories yet — keep chatting for a few turns and REVERIE will organize them here',
    ],
    [
      '当前选用的整理模型额度不足，请在设置里换一个可用模型',
      'Your selected memory model is out of quota — switch to another model in Settings',
    ],
    [
      '当前选用的整理模型授权未通过，请在设置里检查或换一个模型',
      'Your selected memory model failed authorization — check it or switch models in Settings',
    ],
    [
      '当前选用的整理模型暂不兼容，请在设置里换一个模型',
      'Your selected memory model is incompatible — switch to another model in Settings',
    ],
    [
      '近期记忆整理未能完成，请检查设置里选用的模型是否可用',
      'Recent memory organization did not complete — check that your selected model in Settings is available',
    ],
    [
      '已沉淀 1 份对话笔记，等待汇总为长期记忆',
      'Captured 1 chat note, waiting to be summarized into long-term memory',
    ],
    [
      '已沉淀 3 份对话笔记，等待汇总为长期记忆',
      'Captured 3 chat notes, waiting to be summarized into long-term memory',
    ],
  ]

  for (const [zhStr, enExpected] of expectedMappings) {
    assert.equal(localizeMemoryLabel(zhStr, 'zh'), zhStr)
    const localized = localizeMemoryLabel(zhStr, 'en')
    assert.equal(localized, enExpected)
    assert.equal(/[\u4e00-\u9fff]/.test(localized), false, `EN mapping must contain zero CJK: ${localized}`)
    assert.equal(zhStr.includes('您'), false)
    assert.equal(/[!！～]/.test(zhStr) || /[!！～]/.test(localized), false)
    assert.equal(/[。.]$/.test(zhStr) || /[。.]$/.test(localized), false)
    assert.equal(jargonRe.test(zhStr) || jargonRe.test(localized), false)
  }

  // SettingsPage wiring verification: health banner tokens, emptyStats, quota/no_registered_model friendlyErrorText, patchSettings memoryStats sync
  const settingsSrc = read('src/settings-page.jsx')
  assert.ok(settingsSrc.includes('ic-cfg-health-warn'))
  assert.ok(settingsSrc.includes('--ic-cfg-warn-fg') && settingsSrc.includes('--ic-cfg-warn-bg') && settingsSrc.includes('--ic-cfg-warn-border'))
  assert.ok(settingsSrc.includes("t('settings.memory.emptyStats'"))
  assert.ok(settingsSrc.includes("t('settings.err.quotaExceeded'"))
  assert.ok(settingsSrc.includes("msg.includes('no_registered_model')"))
  assert.ok(settingsSrc.includes('if (body.memoryStats) setMemoryStats(body.memoryStats)'))
})

test('REVERIE-7: manual consolidateNow() clears stale retry_backoff from prior failures while background auto-consolidate still honors retry_backoff', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const memHome = mkdtempSync(join(tmpdir(), 'ic-reverie-backoff-'))
  tempDirs.push(memHome)
  let llmOk = false
  const fakeLlm = {
    listProviders: () => [{ id: 'p-b', name: 'Backoff Test' }],
    listModels: async () => [{ id: 'm-b', name: 'Backoff Model' }],
    async *stream(opts) {
      if (!llmOk) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', status: 400, message: 'bad' } } }
        return
      }
      const sys = String(opts.system || '')
      if (sys.includes('"rollout_summary"')) {
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            raw_memory: '用户偏好中文简洁回答',
            rollout_summary: '- 中文简洁回答',
            rollout_slug: 'zh-concise',
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const userText = String(opts.messages?.[0]?.content?.[0]?.text || '')
      if (!userText.includes('产物已成功写入')) {
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            thought: 'write consolidated summary',
            action: 'write',
            path: 'memory_summary.md',
            content: [
              'v1',
              '',
              '## User Profile',
              '- DSH 用户',
              '',
              '## User preferences',
              '- 中文简洁回答',
              '',
              '## General Tips',
              '',
              "## What's in Memory",
              '- rollout_summaries/zh-concise.md: 中文简洁回答',
              '',
            ].join('\n'),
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

  const runtime = createMempipeRuntime({
    homeDir: memHome,
    keyFilePath: join(memHome, '.memory-key'),
    loadSettings: () => ({
      memoryBoardEnabled: true,
      memoryToolsEnabled: true,
      memoryModelMode: 'dsh',
      memoryExtractProvider: 'p-b',
      memoryExtractModel: 'm-b',
      memoryConsolidateProvider: 'p-b',
      memoryConsolidateModel: 'm-b',
    }),
    getLlm: () => fakeLlm,
  })

  try {
    const session = {
      id: 'sess-backoff-1',
      header: { id: 'sess-backoff-1', cwd: '/tmp/ws-b' },
      log: [
        { type: 'session', id: 'sess-backoff-1', cwd: '/tmp/ws-b', createdAt: 1796180000000 },
        {
          type: 'user/message',
          time: 1796180001000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住我喜欢中文简洁回答' }] },
        },
        {
          type: 'assistant/message',
          time: 1796180002000,
          data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的。' }] } },
        },
      ],
    }

    // 1. Seed a failed consolidation backoff into SQLite (1 hour in the future) after recording succeeds
    llmOk = true
    const rec = await runtime.recordDshSession(session, { autoConsolidate: false })
    assert.equal(rec.outcome, 'Claimed')

    llmOk = false
    const failCons = await runtime.consolidateNow([])
    assert.equal(failCons.ok, false)

    // Verify retry_at is set in the future on memory_consolidate_global
    const dbPath = join(memHome, 'memories_v2_1.sqlite')
    const db = new DatabaseSync(dbPath)
    const beforeRow = db.prepare("SELECT status, retry_at, retry_remaining FROM jobs WHERE kind='memory_consolidate_global'").get()
    assert.equal(beforeRow.status, 'error')
    assert.ok(beforeRow.retry_at > Math.floor(Date.now() / 1000), 'failed consolidation sets future retry_at backoff')
    db.close()

    // 2. Manual consolidateNow() with a fixed model clears stale retry_backoff and succeeds immediately
    llmOk = true
    const okCons = await runtime.consolidateNow([])
    assert.equal(okCons.ok, true)
    assert.equal(okCons.status, 'completed')

    const summaryRaw = readFileSync(join(memHome, 'memories_v2', 'memory_summary.md'), 'utf8')
    assert.ok(summaryRaw.includes('中文简洁回答'))
  } finally {
    await runtime.close()
  }
})

test('REVERIE-8: language-matched prompts, placeholder filtering, checklist _setStyle, wrapping List rendering, localized Chinese headings, and summed tab count', () => {
  // 1. Live placeholder-only memory_summary.md parses as completely empty
  const placeholderSummary = [
    'v1',
    '',
    '## User Profile',
    '',
    'No durable user profile details have been recorded yet.',
    '',
    '## User preferences',
    '',
    'None recorded yet.',
    '',
    '## General Tips',
    '',
    'No reusable tips recorded yet.',
    '',
    "## What's in Memory",
    '',
    'No prior work items are stored yet.',
    '',
  ].join('\n')
  assert.deepEqual(parseSummaryMarkdown(placeholderSummary), {
    summaryText: '',
    sections: [],
    itemCount: 0,
    effectiveChars: 0,
    isEmpty: true,
  })

  // Real items that start with "No" are NOT falsely stripped
  const realSummary = [
    'v1',
    '## General Tips',
    '- No mocks in integration tests',
    '## User preferences',
    '- 偏好使用简体中文回答',
    '- 暂无记录',
  ].join('\n')
  const realParsed = parseSummaryMarkdown(realSummary)
  assert.equal(realParsed.isEmpty, false)
  assert.equal(realParsed.itemCount, 2)
  assert.deepEqual(realParsed.sections[0].items, ['No mocks in integration tests'])
  assert.deepEqual(realParsed.sections[1].items, ['偏好使用简体中文回答'])

  // 2. projectMemorySnapshotToAssets emits _setStyle: 'checklist'
  const assets = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    updateMemories: true,
    summaryText: 'User Profile：开发者 | User preferences：简洁中文',
    sections: [
      { id: 'sec_1', title: 'User Profile', items: ['负责 DSH 插件开发'] },
      { id: 'sec_2', title: 'User preferences', items: ['回答尽量简洁并保持中文'] },
      { id: 'sec_3', title: 'General Tips', items: ['测试前先跑 npm run build 再跑单测'] },
      { id: 'sec_4', title: "What's in Memory", items: ['rollout_summaries/daybreak-v02.md — 完成 v0.2.0 升级'] },
    ],
    stats: { total: 4, rollouts: 1 },
    health: { status: 'ok', errorCode: null, failedJobs: 0 },
  })
  assert.equal(assets._setStyle.value, 'checklist')

  // 3. view.js zh rendering: zero padlocks, List("bullet"), Chinese section headings, summed tab count 清单 4
  const zhProg = buildProgram({ revision: 1, assets }, { locale: 'zh', readOnly: true })
  assert.equal(zhProg.includes('#12141A'), false, 'What\'s in Memory must never render as padlock gallery tile')
  assert.equal(zhProg.includes('Rect(42, 26'), false, 'padlock SVG path must never appear')
  assert.ok(zhProg.includes('List(['), 'mem_* sets render as wrapping bullet Lists')
  assert.ok(zhProg.includes('"bullet"'))
  assert.ok(zhProg.includes('"个人画像"'))
  assert.ok(zhProg.includes('"使用偏好"'))
  assert.ok(zhProg.includes('"通用提示"'))
  assert.ok(zhProg.includes('"记忆索引"'))
  assert.ok(zhProg.includes('Caption("个人画像")'), 'overview renders structured 个人画像 card')
  assert.ok(zhProg.includes('Caption("使用偏好")'), 'overview renders structured 使用偏好 card')
  assert.ok(zhProg.includes('List(["负责 DSH 插件开发"], "bullet")'), 'overview preserves clean bullet item for 个人画像')
  assert.ok(zhProg.includes('List(["回答尽量简洁并保持中文"], "bullet")'), 'overview preserves clean bullet item for 使用偏好')
  assert.equal(zhProg.includes(' | '), false, 'overview must not dump flattened pipe-separated wall of text')
  assert.equal(zhProg.includes('rollout_summaries/daybreak-v02.md'), false, 'mem_* strips raw rollout_summaries path prefix')
  assert.ok(zhProg.includes('清单 4'), 'tab label sums total items across all sets')
  assert.equal((openuiParser.parse(zhProg).meta?.errors ?? []).length, 0, 'zh program parses with zero OpenUI errors')

  // 4. EN rendering preserves English headings (clean Title Case for User Preferences)
  assert.equal(localizeMemoryLabel('User preferences', 'en'), 'User Preferences')
  assert.equal(localizeMemoryLabel("What's in Memory", 'zh'), '记忆索引')

  // 5. Defense in depth: even WITHOUT _setStyle, mem_* key blocks collectible padlock detection
  const withoutStyle = { ...assets }
  delete withoutStyle._setStyle
  const progNoStyle = buildProgram({ revision: 1, assets: withoutStyle }, { locale: 'zh', readOnly: true })
  assert.equal(progNoStyle.includes('#12141A'), false)
  assert.ok(progNoStyle.includes('List(['))

  // 6. Prompt templates enforce conversation language & forbid placeholder prose
  const stage1 = read('src/server/mempipe/templates/stage_one_system_v2.md')
  const phase2 = read('src/server/mempipe/templates/consolidation_v2.md')
  assert.ok(stage1.includes('primary language used by the human user'))
  assert.ok(phase2.includes('primary language used by the user'))
  assert.ok(phase2.includes('never write placeholder sentences'))
})

test('UI-POLISH-1: de-boxified companion panel, slim 320x4 progress bar, suppressed duplicate ring badge, humanized slug labels, and refined quote/segmented CSS', () => {
  // 1. Single progress ledger with slug labels (zh + en, light + dark)
  const slugAssets = {
    prog: { key: 'prog', type: 'progress', label: 'openui-sdk-progress', value: { current: 6, total: 6, correct: 0 } },
    focus: { key: 'focus', type: 'text', label: 'openui-sdk-focus', value: '对接渲染器' },
    todos: { key: 'todos', type: 'set', label: 'openui-sdk-todos', value: ['打包发布'] },
    untouchedEn: { key: 'untouchedEn', type: 'text', label: 'Build Breakdown', value: 'ok' },
    untouchedZh: { key: 'untouchedZh', type: 'text', label: 'SQLite 事务', value: 'ok' },
    untouchedWord: { key: 'untouchedWord', type: 'text', label: 'Oxygen', value: 'ok' },
  }
  const zhLight = buildProgram({ revision: 5, assets: slugAssets }, { locale: 'zh', theme: 'light' })
  assert.equal(zhLight.includes('Badge("100%"'), false, 'must suppress redundant inferred 100% badge beside primary ring')
  assert.ok(zhLight.includes('"0 0 40 40"'), 'primary ring stays visible')
  assert.ok(zhLight.includes('primary = Col('), 'single progress headline renders frameless full-width Col without grey Box wrapper')
  assert.equal(zhLight.includes('primary = Row(['), false)
  assert.equal(zhLight.includes('"surface", "md"'), false, 'frameless progress view emits zero grey surface boxes')
  assert.ok(zhLight.includes('"0 0 320 4"'), 'progress bar uses crisp 320x4 viewBox')
  assert.equal(zhLight.includes('"0 0 100 4"'), false, 'chunky 100x4 progress bar removed')
  assert.equal(zhLight.includes('"surface", "md", true)'), false, 'no wireframe bordered boxes in progress view')
  assert.ok(zhLight.includes('Caption("OpenUI SDK · 项目进度")'), 'progress slug humanized in subtitle')
  assert.equal(zhLight.includes('OpenUI SDK · 项目进度 · 6/6'), false, 'subtitle avoids repeating 6/6 above 6 / 6')
  assert.ok(zhLight.includes('Caption("OpenUI SDK · 当前焦点")'), 'focus slug humanized in zh')
  assert.ok(zhLight.includes('Text("OpenUI SDK · 待办事项"'), 'todos slug humanized in zh')
  assert.ok(zhLight.includes('Badge("打包发布", "warning")'), 'raw todo label still triggers pending warning style')
  assert.ok(zhLight.includes('Caption("Build Breakdown")'))
  assert.ok(zhLight.includes('Caption("SQLite 事务")'))
  assert.ok(zhLight.includes('Caption("Oxygen")'))
  assert.equal(zhLight.includes('Quote('), false)
  assert.equal((openuiParser.parse(zhLight).meta?.errors ?? []).length, 0, 'zh light slug program parses cleanly')

  const enDark = buildProgram({ revision: 5, assets: slugAssets }, { locale: 'en', theme: 'dark' })
  assert.ok(enDark.includes('Caption("OpenUI SDK · Progress")'))
  assert.ok(enDark.includes('Caption("OpenUI SDK · Focus")'))
  assert.ok(enDark.includes('Text("OpenUI SDK · Todos"'))
  assert.equal((openuiParser.parse(enDark).meta?.errors ?? []).length, 0, 'en dark slug program parses cleanly')

  // 2. Explicit _badge STILL renders alongside primaryRing
  const explicitBadgeProg = buildProgram({
    revision: 2,
    assets: {
      _badge: { key: '_badge', type: 'text', label: 'badge', value: 'CHAPTER 07' },
      _cover: { key: '_cover', type: 'text', label: 'cover', value: 'preset:night' },
      prog: { key: 'prog', type: 'progress', label: '项目进度', value: { current: 3, total: 5, correct: 0 } },
    },
  })
  assert.ok(explicitBadgeProg.includes('Badge("CHAPTER 07"'))
  assert.ok(explicitBadgeProg.includes('"0 0 40 40"'))
  assert.equal(explicitBadgeProg.includes('0 0 360 72"], null, null, 0, null, "md", true)'), false)
  assert.equal((openuiParser.parse(explicitBadgeProg).meta?.errors ?? []).length, 0)

  // 3. CSS checks: refined quote, segmented active pill, forced-colors fallback
  const compCss = read('src/vendor/openui/components/components.css')
  const themeCss = read('src/vendor/openui/components/theme.css')
  const stylesTs = read('src/styles.ts')
  const panelJsx = read('src/panel.jsx')

  assert.equal(compCss.includes('border-radius: 0 12px 12px 0;'), false, 'jagged left-flat quote/blockquote border radius removed')
  assert.ok(compCss.includes('.iui-quote::before'), 'quote uses floating inset pill bar')
  assert.ok(compCss.includes('.iui-markdown blockquote::before'), 'markdown blockquote uses floating inset pill bar')
  assert.equal(compCss.includes('0 0 0 1px var(--iui-border)'), false, 'harsh segmented outline ring removed')
  assert.ok(compCss.includes('--iui-segmented-active'), 'segmented active button reads semantic token')
  assert.ok(compCss.includes('@media (forced-colors: active)'), 'forced-colors fallback present')

  assert.ok(themeCss.includes('--iui-segmented-active: #ffffff;'))
  assert.ok(themeCss.includes('--iui-segmented-active: rgb(255 255 255 / 11%);'))
  assert.ok(stylesTs.includes('--iui-segmented-active:'))
  assert.ok(stylesTs.includes('body[data-ds-dark-theme] .dsh-openui'))
  assert.ok(panelJsx.includes('--iui-segmented-active:#FFFFFF;'))
  assert.ok(panelJsx.includes('--iui-segmented-active:rgba(255,255,255,.11);'))
})

test('UI-POLISH-2: structured REVERIE Memory Board cards, punctuation cleanup, rollout path stripping, and backtick cleanup', () => {
  const realisticMd = [
    'v1',
    '',
    '## User Profile',
    '- 目标：打造支持实时交互卡片与公式排版的桌面端插件。',
    '- 工作目录 `/workspace/demo-project`；前端模块在 `web-client/`。',
    '',
    '## User preferences',
    '- 回复保持克制自然：先给结论再给操作步骤。',
    '- 所有本地测试在临时目录运行；不修改全局配置。',
    '',
    "## What's in Memory",
    '- rollout_summaries/2026-12-22T07-11-45-demo-ui_rendering_pipeline_refactor.md — 覆盖流式渲染、公式排版与组件库升级；接手先读。; thread_id=session-00000000-0000-0000-0000-000000000001',
  ].join('\n')

  // 1. parseSummaryMarkdown removes double punctuation (。；)
  const parsed = parseSummaryMarkdown(realisticMd)
  assert.equal(parsed.summaryText.includes('。；'), false, 'must never emit 。； double punctuation')
  assert.ok(parsed.summaryText.includes(' | '), 'summaryText keeps section delimiter for compatibility')

  // 2. projectMemorySnapshotToAssets cleans rollout_summaries filename & thread_id noise
  const projected = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    updateMemories: true,
    summaryText: parsed.summaryText,
    sections: parsed.sections,
    stats: { total: parsed.itemCount, rollouts: 1 },
    health: { status: 'ok', errorCode: null, failedJobs: 0 },
  })
  assert.equal(projected.mem_sec_3.value.length, 1)
  assert.ok(projected.mem_sec_3.value[0].startsWith('12/22 · 覆盖流式渲染'), 'formats rollout date and keeps summary')
  assert.equal(projected.mem_sec_3.value[0].includes('rollout_summaries/'), false)
  assert.equal(projected.mem_sec_3.value[0].includes('thread_id='), false)

  // 3. buildProgram renders clean structured cards on 概览 and grouped tonal cards on 清单
  const zhProg = buildProgram({ revision: 2, assets: projected }, { locale: 'zh', readOnly: true, theme: 'light' })
  assert.equal(zhProg.includes(' | '), false, 'overview must not render pipe-separated prose wall')
  assert.equal(zhProg.includes('。；'), false)
  assert.equal(zhProg.includes('`'), false, 'memory bullets strip decorative inline backticks')
  assert.ok(zhProg.includes('**目标**：打造支持实时交互卡片与公式排版的桌面端插件。'), 'lead-in label is bolded cleanly')
  assert.ok(zhProg.includes('**12/22** · 覆盖流式渲染'), 'rollout date prefix is bolded cleanly')
  assert.ok(zhProg.includes('Col([Row([Caption("记忆索引"), Caption("1 项")], 2, "center", "between"), List(['), '清单 renders frameless grouped mem_* section')
  assert.equal(zhProg.includes('"surface", "md"'), false, 'REVERIE memory board emits zero grey surface boxes')
  assert.equal(zhProg.includes('web-client/'), true, 'path text preserved without backtick chip')
  assert.equal((openuiParser.parse(zhProg).meta?.errors ?? []).length, 0, 'zh structured REVERIE program parses cleanly')

  // 4. Structured summary WITHOUT mem_* sets still splits into separate cards (Case B)
  const summaryOnlyProg = buildProgram(
    {
      revision: 2,
      assets: {
        _title: { key: '_title', type: 'text', label: '标题', value: 'REVERIE 记忆板' },
        memory_summary: { key: 'memory_summary', type: 'text', label: '记忆摘要', value: 'User Profile：目标：做原生 App | User preferences：保持简洁' },
      },
    },
    { locale: 'zh', readOnly: true },
  )
  assert.ok(summaryOnlyProg.includes('Caption("个人画像")'))
  assert.ok(summaryOnlyProg.includes('Caption("使用偏好")'))
  assert.equal(summaryOnlyProg.includes(' | '), false)
  assert.equal((openuiParser.parse(summaryOnlyProg).meta?.errors ?? []).length, 0)

  // 5. Plain error/empty summary keeps single 记忆摘要 Box (Case C)
  const plainProg = buildProgram(
    {
      revision: 1,
      assets: {
        _title: { key: '_title', type: 'text', label: '标题', value: 'REVERIE 记忆板' },
        memory_summary: { key: 'memory_summary', type: 'text', label: '记忆摘要', value: '还没有沉淀下长期记忆，正常聊几轮后会自动整理到这里' },
      },
    },
    { locale: 'zh', readOnly: true },
  )
  assert.ok(plainProg.includes('Caption("记忆摘要"), Text("还没有沉淀下长期记忆，正常聊几轮后会自动整理到这里"'))
  assert.equal((openuiParser.parse(plainProg).meta?.errors ?? []).length, 0)

  // 6. English structured REVERIE program renders zero CJK chars & parses cleanly
  const enProg = buildProgram({ revision: 2, assets: projected }, { locale: 'en', readOnly: true })
  assert.ok(enProg.includes('Caption("User Profile")'))
  assert.ok(enProg.includes('Caption("User Preferences")'))
  assert.equal((openuiParser.parse(enProg).meta?.errors ?? []).length, 0)
})

test('UI-POLISH-3: frameless gallery × full Daybreak components, 0px centered dawn glow, and offline Noto Serif SC WOFF2 route', async () => {
  // 1. Full project board (res · 项目看板) keeps cover, emerald tone, P0 badge, ring, compact settle row, frameless 3-col KPI grid, and trend chart
  const past = new Date(Date.now() - 60_000).toISOString()
  const boardProg = buildProgram(
    {
      revision: 8,
      assets: {
        _title: { key: '_title', type: 'text', label: '标题', value: 'res · 项目看板' },
        _subtitle: { key: '_subtitle', type: 'text', label: '副标题', value: '四个子项目 · 实时状态' },
        _badge: { key: '_badge', type: 'text', label: '徽标', value: 'P0' },
        _tone: { key: '_tone', type: 'text', label: '色调', value: 'emerald' },
        _cover: { key: '_cover', type: 'text', label: '封面', value: 'preset:grid' },
        delivery: { key: 'delivery', type: 'progress', label: '交付进度', value: { current: 4, total: 6, correct: 0 } },
        patrol: { key: 'patrol', type: 'deadline', label: '下次巡检', value: past },
        focus: { key: 'focus', type: 'text', label: '当前焦点', value: '把项目看板立起来' },
        subs: { key: 'subs', type: 'record', label: '子项目状态', value: { 面板插件: 70, 考研大纲: 40, 生图素材: 55 } },
        done: { key: 'done', type: 'set', label: '已完成模块', value: ['SQLite 事务', 'REVERIE 记忆'] },
        trend: { key: 'trend', type: 'series', label: '完成率走势', value: [20, 45, 67] },
      },
    },
    { locale: 'zh', theme: 'light' },
  )
  assert.ok(boardProg.includes('0 0 360 72'), 'L1 preset:grid cover preserved')
  assert.ok(boardProg.includes('Badge("P0", "success")'), 'emerald P0 badge preserved')
  assert.ok(boardProg.includes('0 0 40 40'), 'primary progress ring preserved')
  assert.ok(boardProg.includes('0 0 320 4'), 'slim 4px colored progress bar preserved')
  assert.ok(boardProg.includes('"soft", "danger", "sm"'), 'expired deadline uses compact soft single-row settle button')
  assert.ok(boardProg.includes('Grid([Col([Caption("面板插件"), Text("70"'), 'sub-project KPI renders frameless Grid (no grey Box)')
  assert.equal(boardProg.includes('"surface", "md"'), false, 'zero grey surface boxes on project board')
  assert.ok(boardProg.includes('Polyline('), 'trend sparkline preserved')
  assert.equal((openuiParser.parse(boardProg).meta?.errors ?? []).length, 0, 'full project board parses with zero errors')

  // 2. CSS checks: 0px top dawn glow (border:0 + outer ring), centered 50% radial glow, Daybreak Serif @font-face
  const stylesTs = read('src/styles.ts')
  const panelJsx = read('src/panel.jsx')
  assert.ok(stylesTs.includes('font-family: "Daybreak Serif"'))
  assert.ok(stylesTs.includes('/plugins/immersive-companion/assets/daybreak-serif.woff2'))
  assert.ok(panelJsx.includes('border:0;background:var(--ic-panel-bg);box-shadow:0 0 0 1px var(--ic-border),var(--ic-shadow-panel)'))
  assert.ok(panelJsx.includes('at 50% -20%'), 'top dawn glow is strictly centered at 50%')
  assert.ok(panelJsx.includes('.ic-program .iui-title{font-family:var(--ic-serif);'))
  assert.ok(panelJsx.includes('.ic-program .iui-grid:not(:has(.iui-svg))'))

  // 3. Local HTTP route serves genuine WOFF2 binary with immutable cache headers
  const routes = {}
  const cleanups = []
  const prevHome = process.env.DSH_HOME
  const tmpHome = mkdtempSync(join(tmpdir(), 'daybreak-font-route-'))
  process.env.DSH_HOME = tmpHome
  try {
    const builtMod = await import(`../lib/index.js?font=${Date.now()}-${Math.random()}`)
    builtMod.apply({
      effect: (fn) => {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
      inject: (deps, cb) => {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          cb({
            effect: (fn) => {
              const dispose = fn()
              if (typeof dispose === 'function') cleanups.push(dispose)
            },
            webServer: {
              register: ({ path, handler }) => {
                routes[path] = handler
                return () => {}
              },
            },
          })
        }
      },
    })
    const fontHandler = routes['/plugins/immersive-companion/assets/daybreak-serif.woff2']
    assert.equal(typeof fontHandler, 'function', 'font route must be registered')

    let statusCode = 0
    const headers = {}
    let body = null
    await fontHandler(
      { method: 'GET', url: '/plugins/immersive-companion/assets/daybreak-serif.woff2', headers: {} },
      {
        set statusCode(v) { statusCode = v },
        get statusCode() { return statusCode },
        setHeader: (k, v) => { headers[k.toLowerCase()] = v },
        end: (buf) => { body = buf },
      },
    )
    assert.equal(statusCode, 200)
    assert.equal(headers['content-type'], 'font/woff2')
    assert.ok(String(headers['cache-control']).includes('immutable'))
    assert.ok(Buffer.isBuffer(body) && body.length > 500_000, 'font payload is a real subset WOFF2 binary')
    assert.equal(body.subarray(0, 4).toString('ascii'), 'wOF2', 'valid WOFF2 magic signature')

    let headStatus = 0
    let headBody = 'sentinel'
    await fontHandler(
      { method: 'HEAD', url: '/plugins/immersive-companion/assets/daybreak-serif.woff2', headers: {} },
      {
        set statusCode(v) { headStatus = v },
        get statusCode() { return headStatus },
        setHeader: () => {},
        end: (buf) => { headBody = buf },
      },
    )
    assert.equal(headStatus, 200)
    assert.equal(headBody, undefined)
  } finally {
    for (const dispose of cleanups) {
      try {
        await dispose()
      } catch {
        /* ignore test cleanup errors */
      }
    }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('UI-POLISH-4: adaptive scope pill color, zero left-vertical KPI borders, and living task status list with done/active/todo motion', () => {
  const panelJsx = read('src/panel.jsx')
  const compCss = read('src/vendor/openui/components/components.css')
  const textTsx = read('src/vendor/openui/components/text.tsx')

  // 1. Scope pill & active menu item adapt to --ic-accent (no hardcoded amber override on readonly global)
  assert.equal(panelJsx.includes('.ic-scope-pill.is-readonly-global{'), false, 'must remove hardcoded amber override on global scope pill')
  assert.ok(panelJsx.includes('border:1px solid color-mix(in oklab,var(--ic-accent,#3E63DD) 24%,var(--ic-border))'))
  assert.ok(panelJsx.includes('.ic-scope-opt.is-active{background:color-mix(in oklab,var(--ic-accent,#3E63DD) 10%,transparent)'))
  assert.ok(panelJsx.includes("'--ic-accent': accent"), 'panel and scope menu propagate --ic-accent')

  // 2. Zero left vertical borders on KPI grids (replaced with horizontal top hairline + accent dawn tick)
  assert.equal(panelJsx.includes('border-left:1px solid var(--iui-border)'), false, 'left vertical KPI grid borders removed')
  assert.ok(panelJsx.includes('border-top:1px solid var(--iui-border);border-left:0;'))
  assert.ok(panelJsx.includes('.ic-program .iui-grid:not(:has(.iui-svg)) > *::before{'))

  // 3. Mixed todo set: 5 completed milestones + 1 pending 待办 item -> 5 status:done + 1 status:active + 已完成 5 / 6
  const releaseAssets = {
    prog: { key: 'daybreak-ui-progress', type: 'progress', label: 'daybreak-ui-progress', value: { current: 6, total: 6, correct: 0 } },
    focus: { key: 'daybreak-ui-focus', type: 'text', label: 'daybreak-ui-focus', value: '完成无框画廊与居中晨光视觉升级' },
    todos: {
      key: 'daybreak-ui-todos',
      type: 'set',
      label: 'daybreak-ui-todos',
      value: [
        '重构交互卡片错误边界与本地状态存储',
        '搭建流式增量扫描与平滑高度展开动效',
        '接入 KaTeX 公式安全配置与表格排序',
        '内置离线书卷宋体子集与本地静态路由',
        '完成无框画廊排版与自适应选择框配色',
        '待办：深色模式复检 / 打包校验 / 推送发布',
      ],
    },
  }
  const zhRelease = buildProgram({ revision: 6, assets: releaseAssets }, { locale: 'zh', theme: 'light' })
  assert.ok(zhRelease.includes('Caption("已完成 5 / 6")'), 'section header shows exact done/total ratio')
  assert.ok(zhRelease.includes('ListItem("重构交互卡片错误边界与本地状态存储", null, "status:done")'))
  assert.ok(zhRelease.includes('ListItem("完成无框画廊排版与自适应选择框配色", null, "status:done")'))
  assert.ok(
    zhRelease.includes('ListItem("深色模式复检 / 打包校验 / 推送发布", null, "status:active")'),
    'first remaining 待办 item strips redundant prefix and becomes live active step',
  )
  assert.equal((openuiParser.parse(zhRelease).meta?.errors ?? []).length, 0, 'zh status-list program parses cleanly')

  const enRelease = buildProgram({ revision: 6, assets: releaseAssets }, { locale: 'en', theme: 'dark' })
  assert.ok(enRelease.includes('Caption("5/6 done")'))
  assert.equal((openuiParser.parse(enRelease).meta?.errors ?? []).length, 0, 'en status-list program parses cleanly')

  // 4. Explicit [x] / [~] / [ ] short checklist + progress-inferred 4/6 checklist
  const explicitProg = buildProgram(
    {
      revision: 3,
      assets: {
        tasks: {
          key: 'tasks',
          type: 'set',
          label: '发版清单',
          value: ['[x] 构建包', '[~] 跑全量测试', '[ ] 推送 GitHub'],
        },
      },
    },
    { locale: 'zh' },
  )
  assert.ok(explicitProg.includes('ListItem("构建包", null, "status:done")'))
  assert.ok(explicitProg.includes('ListItem("跑全量测试", null, "status:active")'))
  assert.ok(explicitProg.includes('ListItem("推送 GitHub", null, "status:todo")'))
  assert.ok(explicitProg.includes('Caption("已完成 1 / 3")'))
  assert.equal((openuiParser.parse(explicitProg).meta?.errors ?? []).length, 0)

  const progressInferred = buildProgram(
    {
      revision: 4,
      assets: {
        delivery: { key: 'delivery', type: 'progress', label: '交付进度', value: { current: 2, total: 4, correct: 0 } },
        steps: {
          key: 'steps',
          type: 'set',
          label: '交付里程碑',
          value: [
            '第一阶段：完成核心数据层迁移与索引重建',
            '第二阶段：完成侧栏无框画廊与字体打包',
            '第三阶段：完成真机浅深色验收测试',
            '第四阶段：整理变更日志并推送远端仓库',
          ],
        },
      },
    },
    { locale: 'zh' },
  )
  assert.ok(progressInferred.includes('ListItem("第一阶段：完成核心数据层迁移与索引重建", null, "status:done")'))
  assert.ok(progressInferred.includes('ListItem("第二阶段：完成侧栏无框画廊与字体打包", null, "status:done")'))
  assert.ok(progressInferred.includes('ListItem("第三阶段：完成真机浅深色验收测试", null, "status:active")'))
  assert.ok(progressInferred.includes('ListItem("第四阶段：整理变更日志并推送远端仓库", null, "status:todo")'))
  assert.ok(progressInferred.includes('Caption("已完成 2 / 4")'))
  assert.equal((openuiParser.parse(progressInferred).meta?.errors ?? []).length, 0)

  // 5. OpenUI List renderer & compositor-only motion CSS checks
  assert.ok(textTsx.includes('iui-list-status') && textTsx.includes('iui-step-beacon') && textTsx.includes('iui-step-check'))
  assert.ok(compCss.includes('.iui-list-status') && compCss.includes('@keyframes iui-step-orbit') && compCss.includes('@keyframes iui-step-sheen'))
  assert.ok(compCss.includes('@supports (animation-delay: calc(sibling-index() * 0.1s))'))
})

test('UI-POLISH-5: REVERIE footer KPI serif parity, zero horizontal scroll overflow, and intraword underscore safety', async () => {
  const panelJsx = read('src/panel.jsx')
  const compCss = read('src/vendor/openui/components/components.css')

  // 1. All .iui-text-md.iui-weight-semibold inside .ic-program (including REVERIE memory_stats footer row) use Daybreak Serif
  assert.ok(
    panelJsx.includes('.ic-program .iui-text-lg.iui-weight-semibold,\n.ic-program .iui-text-md.iui-weight-semibold{font-family:var(--ic-serif);'),
    'REVERIE memory_stats numerals share Daybreak Serif styling with KPI tiles',
  )

  // 2. Panel body locks horizontal overflow and list items wrap long URLs/paths cleanly
  assert.ok(panelJsx.includes('overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;'))
  assert.ok(panelJsx.includes('.ic-body-grow,.ic-program{min-width:0;width:100%}'))
  assert.ok(compCss.includes('.iui-list-body { min-width: 0; overflow-wrap: anywhere; }'))
  assert.ok(compCss.includes('.iui-list-title { overflow-wrap: anywhere; }'))

  // 3. Intraword underscores (e.g. DEMO_API_KEY) stay literal instead of becoming italics, while _italic_ still works
  const renderedHtml = renderToStaticMarkup(React.createElement('div', null, markdownMod.inline('Key DEMO_API_KEY and _italic_ word')))
  assert.ok(renderedHtml.includes('DEMO_API_KEY'), 'intraword underscores must remain literal')
  assert.equal(renderedHtml.includes('<em>API</em>'), false, 'must not italicize intraword _API_')
  assert.ok(renderedHtml.includes('<em>italic</em>'), 'standalone _italic_ still renders emphasis')
})

function assertLosslessJson(value, label) {
  const walk = (node, path) => {
    assert.notEqual(node, undefined, `${label}: undefined value at ${path}`)
    if (typeof node === 'number') {
      assert.ok(Number.isFinite(node), `${label}: non-finite number at ${path}`)
    } else if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${path}[${idx}]`))
    } else if (node !== null && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        assert.notEqual(v, undefined, `${label}: undefined own-property ${path}.${k}`)
        walk(v, `${path}.${k}`)
      }
    }
  }
  walk(value, '$')
  assert.deepEqual(value, JSON.parse(JSON.stringify(value)), `${label}: must round-trip losslessly through JSON`)
}

test('SYNC-V022-1..4: lossless JSON outputs, Option A dual-board batch sync, native team/task & goal auto-sync, and 3-layer phase archive', async () => {
  const dshHome = mkdtempSync(join(tmpdir(), 'daybreak-sync-v022-'))
  tempDirs.push(dshHome)
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  const mod = await import(`../lib/index.js?sync=${Date.now()}-${Math.random()}`)

  const tools = {}
  const routes = {}
  const listeners = { 'session/event': [], 'session/disposed': [] }
  let section = null
  let liveContext = null
  const sid = 'sess-sync-main'
  const subSid = 'sess-sync-sub'
  const ws = { id: 'ws-sync', path: '/tmp/ws-sync', title: 'Sync WS', sessionIds: [sid, subSid] }
  const mainHeader = { version: 4, id: sid, createdAt: Date.now(), isSeeded: false, cwd: '/tmp/ws-sync' }
  const subHeader = { version: 4, id: subSid, createdAt: Date.now(), isSeeded: false, origin: 'subagent', delegationDepth: 1, parentSession: sid, cwd: '/tmp/ws-sync' }
  const sessionsMap = new Map([
    [sid, { id: sid, header: mainHeader, log: [] }],
    [subSid, { id: subSid, header: subHeader, log: [] }],
  ])

  const callLocalRoute = async (handler, method, body, query = '') => {
    let text = ''
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = '/test' + query
    req.headers = { 'content-type': 'application/json', host: '127.0.0.1' }
    const res = {
      statusCode: 200,
      setHeader() {},
      writeHead(code) { this.statusCode = code },
      end(chunk) { text = chunk === undefined ? '' : String(chunk) },
    }
    await handler(req, res)
    return { status: res.statusCode, json: text ? JSON.parse(text) : {} }
  }

  try {
    mod.apply({
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') serverCleanups.push(d)
      },
      inject: (deps, cb) => {
        const name = deps[0]
        if (name === 'tools') cb({ effect: (fn) => void fn(), tools: { register: (def) => { tools[def.name] = def; return () => {} } } })
        if (name === 'webServer') cb({ effect: (fn) => void fn(), webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } } })
        if (name === 'systemPrompt') {
          cb({
            effect: (fn) => void fn(),
            systemPrompt: {
              section: (s) => { if (s.name === 'immersive-companion.panel') section = s; return () => {} },
              context: (c) => { liveContext = c; return () => {} },
            },
          })
        }
        if (name === 'workspaceRegistry') {
          cb({
            workspaceRegistry: {
              list: () => [ws],
              get: (id) => (id === ws.id ? ws : undefined),
              resolveByPath: async (p) => (p === ws.path ? ws : undefined),
            },
          })
        }
        if (name === 'sessions') {
          cb({
            sessions: { get: (id) => sessionsMap.get(id), values: () => sessionsMap.values() },
            on: (eventName, fn) => { if (listeners[eventName]) listeners[eventName].push(fn) },
          })
        }
      },
    })

    const emit = (sessionObj, ev) => {
      for (const fn of listeners['session/event']) fn(sessionObj, ev)
    }

    // Seed custom presentation & unrelated project asset on project board
    const projSeed = await tools.immersive_state.execute(
      {
        op: 'batch',
        scope: 'project',
        opId: 'seed-proj-1',
        ops: [
          { op: 'set', key: '_title', type: 'text', label: '标题', value: '项目总看板' },
          { op: 'set', key: 'other_sub', type: 'number', label: '其他子项', value: 40 },
        ],
      },
      { agent: { id: sid, session: { id: sid, header: mainHeader } }, callId: 'c-seed' },
    )
    assert.equal(projSeed.ok, true)
    assertLosslessJson(projSeed, 'projSeed')

    // User switches top-bar view to read-only REVERIE (global)
    const bindGlobal = await callLocalRoute(routes['/plugins/immersive-companion/binding'], 'PUT', {
      sessionId: sid,
      mode: 'global',
    })
    assert.equal(bindGlobal.status, 200)
    assert.equal(bindGlobal.json.scope, 'global')

    // 1. Option A: default scope='auto' batch updates BOTH session & project even while viewing REVERIE
    const batchRes = await tools.immersive_state.execute(
      {
        op: 'batch',
        opId: 'batch-dual-1',
        ops: [
          { op: 'set', key: '_title', type: 'text', label: '标题', value: '临时会话标题' },
          { op: 'set', key: 'phase1_progress', type: 'progress', label: '第一阶段进度', value: { current: 6, total: 6, correct: 0 } },
          { op: 'set', key: 'phase1_todos', type: 'set', label: '第一阶段清单', value: ['[x] 解包资源', '[x] 搭建框架', '[x] 公式排版'] },
          { op: 'set', key: 'phase1_focus', type: 'text', label: '当前焦点', value: '第一阶段全部完成' },
        ],
      },
      { agent: { id: sid, session: { id: sid, header: mainHeader } }, callId: 'c-batch-1' },
    )
    assert.equal(batchRes.ok, true)
    assert.equal(batchRes.syncedLedgers.length, 2)
    assertLosslessJson(batchRes, 'batchRes')

    // Idempotent replay with same opId returns replayed:true without mutating
    const replayRes = await tools.immersive_state.execute(
      {
        op: 'batch',
        opId: 'batch-dual-1',
        ops: [
          { op: 'set', key: '_title', type: 'text', label: '标题', value: '临时会话标题' },
          { op: 'set', key: 'phase1_progress', type: 'progress', label: '第一阶段进度', value: { current: 6, total: 6, correct: 0 } },
          { op: 'set', key: 'phase1_todos', type: 'set', label: '第一阶段清单', value: ['[x] 解包资源', '[x] 搭建框架', '[x] 公式排版'] },
          { op: 'set', key: 'phase1_focus', type: 'text', label: '当前焦点', value: '第一阶段全部完成' },
        ],
      },
      { agent: { id: sid, session: { id: sid, header: mainHeader } }, callId: 'c-batch-1' },
    )
    assert.equal(replayRes.ok, true)
    assert.equal(replayRes.replayed, true)
    assertLosslessJson(replayRes, 'replayRes')

    // Read both boards back losslessly: project kept _title='项目总看板' and other_sub=40!
    const bothRead = await tools.immersive_read.execute(
      { scope: 'both', history: 5 },
      { agent: { id: sid, session: { id: sid, header: mainHeader } }, callId: 'c-read-both' },
    )
    assert.equal(bothRead.ok, true)
    assertLosslessJson(bothRead, 'bothRead')
    assert.equal(bothRead.assets._title.value, '临时会话标题')
    assert.equal(bothRead.projectSnapshot.assets._title.value, '项目总看板', 'auto sync must preserve existing project _title')
    assert.equal(bothRead.projectSnapshot.assets.other_sub.value, 40, 'auto sync must preserve unrelated project keys')
    assert.deepEqual(bothRead.projectSnapshot.assets.phase1_progress.value, { current: 6, total: 6, correct: 0 })

    // Subagent write with scope='auto' updates session only (never project); explicit scope='project' is rejected losslessly
    const subAuto = await tools.immersive_state.execute(
      { op: 'set', key: 'sub_note', type: 'text', label: '子任务', value: 'ok', opId: 'sub-auto-1' },
      { agent: { id: subSid, session: { id: subSid, header: subHeader } }, callId: 'c-sub-1' },
    )
    assert.equal(subAuto.ok, true)
    assert.equal(subAuto.syncedLedgers.length, 1)
    assert.equal(subAuto.syncedLedgers[0].scope, 'session')
    assertLosslessJson(subAuto, 'subAuto')

    const subProjErr = await tools.immersive_state.execute(
      { op: 'set', scope: 'project', key: 'sub_bad', type: 'text', label: '非法', value: 'x', opId: 'sub-proj-1' },
      { agent: { id: subSid, session: { id: subSid, header: subHeader } }, callId: 'c-sub-2' },
    )
    assert.equal(subProjErr.ok, false)
    assert.equal(subProjErr.error, 'subagent-forbidden')
    assertLosslessJson(subProjErr, 'subProjErr')

    const inboxRes = await tools.immersive_inbox.execute({}, { agent: { id: sid } })
    assert.equal(inboxRes.ok, true)
    assertLosslessJson(inboxRes, 'inboxRes')

    // 2. Native DSH team/task & goal/change events auto-sync live into BOTH session & project boards
    await new Promise((r) => setTimeout(r, 15))
    const sessionObj = sessionsMap.get(sid)
    emit(sessionObj, {
      seq: 101,
      type: 'team/task',
      data: { teamId: sid, task: { id: 'task-1', revision: 1, subject: 'M1 交互运行时', status: 'in_progress' } },
    })
    emit(sessionObj, {
      seq: 102,
      type: 'team/task',
      data: { teamId: sid, task: { id: 'task-2', revision: 1, subject: 'M2 流式增量解析', status: 'completed' } },
    })
    emit(sessionObj, {
      seq: 103,
      type: 'team/task',
      data: { teamId: sid, task: { id: 'task-3', revision: 1, subject: 'M3 沙箱安全兜底', status: 'pending' } },
    })
    emit(sessionObj, {
      seq: 104,
      type: 'goal/change',
      data: { operation: 'create', goal: { id: 'goal-1', revision: 1, objective: '完成第二阶段交互运行时与流式解析' } },
    })
    // Subagent team/task must be ignored
    emit(sessionsMap.get(subSid), {
      seq: 201,
      type: 'team/task',
      data: { teamId: subSid, task: { id: 'sub-t1', revision: 1, subject: '不应同步', status: 'completed' } },
    })

    const afterNative = await tools.immersive_read.execute(
      { scope: 'both' },
      { agent: { id: sid, session: { id: sid, header: mainHeader } }, callId: 'c-read-native' },
    )
    assertLosslessJson(afterNative, 'afterNative')
    assert.deepEqual(afterNative.assets.dsh_live_progress.value, { current: 1, total: 3, correct: 0 })
    assert.deepEqual(afterNative.projectSnapshot.assets.dsh_live_progress.value, { current: 1, total: 3, correct: 0 })
    assert.equal(afterNative.assets.dsh_live_tasks.value.length, 3)
    assert.equal(afterNative.assets.dsh_live_goal.value, '完成第二阶段交互运行时与流式解析')
    assert.equal(afterNative.projectSnapshot.assets.other_sub.value, 40, 'native auto-sync stays non-destructive')

    // System prompt & live context inject anti-duplication notice + dual digests
    const promptTxt = section.text({ scope: { id: sid }, agent: { id: sid, session: { id: sid, header: mainHeader } } })
    const liveTxt = liveContext.text({ scope: { id: sid }, agent: { id: sid, session: { id: sid, header: mainHeader } } })
    assert.ok(promptTxt.includes('phase1_progress (progress 6/6 [已完成])'))
    assert.ok(promptTxt.includes('DSH native task sync active'))
    assert.ok(liveTxt.includes('DSH team_task 已自动实时同步（当前 1/3）'))

    // autoSyncNativeTasks: false pauses native sync
    const pausedPut = await callLocalRoute(routes['/plugins/immersive-companion/settings'], 'PUT', { autoSyncNativeTasks: false })
    assert.equal(pausedPut.status, 200)
    assert.equal(pausedPut.json.settings.autoSyncNativeTasks, false)
    emit(sessionObj, {
      seq: 105,
      type: 'team/task',
      data: { teamId: sid, task: { id: 'task-3', revision: 2, subject: 'M3 沙箱安全兜底', status: 'completed' } },
    })
    const pausedRead = await tools.immersive_read.execute(
      { scope: 'session' },
      { agent: { id: sid, session: { id: sid, header: mainHeader } }, callId: 'c-read-paused' },
    )
    assert.deepEqual(pausedRead.assets.dsh_live_progress.value, { current: 1, total: 3, correct: 0 })

    // 3. 3-Layer Anti-Duplication & Collapsible "Previous Completed Phase" Archive
    const viewAssets = {
      ...afterNative.assets,
      // Duplicate manual list overlapping M1/M2/M3 should be suppressed by Layer 3A
      dup_todos: {
        key: 'dup_todos',
        type: 'set',
        label: '重复清单',
        value: ['M1 交互运行时实现', 'M2 流式解析器', 'M3 沙箱兜底'],
        updated: new Date(Date.now() + 1000).toISOString(),
      },
    }
    const zhView = buildProgram({ revision: 12, assets: viewAssets }, { locale: 'zh', theme: 'light' })
    assert.ok(zhView.includes('"1 / 3"'), 'active live wave takes over primary progress')
    assert.equal(zhView.includes('"6 / 6"'), false, 'old completed 6/6 no longer hogs primary KPI')
    assert.equal(zhView.includes('重复清单'), false, 'overlapping manual task list suppressed')
    assert.ok(zhView.includes('上一阶段已完成'), 'previous completed phase folded cleanly')
    assert.ok(zhView.includes('$prevPhaseOpen = false'))
    assert.ok(zhView.includes('@Set($prevPhaseOpen, !$prevPhaseOpen)'))
    assert.ok(zhView.includes('ListItem("解包资源", null, "status:done")'))
    const zhParsed = openuiParser.parse(zhView)
    assert.equal((zhParsed.meta?.errors ?? []).length, 0, 'zh archived phase program parses with zero OpenUI errors')

    const renderedHtml = renderToStaticMarkup(
      React.createElement(Renderer, { response: zhView, library: libraryMod.library, isStreaming: false }),
    )
    assert.ok(renderedHtml.includes('上一阶段已完成'), 'Renderer mounts collapsible previous phase cleanly')
    assert.ok(renderedHtml.includes('1 / 3'))
    assert.ok(renderedHtml.includes('M1 交互运行时'), 'active live checklist visible directly without unnecessary tab split')

    // Runtime toggle verification for @Set($prevPhaseOpen, !$prevPhaseOpen)
    const runtimeParser = createParser(libraryMod.library.toJSONSchema())
    const rtParsed = runtimeParser.parse(zhView)
    assert.equal((rtParsed.meta?.errors ?? []).length, 0)
    const store = createStore()
    store.initialize(rtParsed.stateDeclarations ?? {}, {})
    const evalState = () => {
      const ctx = { getState: (n) => store.get(n), getQuery: () => void 0, getMutation: () => void 0, getTool: () => void 0 }
      const evalCtx = { ctx, library: libraryMod.library, store, errors: [] }
      return { evalCtx, tree: evaluateRoot(rtParsed, evalCtx) }
    }
    const findNode = (node, pred) => {
      if (!node || typeof node !== 'object') return null
      if (pred(node)) return node
      for (const propKey of ['children', 'items']) {
        const kids = node.props && node.props[propKey]
        if (Array.isArray(kids)) {
          for (const k of kids) {
            const hit = findNode(k, pred)
            if (hit) return hit
          }
        }
      }
      return null
    }
    const step1 = evalState()
    assert.equal(step1.evalCtx.errors.length, 0)
    assert.equal(store.get('$prevPhaseOpen'), false)
    assert.ok(findNode(step1.tree, (n) => n.typeName === 'Caption' && n.props?.text === '展开 ▾'))
    assert.equal(findNode(step1.tree, (n) => n.typeName === 'ListItem' && n.props?.title === '解包资源'), null)
    const toggleNode = findNode(step1.tree, (n) => n.typeName === 'Pressable' && n.props?.action?.steps?.[0]?.target === '$prevPhaseOpen')
    assert.ok(toggleNode, 'Pressable with @Set($prevPhaseOpen, ...) exists')
    const setStep = toggleNode.props.action.steps[0]
    store.set(setStep.target, evaluate(setStep.valueAST, step1.evalCtx.ctx))
    assert.equal(store.get('$prevPhaseOpen'), true)
    const step2 = evalState()
    assert.equal(step2.evalCtx.errors.length, 0)
    assert.ok(findNode(step2.tree, (n) => n.typeName === 'Caption' && n.props?.text === '收起 ▴'))
    assert.ok(findNode(step2.tree, (n) => n.typeName === 'ListItem' && n.props?.title === '解包资源'))

    const enView = buildProgram({ revision: 12, assets: viewAssets }, { locale: 'en', theme: 'dark' })
    assert.ok(enView.includes('Previous phase done'))
    assert.ok(enView.includes('(6 / 6)'))
    assert.ok(enView.includes('Live Tasks'))
    assert.equal(enView.includes('当前任务进度'), false)
    assert.equal((openuiParser.parse(enView).meta?.errors ?? []).length, 0, 'en archived phase program parses cleanly')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('REVERIE-9: 5-item REVERIE board never duplicates sections and 1-section board omits duplicate overview bullets', () => {
  // Exact live screenshot scenario: User preferences empty -> 5 visible items (memory_summary + 3 mem_* + memory_stats)
  const fiveItemAssets = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    updateMemories: true,
    label: 'REVERIE 记忆板',
    summaryText: 'User Profile：用户使用中文 | General Tips：运行前先检查状态',
    sections: [
      { id: 'sec_1', title: 'User Profile', items: ['用户使用中文'] },
      { id: 'sec_2', title: 'General Tips', items: ['运行前先检查状态'] },
      { id: 'sec_3', title: "What's in Memory", items: ['12/25 · 完成阶段收尾'] },
    ],
    stats: { total: 16, rollouts: 4, lastConsolidatedAt: new Date().toISOString() },
    scopeName: 'res',
  })
  const prog5 = buildProgram({ revision: 5, assets: fiveItemAssets }, { locale: 'zh', readOnly: true })
  assert.ok(prog5.includes('SegmentedControl($tab,'), '5-item REVERIE board must tab into 概览 | 清单')
  assert.equal((openuiParser.parse(prog5).meta?.errors ?? []).length, 0)

  // Single mem_* section (3 visible items total) -> NOT tabbed, and must NOT duplicate section bullets in overview
  const threeItemAssets = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    updateMemories: true,
    label: 'REVERIE 记忆板',
    summaryText: 'User Profile：仅一条画像',
    sections: [
      { id: 'sec_1', title: 'User Profile', items: ['仅一条画像'] },
    ],
    stats: { total: 1, rollouts: 1 },
  })
  const prog3 = buildProgram({ revision: 3, assets: threeItemAssets }, { locale: 'zh', readOnly: true })
  assert.equal(prog3.includes('SegmentedControl($tab,'), false)
  const occurrences = prog3.split('仅一条画像').length - 1
  assert.equal(occurrences, 1, 'single section bullet must render exactly once, got ' + occurrences)
  assert.equal((openuiParser.parse(prog3).meta?.errors ?? []).length, 0)

  // English mode with scopeName & crossProjectItems -> zero CJK leakage
  const enAssets = projectMemorySnapshotToAssets({
    enabled: true,
    useMemories: true,
    updateMemories: true,
    label: 'REVERIE 记忆板',
    summaryText: 'User Profile：English note',
    sections: [
      { id: 'sec_1', title: 'User Profile', items: ['English note'] },
    ],
    crossProjectItems: ['beta (12/24): batch pipeline'],
    scopeName: 'alpha',
    stats: { total: 2, rollouts: 1, lastConsolidatedAt: new Date().toISOString() },
  })
  const enProg = buildProgram({ revision: 2, assets: enAssets }, { locale: 'en', readOnly: true })
  assert.equal(/[\u4e00-\u9fff]/.test(enProg), false, 'English board must emit zero CJK chars: ' + enProg)
  assert.ok(enProg.includes('Project · alpha'))
  assert.ok(enProg.includes('Cross-Project Profile'))
  assert.ok(enProg.includes('SegmentedControl($tab,'))
  assert.equal((openuiParser.parse(enProg).meta?.errors ?? []).length, 0)
})
