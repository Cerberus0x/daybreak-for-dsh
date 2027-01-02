/**
 * Host capability diagnostics & built-in visual-replies detector.
 *
 * Key design rule (verified on DSH Go v2.4.0):
 *   Only `panel.view(scope, caps)` receives full negotiated `caps`
 *   (`{ protocol, app, locale, surfaces, components, features }`).
 *   `data(scope, emit, ctxInfo)` only receives `{ protocol: 1, locale }`.
 *   Therefore `recordHostCaps` ignores partial payloads lacking surfaces/
 *   components/features/app so real host telemetry is never overwritten.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const CAPABILITY_STATES = Object.freeze([
  'available',
  'attempted',
  'succeeded',
  'failed',
  'not_tested',
])

const VISUAL_REPLIES_HEADING_RE = /^##\s*(可视化回复（dsh-ui）|Visual replies \(dsh-ui\))/m
const MAX_AGENTS_READ_BYTES = 256 * 1024
const DETECT_CACHE_TTL_MS = 5000
const V2_MARKER_COMPONENTS = ['form', 'toggle', 'segmented', 'stepper', 'select']

function isEnglishLocale(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en')
}

/**
 * Read-only detection of DSH Go's built-in visual-replies section in `$DSH_HOME/AGENTS.md`.
 */
export function detectBuiltInVisualReplies({ dshHome = '' } = {}) {
  const home = typeof dshHome === 'string' ? dshHome.trim() : ''
  if (!home) {
    return { detected: false, heading: '', checked: false }
  }
  const filePath = join(home, 'AGENTS.md')
  let fd = null
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return { detected: false, heading: '', checked: false }
    const toRead = Math.min(Math.max(0, st.size), MAX_AGENTS_READ_BYTES)
    if (toRead === 0) return { detected: false, heading: '', checked: true }
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(toRead)
    const bytesRead = readSync(fd, buf, 0, toRead, 0)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const match = VISUAL_REPLIES_HEADING_RE.exec(text)
    if (!match) return { detected: false, heading: '', checked: true }
    return { detected: true, heading: match[1] || '', checked: true }
  } catch {
    return { detected: false, heading: '', checked: false }
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function smartUiModeLabel(mode, isEn) {
  if (mode === 'coexist') return isEn ? 'Coexist' : '与自带共存'
  if (mode === 'companion_only') return isEn ? 'Board only' : '仅用伴生板'
  return isEn ? 'Full' : '完整呈现'
}

function reverieStatusLabel(reverieHealth, isEn) {
  if (!reverieHealth || typeof reverieHealth !== 'object') {
    return isEn ? 'Not tested' : '暂未测试'
  }
  if (reverieHealth.status === 'disabled') return isEn ? 'Disabled' : '已关闭'
  if (reverieHealth.status === 'healthy') return isEn ? 'Ready' : '已就绪'
  if (reverieHealth.status === 'degraded') return isEn ? 'Check settings' : '需要检查设置'
  return isEn ? 'Not tested' : '暂未测试'
}

function isRealAppVersion(v) {
  return typeof v === 'string' && v.trim().length > 0 && v.trim() !== '0.0.0'
}

/**
 * Tracks negotiated host capabilities and runtime outcome states across a server lifecycle.
 */
export function createHostDiagnosticsTracker({ dshHome = '', now = () => Date.now() } = {}) {
  let hostCaps = null // { app, bridgeVersion, locale, surfaces, components, features, capturedAt }
  let cachedVisual = null // { checkedAt, dshHome, result }
  const listeners = new Set()
  let lastFingerprint = ''

  function notify() {
    for (const fn of listeners) {
      try {
        fn()
      } catch {
        /* isolate listener errors */
      }
    }
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {}
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  }

  const capabilities = {
    v2Views: 'not_tested',
    collapsible: 'not_tested',
    panels: 'not_tested',
    composerStrip: 'not_tested',
    messageActions: 'not_tested',
    canvas: 'not_tested',
    openParams: 'not_tested',
    reverie: 'not_tested',
  }

  function setIfBetter(key, nextState) {
    if (!Object.prototype.hasOwnProperty.call(capabilities, key)) return
    if (!CAPABILITY_STATES.includes(nextState)) return
    if (nextState === 'not_tested') return
    const cur = capabilities[key]
    if (nextState === 'available' && (cur === 'succeeded' || cur === 'failed' || cur === 'attempted')) {
      return
    }
    capabilities[key] = nextState
  }

  function readVisualRepliesCached() {
    const t = now()
    if (
      cachedVisual &&
      cachedVisual.dshHome === dshHome &&
      t - cachedVisual.checkedAt < DETECT_CACHE_TTL_MS
    ) {
      return cachedVisual.result
    }
    const result = detectBuiltInVisualReplies({ dshHome })
    cachedVisual = { checkedAt: t, dshHome, result }
    return result
  }

  function recordHostCaps(caps, { bridgeVersion = '' } = {}) {
    if (!caps || typeof caps !== 'object') return false
    const hasApp = isRealAppVersion(caps.app)
    const hasSurfaces = Array.isArray(caps.surfaces)
    const hasComponents = Array.isArray(caps.components)
    const hasFeatures = Array.isArray(caps.features)
    // Ignore partial ctxInfo objects passed to data(scope, emit, { protocol, locale }).
    if (!hasApp && !hasSurfaces && !hasComponents && !hasFeatures) {
      return false
    }

    const appChanged = Boolean(hasApp && hostCaps?.app && caps.app.trim() !== hostCaps.app)
    if (appChanged) {
      hostCaps = null
      for (const k of Object.keys(capabilities)) {
        capabilities[k] = 'not_tested'
      }
    }

    const surfaces = hasSurfaces && (caps.surfaces.length > 0 || !hostCaps?.surfaces?.length)
      ? caps.surfaces.map((s) => String(s))
      : (hostCaps?.surfaces || [])
    const components = hasComponents && (caps.components.length > 0 || !hostCaps?.components?.length)
      ? caps.components.map((c) => String(c))
      : (hostCaps?.components || [])
    const features = hasFeatures && (caps.features.length > 0 || !hostCaps?.features?.length)
      ? caps.features.map((f) => String(f))
      : (hostCaps?.features || [])
    const app = hasApp ? caps.app.trim() : (hostCaps?.app || '')
    const bridge = typeof bridgeVersion === 'string' && bridgeVersion.trim().length > 0
      ? bridgeVersion.trim()
      : (hostCaps?.bridgeVersion || '')
    const locale = typeof caps.locale === 'string' && caps.locale.trim().length > 0
      ? caps.locale.trim()
      : (hostCaps?.locale || '')

    hostCaps = {
      app,
      bridgeVersion: bridge,
      locale,
      surfaces,
      components,
      features,
      capturedAt: now(),
    }

    const hasAllV2 = V2_MARKER_COMPONENTS.every((c) => components.includes(c))
    setIfBetter('v2Views', hasAllV2 ? 'available' : 'not_tested')
    setIfBetter('collapsible', components.includes('collapsible') ? 'available' : 'not_tested')
    setIfBetter('panels', surfaces.includes('panels') ? 'available' : 'not_tested')
    setIfBetter('composerStrip', surfaces.includes('composer.strip') ? 'available' : 'not_tested')
    setIfBetter('messageActions', surfaces.includes('message.actions') ? 'available' : 'not_tested')
    setIfBetter('canvas', features.includes('canvas') ? 'available' : 'not_tested')
    setIfBetter('openParams', features.includes('open-params') ? 'available' : 'not_tested')

    const nextFingerprint = JSON.stringify({
      app: hostCaps.app,
      bridgeVersion: hostCaps.bridgeVersion,
      locale: hostCaps.locale,
      surfaces: hostCaps.surfaces,
      components: hostCaps.components,
      features: hostCaps.features,
    })
    if (nextFingerprint !== lastFingerprint) {
      lastFingerprint = nextFingerprint
      notify()
    }
    return true
  }

  function recordAttempt(capabilityKey, outcome) {
    if (!Object.prototype.hasOwnProperty.call(capabilities, capabilityKey)) return
    if (outcome !== 'attempted' && outcome !== 'succeeded' && outcome !== 'failed') return
    capabilities[capabilityKey] = outcome
  }

  function getSnapshot({ locale = 'zh-CN', reverieHealth = null, smartUiMode = 'full' } = {}) {
    const isEn = isEnglishLocale(locale)
    const visual = readVisualRepliesCached()
    const hasCaps = Boolean(hostCaps)
    const surfacesCount = hostCaps ? hostCaps.surfaces.length : 0
    const componentsCount = hostCaps ? hostCaps.components.length : 0
    const features = hostCaps ? [...hostCaps.features] : []
    const hostApp = hostCaps?.app || ''
    const bridgeVersion = hostCaps?.bridgeVersion || ''

    const hostVersionValue = hostApp
      ? (bridgeVersion
          ? (isEn ? `${hostApp} (bridge ${bridgeVersion})` : `${hostApp}（桥接 ${bridgeVersion}）`)
          : hostApp)
      : bridgeVersion
        ? (isEn ? `DSH Go (bridge ${bridgeVersion})` : `DSH Go（桥接 ${bridgeVersion}）`)
        : (isEn ? 'Desktop or Web host' : '桌面或网页端')

    const panelSupportValue = hasCaps
      ? (isEn
          ? `Ready (${surfacesCount} surfaces / ${componentsCount} components)`
          : `已就绪（${surfacesCount} 入口 / ${componentsCount} 组件）`)
      : (isEn ? 'Not tested' : '暂未测试')

    const visualRepliesValue = visual.detected
      ? (isEn ? 'Active' : '已开启')
      : (isEn ? 'Not detected' : '未检测到')

    const canvasValue = !hasCaps
      ? (isEn ? 'Not tested' : '暂未测试')
      : features.includes('canvas')
        ? (isEn ? 'Advertised by host (native panel active)' : '宿主已声明（当前使用原生面板）')
        : (isEn ? 'Not advertised' : '宿主未声明')

    const effectiveReverie = reverieHealth || (
      capabilities.reverie === 'succeeded'
        ? { status: 'healthy' }
        : capabilities.reverie === 'failed'
          ? { status: 'degraded' }
          : null
    )

    const effectiveCaps = { ...capabilities }
    if (effectiveReverie?.status === 'healthy') {
      effectiveCaps.reverie = 'succeeded'
    } else if (effectiveReverie?.status === 'degraded') {
      effectiveCaps.reverie = 'failed'
    } else if (effectiveReverie?.status === 'disabled') {
      effectiveCaps.reverie = effectiveReverie.available === false ? 'failed' : 'available'
    }

    const diagnosticItems = [
      { label: isEn ? 'Host version' : '宿主版本', value: hostVersionValue },
      { label: isEn ? 'Native panel support' : '原生面板能力', value: panelSupportValue },
      { label: isEn ? 'Built-in visual replies' : '宿主自带可视化回复', value: visualRepliesValue },
      { label: isEn ? 'Card coexistence mode' : '卡片共存策略', value: smartUiModeLabel(smartUiMode, isEn) },
      { label: isEn ? 'Interactive canvas' : '交互画布能力', value: canvasValue },
      { label: isEn ? 'REVERIE memory engine' : 'REVERIE 记忆引擎', value: reverieStatusLabel(effectiveReverie, isEn) },
    ]

    return {
      hostApp,
      bridgeVersion,
      locale: hostCaps?.locale || '',
      surfacesCount,
      componentsCount,
      features,
      visualRepliesDetected: visual.detected,
      smartUiMode,
      capabilities: effectiveCaps,
      diagnosticItems,
    }
  }

  return {
    recordHostCaps,
    recordAttempt,
    subscribe,
    getSnapshot,
  }
}
