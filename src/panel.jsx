/**
 * The panel: a floating ledger view attached to the active conversation's
 * bound ledger (isolated session, workspace-shared project, or global).
 *
 * It renders through the same Renderer the transcript uses — imported here
 * rather than fetched from a service, because both surfaces ship in one
 * plugin. Zero second UI library, zero fallback renderer.
 */
import { createElement as h, useState, useEffect, useLayoutEffect, useRef, Component } from 'react'
import { Renderer } from '@openuidev/react-lang'
import { library } from './vendor/openui/library'
import { autoFixProgram } from './lint'
import { buildProgram } from './view'
import { createDshDesktopBridge } from './runtime/host-bridge'
import { getLocale, localizeMemoryLabel, t, useLocale } from './i18n'
import { MotionGrow, UISkeleton } from './motion'

const STATE_ROUTE = '/plugins/immersive-companion/state'
const INTENT_ROUTE = '/plugins/immersive-companion/intent'
const BINDING_ROUTE = '/plugins/immersive-companion/binding'
const SETTLE_ROUTE = '/plugins/immersive-companion/settle'
const BUILD_ROUTE = '/plugins/immersive-companion/build'
const SETTINGS_ROUTE = '/plugins/immersive-companion/settings'
const MEMORY_CONSOLIDATE_ROUTE = '/plugins/immersive-companion/memory/consolidate'
const MEMORY_UPGRADE_CONSENT_ROUTE = '/plugins/immersive-companion/memory/upgrade-consent'
const POLL_OPEN_MS = 3000
const POLL_CLOSED_MS = 15000
const POS_STORAGE_KEY = 'dsh-ic-panel-pos-v1'
const SNAP_THRESHOLD = 28
const EDGE_MARGIN = 10
const TOP_SAFE_INSET = 88

const TONE_ACCENTS = {
  neutral: '#7C9DFF',
  info: '#7C9DFF',
  emerald: '#5BCF9C',
  success: '#5BCF9C',
  amber: '#F0B84F',
  warning: '#F0B84F',
  pink: '#F28CC0',
  purple: '#B49CFF',
  danger: '#FF7D74',
}

const TONE_ACCENTS_LIGHT = {
  neutral: '#3E63DD',
  info: '#3E63DD',
  emerald: '#12805C',
  success: '#12805C',
  amber: '#AD6800',
  warning: '#AD6800',
  pink: '#C23B7D',
  purple: '#6E56CF',
  danger: '#CD2B31',
}

function readIsDarkTheme() {
  if (typeof document === 'undefined' || !document.body) return true
  return document.body.hasAttribute('data-ds-dark-theme')
}

function useIsDarkTheme() {
  const [isDark, setIsDark] = useState(() => readIsDarkTheme())
  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) return undefined
    setIsDark(readIsDarkTheme())
    if (typeof MutationObserver !== 'function') return undefined
    const observer = new MutationObserver(() => {
      setIsDark(readIsDarkTheme())
    })
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => observer.disconnect()
  }, [])
  return isDark
}

function viewportSize() {
  if (typeof window === 'undefined') return { vw: 1280, vh: 800 }
  return { vw: window.innerWidth || 1280, vh: window.innerHeight || 800 }
}

function defaultPos() {
  const { vw, vh } = viewportSize()
  return { dock: 'right', x: Math.max(0, vw - 48), y: Math.max(72, vh - 220) }
}

function loadSavedPos() {
  try {
    if (typeof localStorage === 'undefined') return defaultPos()
    const raw = localStorage.getItem(POS_STORAGE_KEY)
    if (!raw) return defaultPos()
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.x === 'number' &&
      typeof parsed.y === 'number' &&
      ['right', 'left', 'bottom', 'float'].includes(parsed.dock)
    ) {
      return parsed
    }
  } catch {
    /* ignore storage errors */
  }
  return defaultPos()
}

function savePos(pos) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(POS_STORAGE_KEY, JSON.stringify(pos))
  } catch {
    /* ignore storage errors */
  }
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val))
}

function clampRect(x, y, w, h, dock) {
  const { vw, vh } = viewportSize()
  const maxX = Math.max(0, vw - w)
  const maxY = Math.max(0, vh - h)
  const padX = Math.min(EDGE_MARGIN, maxX)
  const padY = Math.min(EDGE_MARGIN, maxY)
  const minTop = Math.min(TOP_SAFE_INSET, maxY)
  const safeTopMin = Math.max(minTop, padY)
  const safeTopMax = Math.max(safeTopMin, maxY - padY)

  if (dock === 'left') return { left: 0, top: clamp(y, safeTopMin, safeTopMax) }
  if (dock === 'right') return { left: maxX, top: clamp(y, safeTopMin, safeTopMax) }
  if (dock === 'bottom') return { left: clamp(x, padX, Math.max(padX, maxX - padX)), top: maxY }
  return {
    left: clamp(x, padX, Math.max(padX, maxX - padX)),
    top: clamp(y, safeTopMin, safeTopMax),
  }
}

function detectSnap(left, top, w, h) {
  const { vw, vh } = viewportSize()
  const dists = [
    ['left', Math.max(0, left)],
    ['right', Math.max(0, vw - (left + w))],
    ['bottom', Math.max(0, vh - (top + h))],
  ]
  dists.sort((a, b) => a[1] - b[1])
  return dists[0][1] <= SNAP_THRESHOLD ? dists[0][0] : 'float'
}

function dockLabel(dock, locale = getLocale()) {
  if (dock === 'left') return t('panel.dock.left', undefined, locale)
  if (dock === 'right') return t('panel.dock.right', undefined, locale)
  if (dock === 'bottom') return t('panel.dock.bottom', undefined, locale)
  return t('panel.dock.float', undefined, locale)
}

function deriveShellMeta(assets, isDark = true, locale = getLocale()) {
  const all = assets && typeof assets === 'object' ? assets : {}
  const toneRaw = all._tone && typeof all._tone.value === 'string' ? all._tone.value.trim().toLowerCase() : ''
  const palette = isDark ? TONE_ACCENTS : TONE_ACCENTS_LIGHT
  const accent = palette[toneRaw] || palette.info

  const coverRaw = all._cover && typeof all._cover.value === 'string' ? all._cover.value.trim() : ''
  const coverUrl = /^(https?:\/\/|\/|data:image\/)/i.test(coverRaw) ? coverRaw : ''

  const visible = Object.keys(all)
    .filter((k) => k.charAt(0) !== '_')
    .map((k) => all[k])

  const allProgs = visible.filter((a) => a && a.type === 'progress' && a.value)
  const prog = allProgs.length > 0
    ? allProgs.slice().sort((a, b) => {
        const aTot = Number(a.value.total) || 0
        const bTot = Number(b.value.total) || 0
        const aDone = aTot > 0 && (Number(a.value.current) || 0) >= aTot ? 1 : 0
        const bDone = bTot > 0 && (Number(b.value.current) || 0) >= bTot ? 1 : 0
        if (aDone !== bDone) return aDone - bDone
        const aLive = a.key === 'dsh_live_progress' ? 1 : 0
        const bLive = b.key === 'dsh_live_progress' ? 1 : 0
        if (aLive !== bLive) return bLive - aLive
        const aMs = Date.parse(a.updated || '') || 0
        const bMs = Date.parse(b.updated || '') || 0
        return bMs - aMs
      })[0]
    : null
  const num = visible.find((a) => a && a.type === 'number' && typeof a.max === 'number' && a.max > 0)

  let shortVal = visible.length > 0 ? t('panel.sentinel.items', { count: visible.length }, locale) : '—'
  let pct = visible.length > 0 ? 100 : 0

  if (prog && prog.value) {
    const cur = Number(prog.value.current) || 0
    const tot = Number(prog.value.total) > 0 ? Number(prog.value.total) : 1
    shortVal = cur + '/' + tot
    pct = Math.max(0, Math.min(100, Math.round((cur / tot) * 100)))
  } else if (num) {
    const cur = Number(num.value) || 0
    const max = Number(num.max) > 0 ? Number(num.max) : 1
    pct = Math.max(0, Math.min(100, Math.round((cur / max) * 100)))
    shortVal = max === 100 ? String(cur) : pct + '%'
  }

  return { accent, coverUrl, shortVal, pct }
}

function initialPanelState(locale = getLocale()) {
  return {
    revision: -1,
    ledgerId: '',
    scope: 'session',
    ledgerLabel: t('scope.session', undefined, locale),
    bindingVersion: 0,
    globalWriteGranted: false,
    workspace: { available: false, id: null, title: null, reason: null },
    permissions: { canWrite: true, readOnlyReason: null, lockUnderscoreKeys: false },
    memoryBoard: { enabled: true, source: 'builtin', externalConnected: false, readOnly: false },
    memoryRecentEnabled: true,
    memoryGlobalProfileEnabled: true,
    memoryScopeMode: 'project',
    pendingUpgradeConfirm: false,
    legacyUnassignedCount: 0,
    assets: {},
    program: '',
    error: null,
    meta: { accent: '#7C9DFF', coverUrl: '', shortVal: '—', pct: 0 },
  }
}

function makeSyncKey(body) {
  const canWrite = body.permissions && body.permissions.canWrite === false ? 0 : 1
  const mem = body.memoryBoard || {}
  return [
    body.ledgerId || '',
    body.bindingVersion ?? 0,
    body.revision ?? -1,
    canWrite,
    body.globalWriteGranted ? 1 : 0,
    body.ledgerLabel || '',
    body.workspace && body.workspace.available ? body.workspace.id || '1' : '0',
    mem.enabled === false ? '0' : '1',
    mem.source || 'builtin',
    body.memoryRecentEnabled === false ? '0' : '1',
    body.memoryGlobalProfileEnabled === false ? '0' : '1',
    body.memoryScopeMode || 'project',
    body.pendingUpgradeConfirm ? '1' : '0',
    Number(body.legacyUnassignedCount) || 0,
  ].join('|')
}

function humanBindingError(code, body, locale = getLocale()) {
  switch (code) {
    case 'binding-changed':
      return t('panel.err.bindingChanged', undefined, locale)
    case 'memory-board-disabled':
      return t('panel.err.memoryDisabled', undefined, locale)
    case 'no-workspace':
      return t('panel.err.noWorkspace', undefined, locale)
    case 'subagent-forbidden':
      return t('panel.err.subagentForbidden', undefined, locale)
    case 'preset-not-allowed':
      return t('panel.err.presetNotAllowed', undefined, locale)
    case 'already-settled':
      return t('panel.err.alreadySettled', undefined, locale)
    case 'scope-read-only':
      return t('panel.err.scopeReadOnly', undefined, locale)
    case 'external-memory-owned':
      return t('panel.err.externalMemoryOwned', undefined, locale)
    case 'global-read-only':
      return t('panel.err.globalReadOnly', undefined, locale)
    case 'workspace-deleted':
      return t('panel.err.workspaceDeleted', undefined, locale)
    case 'turn-unverified':
      return t('panel.err.turnUnverified', undefined, locale)
    default: {
      if (body && typeof body.hint === 'string' && body.hint.trim()) return localizeMemoryLabel(body.hint, locale)
      const reason = body && typeof body.reason === 'string' ? body.reason : ''
      if (reason === 'external-memory-owned') return t('panel.err.externalMemoryOwned', undefined, locale)
      if (reason === 'global-read-only') return t('panel.err.globalReadOnly', undefined, locale)
      if (reason === 'workspace-deleted') return t('panel.err.workspaceDeleted', undefined, locale)
      if (reason === 'turn-unverified') return t('panel.err.turnUnverified', undefined, locale)
      return t('panel.err.generic', undefined, locale)
    }
  }
}

function report(stage, detail) {
  try {
    if (typeof fetch !== 'function') return
    void fetch(INTENT_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scene: '__client__',
        intent: 'client:' + stage,
        label: String(detail === undefined ? '' : detail).slice(0, 160),
      }),
    }).catch(() => {})
  } catch {
    /* diagnostics only */
  }
}

let hostCtx = null
let pluginNav = null
let activeSessionId = null
const sessionWaiters = new Set()

function setActiveSession(next) {
  if (activeSessionId === next) return
  activeSessionId = next
  for (const notify of sessionWaiters) notify()
}

function useActiveSession() {
  const [value, setValue] = useState(activeSessionId)
  useEffect(() => {
    const notify = () => setValue(activeSessionId)
    sessionWaiters.add(notify)
    notify()
    return () => sessionWaiters.delete(notify)
  }, [])
  return value
}

function readSessionId(uiSession) {
  try {
    const current = uiSession && uiSession.adapter && uiSession.adapter.current
    if (current === undefined || current === null) return null
    const snapshot = typeof current.getSnapshot === 'function' ? current.getSnapshot() : null
    if (snapshot === null || typeof snapshot !== 'object') return null
    const candidate = snapshot.sessionId || snapshot.key || snapshot.id
    return typeof candidate === 'string' && candidate.length > 0 ? candidate : null
  } catch {
    return null
  }
}

/** A renderer that throws degrades to one line, never to a blank panel. */
class RendererBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(error) {
    return { error }
  }
  componentDidCatch(error) {
    report('renderer-threw', error && error.message)
  }
  render() {
    if (this.state.error !== null) {
      const loc = this.props.locale || getLocale()
      return h('div', { className: 'ic-warn' }, h('b', null, t('panel.warn.renderTitle', undefined, loc)),
        h('div', null, t('panel.warn.renderDesc', undefined, loc)))
    }
    return this.props.children
  }
}

/**
 * Watch the bundle we were loaded from and reload when it changes (dev mode only).
 * Production installs never poll /build; dev mode cleans up timer + fetch on dispose.
 */
let activeBuildWatcherDispose = null

function isDevReloadEnabled() {
  try {
    if (globalThis && globalThis.__DAYBREAK_DEV_RELOAD__ === true) return true
    if (typeof window !== 'undefined') {
      if (window.__DAYBREAK_DEV_RELOAD__ === true) return true
      if (
        (Object.prototype.hasOwnProperty.call(window, 'localStorage') || typeof document !== 'undefined') &&
        window.localStorage &&
        typeof window.localStorage.getItem === 'function' &&
        window.localStorage.getItem('daybreak:dev-reload') === '1'
      ) {
        return true
      }
    }
  } catch {
    /* ignore storage errors */
  }
  return false
}

function watchBuild() {
  if (!isDevReloadEnabled() || typeof fetch !== 'function') return () => {}
  let disposed = false
  let timer = null
  let ac = null
  let baseline = null
  const setTimer = typeof window !== 'undefined' && typeof window.setTimeout === 'function' ? window.setTimeout.bind(window) : setTimeout
  const clearTimer = typeof window !== 'undefined' && typeof window.clearTimeout === 'function' ? window.clearTimeout.bind(window) : clearTimeout

  const schedule = (delayMs) => {
    if (disposed) return
    if (timer !== null) clearTimer(timer)
    timer = setTimer(() => {
      timer = null
      void tick()
    }, delayMs)
  }

  const tick = async () => {
    if (disposed) return
    ac = typeof AbortController === 'function' ? new AbortController() : null
    try {
      const response = await fetch(BUILD_ROUTE, {
        cache: 'no-store',
        signal: ac ? ac.signal : undefined,
      })
      if (disposed) return
      const body = await response.json()
      if (disposed) return
      if (baseline === null) baseline = body.hash
      else if (body.hash !== baseline && body.hash !== 'unknown') {
        if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
          window.location.reload()
        }
        return
      }
    } catch {
      /* server restarting or aborted, try again next tick */
    } finally {
      ac = null
    }
    if (!disposed) schedule(4000)
  }

  schedule(1500)

  return () => {
    disposed = true
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
    if (ac) {
      try {
        ac.abort()
      } catch {
        /* ignore abort errors */
      }
      ac = null
    }
  }
}

export function Panel() {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState(() => initialPanelState())
  const [coverFailed, setCoverFailed] = useState(false)
  const [toast, setToast] = useState('')
  const [pos, setPos] = useState(() => loadSavedPos())
  const [panelBox, setPanelBox] = useState({ w: 384, h: 420 })
  const [launcherBox, setLauncherBox] = useState({ w: 40, h: 96 })
  const [dragState, setDragState] = useState(null)
  const [snapping, setSnapping] = useState(false)
  const [pulseSeq, setPulseSeq] = useState(0)
  const [liveMsg, setLiveMsg] = useState('')
  const [scopeOpen, setScopeOpen] = useState(false)
  const [scopeMenuPos, setScopeMenuPos] = useState(null)
  const [switching, setSwitching] = useState(false)
  const [scopeError, setScopeError] = useState('')

  const panelRef = useRef(null)
  const launcherRef = useRef(null)
  const scopeBtnRef = useRef(null)
  const scopeMenuRef = useRef(null)
  const dragSessionRef = useRef(null)
  const snapTimerRef = useRef(null)
  const pulseTimerRef = useRef(null)
  const lastDragEndRef = useRef(0)
  const revisionRef = useRef(-1)
  const bindingVersionRef = useRef(0)
  const syncKeyRef = useRef('')
  const reqGenRef = useRef(0)
  const pollSeqRef = useRef(0)
  const mutationGenRef = useRef(0)
  const pollAbortRef = useRef(null)
  const ledgerIdRef = useRef('')
  const mountedRef = useRef(true)
  const toastTimerRef = useRef(null)
  const pollNowRef = useRef(null)
  const session = useActiveSession()
  const sessionRef = useRef(session)
  sessionRef.current = session
  const isDark = useIsDarkTheme()
  const isDarkRef = useRef(isDark)
  isDarkRef.current = isDark
  const locale = useLocale()
  const localeRef = useRef(locale)
  localeRef.current = locale

  const abortInFlightPoll = () => {
    const ctrl = pollAbortRef.current
    if (ctrl) {
      pollAbortRef.current = null
      try {
        ctrl.abort()
      } catch {
        /* ignore abort errors */
      }
    }
  }

  const triggerSnap = () => {
    setSnapping(true)
    if (snapTimerRef.current !== null) window.clearTimeout(snapTimerRef.current)
    snapTimerRef.current = window.setTimeout(() => {
      setSnapping(false)
      snapTimerRef.current = null
    }, 320)
  }

  const triggerPulse = () => {
    setPulseSeq((n) => n + 1)
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current)
    pulseTimerRef.current = window.setTimeout(() => {
      setPulseSeq(0)
      pulseTimerRef.current = null
    }, 700)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortInFlightPoll()
      if (snapTimerRef.current !== null) window.clearTimeout(snapTimerRef.current)
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current)
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  const showToast = (msg) => {
    if (!msg) return
    setToast(msg)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(''), 2800)
  }

  const applyServerState = (body, { announceSync = true, expectedSession } = {}) => {
    if (!body || typeof body !== 'object') return false
    const activeSess = sessionRef.current
    if (activeSess === null) return false
    if (expectedSession !== undefined && expectedSession !== activeSess) return false
    if (typeof body.sourceSessionId === 'string' && body.sourceSessionId.length > 0 && body.sourceSessionId !== activeSess) {
      return false
    }

    const nextLedger = body.ledgerId || ''
    const nextBindingVer = typeof body.bindingVersion === 'number' ? body.bindingVersion : 0
    const nextRev = typeof body.revision === 'number' ? body.revision : 0

    if (revisionRef.current >= 0) {
      if (nextBindingVer < bindingVersionRef.current) return false
      if (nextLedger === ledgerIdRef.current && nextBindingVer === bindingVersionRef.current && nextRev < revisionRef.current) {
        return false
      }
    }

    const syncKey = makeSyncKey(body)
    if (syncKey === syncKeyRef.current) {
      setState((cur) => (cur.error !== null ? Object.assign({}, cur, { error: null }) : cur))
      return true
    }
    const prevRev = revisionRef.current
    const prevLedger = ledgerIdRef.current
    syncKeyRef.current = syncKey
    revisionRef.current = nextRev
    bindingVersionRef.current = nextBindingVer
    ledgerIdRef.current = nextLedger

    const assets = body.assets || {}
    const dark = isDarkRef.current
    const loc = localeRef.current
    const readOnly = Boolean(body.permissions && body.permissions.canWrite === false)
    const program = autoFixProgram(
      body.program ||
        buildProgram({ revision: nextRev, assets }, { readOnly, scope: body.scope, theme: dark ? 'dark' : 'light', locale: loc }),
    )
    const meta = deriveShellMeta(assets, dark, loc)

    setCoverFailed(false)
    setState({
      revision: nextRev,
      ledgerId: nextLedger,
      scope: body.scope || 'session',
      ledgerLabel: body.ledgerLabel || t('scope.session', undefined, loc),
      bindingVersion: nextBindingVer,
      globalWriteGranted: Boolean(body.globalWriteGranted),
      workspace: body.workspace || { available: false, id: null, title: null, reason: null },
      permissions: body.permissions || { canWrite: true, readOnlyReason: null, lockUnderscoreKeys: false },
      memoryBoard: body.memoryBoard || { enabled: true, source: 'builtin', externalConnected: false, readOnly: false },
      memoryRecentEnabled: body.memoryRecentEnabled !== false,
      memoryGlobalProfileEnabled: body.memoryGlobalProfileEnabled !== false,
      memoryScopeMode: body.memoryScopeMode || 'project',
      pendingUpgradeConfirm: Boolean(body.pendingUpgradeConfirm),
      legacyUnassignedCount: Number(body.legacyUnassignedCount) || 0,
      assets,
      program,
      error: null,
      meta,
    })

    if (announceSync && prevLedger && prevLedger === nextLedger && prevRev >= 0 && nextRev > prevRev) {
      showToast(t('panel.toast.updated', undefined, loc))
      triggerPulse()
    }
    return true
  }

  useEffect(() => {
    setState((cur) => {
      if (cur.revision < 0) return cur
      const readOnly = Boolean(cur.permissions && cur.permissions.canWrite === false)
      const program = autoFixProgram(
        buildProgram(
          { revision: cur.revision, assets: cur.assets },
          { readOnly, scope: cur.scope, theme: isDark ? 'dark' : 'light', locale },
        ),
      )
      const meta = deriveShellMeta(cur.assets, isDark, locale)
      return Object.assign({}, cur, { program, meta })
    })
  }, [isDark, locale])

  useEffect(() => {
    abortInFlightPoll()
    ++pollSeqRef.current
    ++mutationGenRef.current
    revisionRef.current = -1
    bindingVersionRef.current = 0
    syncKeyRef.current = ''
    ledgerIdRef.current = ''
    setCoverFailed(false)
    setToast('')
    setScopeOpen(false)
    setScopeMenuPos(null)
    setScopeError('')
    setSwitching(false)
    setState(initialPanelState(localeRef.current))
  }, [session])

  useEffect(() => {
    if (session === null) return undefined
    let alive = true
    let timer = null
    const targetSession = session
    const myGen = ++reqGenRef.current

    const scheduleNext = () => {
      if (!alive || myGen !== reqGenRef.current || sessionRef.current !== targetSession) return
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        void pull()
      }, open ? POLL_OPEN_MS : POLL_CLOSED_MS)
    }

    const pull = async () => {
      if (!alive || myGen !== reqGenRef.current || sessionRef.current !== targetSession) return
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
      abortInFlightPoll()
      const myPollSeq = ++pollSeqRef.current
      const myMutGen = mutationGenRef.current
      const ac = typeof AbortController === 'function' ? new AbortController() : null
      pollAbortRef.current = ac
      try {
        const response = await fetch(STATE_ROUTE + '?sessionId=' + encodeURIComponent(targetSession), {
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: ac ? ac.signal : undefined,
        })
        if (!response.ok) throw new Error(String(response.status))
        const body = await response.json()
        if (
          !alive ||
          !mountedRef.current ||
          myGen !== reqGenRef.current ||
          myPollSeq !== pollSeqRef.current ||
          myMutGen !== mutationGenRef.current ||
          sessionRef.current !== targetSession ||
          (ac && ac.signal.aborted)
        ) {
          return
        }
        applyServerState(body, { announceSync: true, expectedSession: targetSession })
      } catch (err) {
        const wasAborted = Boolean((ac && ac.signal.aborted) || (err && err.name === 'AbortError'))
        if (
          !wasAborted &&
          alive &&
          mountedRef.current &&
          myGen === reqGenRef.current &&
          myPollSeq === pollSeqRef.current &&
          sessionRef.current === targetSession
        ) {
          setState((current) => Object.assign({}, current, { error: 'state unavailable' }))
        }
      } finally {
        if (pollAbortRef.current === ac) pollAbortRef.current = null
        scheduleNext()
      }
    }

    const triggerPull = () => {
      void pull()
    }
    pollNowRef.current = triggerPull
    void pull()
    return () => {
      alive = false
      if (pollNowRef.current === triggerPull) pollNowRef.current = null
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
      abortInFlightPoll()
    }
  }, [open, session])

  useEffect(() => {
    if (!open && !scopeOpen) return undefined
    const onKey = (event) => {
      if (event.key === 'Escape') {
        if (scopeOpen) setScopeOpen(false)
        else setOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, scopeOpen])

  const updateScopeMenuPos = () => {
    const btn = scopeBtnRef.current
    if (!btn) return
    const rect = btn.getBoundingClientRect()
    const { vw, vh } = viewportSize()
    const menuW = 284
    const left = clamp(rect.left, 8, Math.max(8, vw - menuW - 8))
    const spaceBelow = vh - rect.bottom
    if (spaceBelow >= 240) {
      setScopeMenuPos({
        dir: 'down',
        left: left + 'px',
        top: Math.round(rect.bottom + 6) + 'px',
        maxHeight: Math.max(160, Math.round(spaceBelow - 14)) + 'px',
      })
    } else {
      setScopeMenuPos({
        dir: 'up',
        left: left + 'px',
        bottom: Math.max(8, Math.round(vh - rect.top + 6)) + 'px',
        maxHeight: Math.max(160, Math.round(rect.top - 14)) + 'px',
      })
    }
  }

  useLayoutEffect(() => {
    if (!scopeOpen || !open) return undefined
    updateScopeMenuPos()
    const onResize = () => updateScopeMenuPos()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [scopeOpen, open, pos.x, pos.y, pos.dock, state.ledgerLabel, locale])

  useEffect(() => {
    if (!scopeOpen) return undefined
    const onDown = (event) => {
      const target = event.target
      if (scopeBtnRef.current && scopeBtnRef.current.contains(target)) return
      if (scopeMenuRef.current && scopeMenuRef.current.contains(target)) return
      setScopeOpen(false)
    }
    window.addEventListener('pointerdown', onDown)
    return () => window.removeEventListener('pointerdown', onDown)
  }, [scopeOpen])

  // Measure active panel and launcher separately so opening/closing never jumps coordinates.
  useLayoutEffect(() => {
    if (session === null) return undefined
    const target = open ? panelRef.current : launcherRef.current
    if (!target) return undefined

    const measure = () => {
      if (open) {
        const w = target.offsetWidth || 384
        const h = target.offsetHeight || 420
        setPanelBox((cur) => (cur.w === w && cur.h === h ? cur : { w, h }))
      } else {
        const w = target.offsetWidth || 40
        const h = target.offsetHeight || 96
        setLauncherBox((cur) => (cur.w === w && cur.h === h ? cur : { w, h }))
      }
    }

    measure()
    window.addEventListener('resize', measure)
    let ro = null
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(measure)
      ro.observe(target)
    }
    return () => {
      window.removeEventListener('resize', measure)
      if (ro) ro.disconnect()
    }
  }, [open, session, state.program, state.revision, state.ledgerId, pos.dock])

  if (session === null) return null

  const switchBinding = async (mode, globalWriteGranted) => {
    if (switching) return
    const targetSession = sessionRef.current
    if (targetSession === null) return
    const mutGen = ++mutationGenRef.current
    ++pollSeqRef.current
    abortInFlightPoll()
    setSwitching(true)
    setScopeError('')
    try {
      const response = await fetch(BINDING_ROUTE, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: targetSession,
          mode,
          expectedBindingVersion: bindingVersionRef.current,
          globalWriteGranted: Boolean(globalWriteGranted),
        }),
      })
      const body = await response.json().catch(() => ({}))
      if (!mountedRef.current || sessionRef.current !== targetSession || mutGen !== mutationGenRef.current) {
        return
      }
      const loc = localeRef.current
      if (!response.ok || body.ok === false) {
        setScopeError(humanBindingError(body.error, body, loc))
        if (response.status === 409 && pollNowRef.current) void pollNowRef.current()
        return
      }
      const applied = applyServerState(body, { announceSync: false, expectedSession: targetSession })
      if (!applied) return
      const nextLabel = localizeMemoryLabel(body.ledgerLabel || mode, loc)
      setLiveMsg(t('panel.live.switched', { label: nextLabel }, loc))
      if (mode !== 'global') setScopeOpen(false)
    } catch {
      if (mountedRef.current && sessionRef.current === targetSession && mutGen === mutationGenRef.current) {
        setScopeError(t('panel.err.switchNetwork', undefined, localeRef.current))
      }
    } finally {
      if (mountedRef.current && sessionRef.current === targetSession && mutGen === mutationGenRef.current) {
        setSwitching(false)
      }
    }
  }

  const findMatchedExpiredDeadline = (text) => {
    if (typeof text !== 'string') return null
    if (!text.includes('倒计时已归零') && !text.includes('countdown has expired')) return null
    const nowMs = Date.now()
    for (const asset of Object.values(state.assets || {})) {
      if (!asset || asset.type !== 'deadline') continue
      const at = Date.parse(asset.value)
      if (!Number.isFinite(at) || at > nowMs) continue
      if (text.includes('「' + asset.label + '」') || text.includes('"' + asset.label + '"')) return asset
    }
    return null
  }

  const onAction = async (event) => {
    if (switching) return
    const actionSession = sessionRef.current
    const actionLedgerId = ledgerIdRef.current || state.ledgerId
    const actionBindingVer = bindingVersionRef.current
    const type = event && event.type
    if (type === 'open_url') {
      const url = event && event.params && event.params.url
      if (typeof url === 'string' && /^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer')
      return
    }
    if (type === 'CopyToClipboard') {
      const text = event && event.params && event.params.text
      if (typeof text === 'string' && navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {})
      return
    }

    if (type === 'continue_conversation') {
      const text = String((event && event.humanFriendlyMessage) || '').trim()
      if (!text) return

      // On shared ledgers (project / global), settle expired deadlines atomically in one transaction
      // so concurrent conversations cannot settle the same expired deadline twice.
      if (state.scope === 'project' || state.scope === 'global') {
        const matched = findMatchedExpiredDeadline(text)
        if (matched) {
          if (actionSession === null) return
          const mutGen = ++mutationGenRef.current
          ++pollSeqRef.current
          abortInFlightPoll()
          try {
            const response = await fetch(SETTLE_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                sessionId: actionSession,
                ledgerId: actionLedgerId,
                bindingVersion: actionBindingVer,
                key: matched.key,
                instanceId: matched.value,
                opId: 'ui-settle-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
              }),
            })
            const resBody = await response.json().catch(() => ({}))
            if (!mountedRef.current || sessionRef.current !== actionSession || mutGen !== mutationGenRef.current) {
              return
            }
            const loc = localeRef.current
            if (response.ok && resBody.ok) {
              showToast(t('panel.toast.settled', { label: matched.label }, loc))
              if (pollNowRef.current) void pollNowRef.current()
            } else {
              showToast(humanBindingError(resBody.error, resBody, loc))
              if (pollNowRef.current) void pollNowRef.current()
            }
          } catch {
            if (mountedRef.current && sessionRef.current === actionSession && mutGen === mutationGenRef.current) {
              showToast(t('panel.toast.settleFailed', undefined, localeRef.current))
            }
          }
          return
        }
      }

      // Single-execution: send immediately via host bridge when available, and only fall back to
      // the pending inbox queue if host submission is unavailable or fails.
      if (hostCtx !== null && actionSession !== null) {
        const submitResult = await createDshDesktopBridge(hostCtx, actionSession).submitTurn(text)
        if (submitResult && submitResult.ok) return
        report('submit-failed', (submitResult && submitResult.error) || 'continue')
      }
    }

    if (actionSession === null || sessionRef.current !== actionSession) return

    const envelope = {
      opId: 'ui-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      type: type || 'custom',
      params: (event && event.params) || null,
      formState: (event && event.formState) || null,
      sourceSessionId: actionSession,
      targetSessionId: actionSession,
      ledgerId: actionLedgerId || undefined,
      bindingVersion: actionBindingVer,
      at: new Date().toISOString(),
    }

    try {
      void fetch(INTENT_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
      }).catch(() => {})
    } catch {
      report('action-failed', 'network')
    }
  }

  // ---- Dragging & 3-Edge Magnetic Snapping (left / right / bottom / float; NO top snap) ----
  const startDrag = (event, kind) => {
    if (event.button !== 0) return
    const target = event.target
    const control = target && typeof target.closest === 'function' ? target.closest('button, input, select, textarea, a') : null
    const handle = event.currentTarget
    if (control && control !== handle && !(kind === 'panel' && control.classList.contains('ic-grip'))) return
    setScopeOpen(false)

    const el = kind === 'panel' ? panelRef.current : launcherRef.current
    if (!el) return
    const box = kind === 'panel' ? panelBox : launcherBox
    const rect = el.getBoundingClientRect()
    dragSessionRef.current = {
      kind,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      w: rect.width || box.w,
      h: rect.height || box.h,
      moved: false,
      lastLeft: rect.left,
      lastTop: rect.top,
    }
    try {
      handle.setPointerCapture(event.pointerId)
    } catch {
      /* ignore capture errors */
    }
  }

  const moveDrag = (event) => {
    const ds = dragSessionRef.current
    if (!ds || ds.pointerId !== event.pointerId) return
    const dist = Math.hypot(event.clientX - ds.startX, event.clientY - ds.startY)
    if (!ds.moved && dist <= 4) return
    ds.moved = true
    lastDragEndRef.current = Date.now()

    const { vw, vh } = viewportSize()
    const maxL = Math.max(0, vw - ds.w)
    const maxT = Math.max(0, vh - ds.h)
    const minT = Math.min(TOP_SAFE_INSET, maxT)
    const left = clamp(event.clientX - ds.offsetX, 0, maxL)
    const top = clamp(event.clientY - ds.offsetY, minT, maxT)
    ds.lastLeft = left
    ds.lastTop = top
    const snap = detectSnap(left, top, ds.w, ds.h)
    setDragState({ left, top, snap })
  }

  const commitDrag = (ds) => {
    if (!ds || !ds.moved) return
    lastDragEndRef.current = Date.now()
    const nextDock = detectSnap(ds.lastLeft, ds.lastTop, ds.w, ds.h)
    const clamped = clampRect(ds.lastLeft, ds.lastTop, ds.w, ds.h, nextDock)
    const nextPos = { x: clamped.left, y: clamped.top, dock: nextDock }
    triggerSnap()
    setPos(nextPos)
    savePos(nextPos)
    setLiveMsg(dockLabel(nextDock, localeRef.current))
  }

  const endDrag = (event) => {
    const ds = dragSessionRef.current
    if (!ds || (event && ds.pointerId !== event.pointerId)) return
    dragSessionRef.current = null
    try {
      if (event && event.currentTarget && event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      /* ignore */
    }
    if (ds.moved) commitDrag(ds)
    setDragState(null)
  }

  const handleLostPointerCapture = () => {
    const ds = dragSessionRef.current
    dragSessionRef.current = null
    if (ds && ds.moved) commitDrag(ds)
    setDragState(null)
  }

  const handleGripKeyDown = (event) => {
    const step = 18
    let dx = 0
    let dy = 0
    if (event.key === 'ArrowLeft') dx = -step
    else if (event.key === 'ArrowRight') dx = step
    else if (event.key === 'ArrowUp') dy = -step
    else if (event.key === 'ArrowDown') dy = step
    else return

    event.preventDefault()
    const el = open ? panelRef.current : launcherRef.current
    const fallbackBox = open ? panelBox : launcherBox
    const w = el ? el.offsetWidth : fallbackBox.w
    const h = el ? el.offsetHeight : fallbackBox.h
    const cur = clampRect(pos.x, pos.y, w, h, pos.dock)
    const { vw, vh } = viewportSize()
    const maxT = Math.max(0, vh - h)
    const minT = Math.min(TOP_SAFE_INSET, maxT)
    const rawL = clamp(cur.left + dx, 0, Math.max(0, vw - w))
    const rawT = clamp(cur.top + dy, minT, maxT)
    const nextDock = detectSnap(rawL, rawT, w, h)
    const nextClamped = clampRect(rawL, rawT, w, h, nextDock)
    const nextPos = { x: nextClamped.left, y: nextClamped.top, dock: nextDock }
    setPos(nextPos)
    savePos(nextPos)
    setLiveMsg(dockLabel(nextDock, locale))
  }

  const triggerConsolidate = async () => {
    if (switching) return
    const targetSession = sessionRef.current
    if (targetSession === null) return
    const mutGen = ++mutationGenRef.current
    ++pollSeqRef.current
    abortInFlightPoll()
    setSwitching(true)
    setScopeError('')
    try {
      const response = await fetch(MEMORY_CONSOLIDATE_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      const body = await response.json().catch(() => ({}))
      if (!mountedRef.current || sessionRef.current !== targetSession || mutGen !== mutationGenRef.current) {
        return
      }
      const loc = localeRef.current
      const status = body && typeof body.status === 'string' ? body.status : ''
      const reason = body && typeof body.reason === 'string' ? body.reason : ''
      const errCode = body && typeof body.error === 'string' ? body.error : ''
      const isBusy = reason === 'workspace_busy' || errCode === 'workspace_busy'
      const isBackoff = reason === 'retry_backoff' || errCode === 'retry_backoff'
      const isErrStatus = status === 'failed' || status === 'partial' || status === 'disabled'
      const isCooldown =
        (reason === 'cooldown_deferred' || errCode === 'cooldown_deferred') &&
        !isErrStatus &&
        response.ok !== false &&
        body.ok !== false
      const isUpToDate =
        status === 'skipped' &&
        !isBusy &&
        !isBackoff &&
        !isCooldown &&
        (reason === 'nothing_pending' || reason === 'no_changes' || (response.ok && body.ok !== false && !errCode && !reason))

      if (isBusy) {
        const msg = t('panel.toast.memoryBusy', undefined, loc)
        setScopeError(msg)
        showToast(msg)
        if (pollNowRef.current) void pollNowRef.current()
        return
      }
      if (isBackoff) {
        const msg = t('panel.toast.memoryBackoff', undefined, loc)
        setScopeError(msg)
        showToast(msg)
        if (pollNowRef.current) void pollNowRef.current()
        return
      }
      if (isCooldown) {
        showToast(t('panel.toast.memoryCooldown', undefined, loc))
        setScopeOpen(false)
        if (pollNowRef.current) void pollNowRef.current()
        return
      }
      if (isUpToDate) {
        showToast(t('panel.toast.memoryUpToDate', undefined, loc))
        setScopeOpen(false)
        if (pollNowRef.current) void pollNowRef.current()
        return
      }
      if (!response.ok || body.ok === false || isErrStatus || status === 'skipped') {
        let msg = ''
        if (status === 'disabled' || errCode === 'memory-board-disabled') {
          msg = t('panel.err.memoryDisabled', undefined, loc)
        } else if (status === 'partial' || errCode === 'partial-capture-failure') {
          msg = t('panel.err.consolidatePartial', undefined, loc)
        } else if (
          /\bquota\b|rate.?limit|429/i.test(String(reason || '')) ||
          /\bquota\b|rate.?limit|429/i.test(String(errCode || ''))
        ) {
          msg = t('settings.err.quotaExceeded', undefined, loc)
        } else if (reason === 'AUTH' || errCode === 'AUTH') {
          msg = t('settings.err.authFailed', undefined, loc)
        } else if (reason === 'INVALID_REQUEST' || errCode === 'INVALID_REQUEST') {
          msg = t('settings.err.modelRejected', undefined, loc)
        } else if (
          reason === 'provider_unavailable' ||
          reason === 'no_registered_model' ||
          errCode === 'provider_unavailable' ||
          errCode === 'no_registered_model'
        ) {
          msg = t('settings.err.providerUnavailable', undefined, loc)
        } else if (
          reason === 'invalid_custom_endpoint' ||
          reason === 'custom_endpoint_missing' ||
          errCode === 'invalid_custom_endpoint' ||
          errCode === 'custom_endpoint_missing'
        ) {
          msg = t('settings.err.invalidCustomEndpoint', undefined, loc)
        } else if (reason === 'python-missing' || errCode === 'python-missing') {
          msg = t('settings.err.pythonMissing', undefined, loc)
        } else if (
          reason === 'key_read_error' ||
          reason === 'invalid_key_target' ||
          errCode === 'key_read_error' ||
          errCode === 'invalid_key_target'
        ) {
          msg = t('settings.err.keyReadError', undefined, loc)
        } else if (errCode === 'mempipe-unavailable') {
          msg = t('settings.err.mempipeBusy', undefined, loc)
        } else if (errCode && humanBindingError(errCode, body, loc) !== t('panel.err.generic', undefined, loc)) {
          msg = humanBindingError(errCode, body, loc)
        } else {
          const rawErr = body && (body.hint || body.message)
          const localized = typeof rawErr === 'string' && rawErr.trim() ? localizeMemoryLabel(rawErr, loc) : ''
          msg =
            localized &&
            ((loc === 'zh' && /[\u4e00-\u9fa5]/.test(localized)) ||
              (loc === 'en' && !/[\u4e00-\u9fa5]/.test(localized) && !/^[a-z0-9_-]+$/i.test(localized)))
              ? localized
              : t('panel.err.consolidateFailed', undefined, loc)
        }
        setScopeError(msg)
        showToast(msg)
        if ((status === 'partial' || status === 'disabled') && pollNowRef.current) {
          void pollNowRef.current()
        }
        return
      }
      showToast(t('panel.toast.consolidated', undefined, loc))
      setScopeOpen(false)
      if (pollNowRef.current) void pollNowRef.current()
    } catch {
      if (mountedRef.current && sessionRef.current === targetSession && mutGen === mutationGenRef.current) {
        setScopeError(t('panel.err.serviceUnavailable', undefined, localeRef.current))
      }
    } finally {
      if (mountedRef.current && sessionRef.current === targetSession && mutGen === mutationGenRef.current) {
        setSwitching(false)
      }
    }
  }

  const submitUpgradeConsent = async (enabled) => {
    if (switching) return
    const targetSession = sessionRef.current
    if (targetSession === null) return
    const mutGen = ++mutationGenRef.current
    ++pollSeqRef.current
    abortInFlightPoll()
    setSwitching(true)
    setScopeError('')
    try {
      const response = await fetch(MEMORY_UPGRADE_CONSENT_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: Boolean(enabled) }),
      })
      const body = await response.json().catch(() => ({}))
      if (!mountedRef.current || sessionRef.current !== targetSession || mutGen !== mutationGenRef.current) {
        return
      }
      const loc = localeRef.current
      if (!response.ok || body.ok === false) {
        const msg = t('panel.err.generic', undefined, loc)
        setScopeError(msg)
        showToast(msg)
        return
      }
      setState((cur) =>
        Object.assign({}, cur, {
          pendingUpgradeConfirm: false,
          memoryRecentEnabled: Boolean(enabled),
        }),
      )
      showToast(t(enabled ? 'panel.memory.upgradeDismissed' : 'panel.memory.recentTurnedOff', undefined, loc))
      if (pollNowRef.current) void pollNowRef.current()
    } catch {
      if (mountedRef.current && sessionRef.current === targetSession && mutGen === mutationGenRef.current) {
        setScopeError(t('panel.err.serviceUnavailable', undefined, localeRef.current))
      }
    } finally {
      if (mountedRef.current && sessionRef.current === targetSession && mutGen === mutationGenRef.current) {
        setSwitching(false)
      }
    }
  }

  const toggleRecentMemory = async () => {
    if (switching) return
    const targetSession = sessionRef.current
    if (targetSession === null) return
    const nextEnabled = !state.memoryRecentEnabled
    const mutGen = ++mutationGenRef.current
    ++pollSeqRef.current
    abortInFlightPoll()
    setSwitching(true)
    setScopeError('')
    try {
      const response = await fetch(SETTINGS_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          memoryRecentEnabled: nextEnabled,
          memoryRecentConsentState: 'confirmed',
        }),
      })
      const body = await response.json().catch(() => ({}))
      if (!mountedRef.current || sessionRef.current !== targetSession || mutGen !== mutationGenRef.current) {
        return
      }
      const loc = localeRef.current
      if (!response.ok || body.ok === false) {
        const msg = t('panel.err.generic', undefined, loc)
        setScopeError(msg)
        showToast(msg)
        return
      }
      setState((cur) =>
        Object.assign({}, cur, {
          pendingUpgradeConfirm: false,
          memoryRecentEnabled: nextEnabled,
        }),
      )
      showToast(t(nextEnabled ? 'panel.memory.recentTurnedOn' : 'panel.memory.recentTurnedOff', undefined, loc))
      if (pollNowRef.current) void pollNowRef.current()
    } catch {
      if (mountedRef.current && sessionRef.current === targetSession && mutGen === mutationGenRef.current) {
        setScopeError(t('panel.err.serviceUnavailable', undefined, localeRef.current))
      }
    } finally {
      if (mountedRef.current && sessionRef.current === targetSession && mutGen === mutationGenRef.current) {
        setSwitching(false)
      }
    }
  }

  const toggleGlobalProfile = async () => {
    if (switching || state.memoryScopeMode === 'session') return
    const targetSession = sessionRef.current
    if (targetSession === null) return
    const nextEnabled = !state.memoryGlobalProfileEnabled
    const mutGen = ++mutationGenRef.current
    ++pollSeqRef.current
    abortInFlightPoll()
    setSwitching(true)
    setScopeError('')
    try {
      const response = await fetch(SETTINGS_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          memoryGlobalProfileEnabled: nextEnabled,
        }),
      })
      const body = await response.json().catch(() => ({}))
      if (!mountedRef.current || sessionRef.current !== targetSession || mutGen !== mutationGenRef.current) {
        return
      }
      const loc = localeRef.current
      if (!response.ok || body.ok === false) {
        const msg = t('panel.err.generic', undefined, loc)
        setScopeError(msg)
        showToast(msg)
        return
      }
      setState((cur) => Object.assign({}, cur, { memoryGlobalProfileEnabled: nextEnabled }))
      showToast(
        t(nextEnabled ? 'panel.memory.globalProfileTurnedOn' : 'panel.memory.globalProfileTurnedOff', undefined, loc),
      )
      if (pollNowRef.current) void pollNowRef.current()
    } catch {
      if (mountedRef.current && sessionRef.current === targetSession && mutGen === mutationGenRef.current) {
        setScopeError(t('panel.err.serviceUnavailable', undefined, localeRef.current))
      }
    } finally {
      if (mountedRef.current && sessionRef.current === targetSession && mutGen === mutationGenRef.current) {
        setSwitching(false)
      }
    }
  }

  const openPluginSettings = () => {
    setScopeOpen(false)
    try {
      const nav = pluginNav || (hostCtx && hostCtx.pluginNavigation)
      if (nav && typeof nav.openBundle === 'function') {
        nav.openBundle('daybreak-for-dsh')
        return
      }
    } catch {
      /* fallback hint below */
    }
    showToast(t('panel.toast.openSettingsFallback', undefined, locale))
  }

  const activeDock = dragState ? 'float' : pos.dock
  const panelCoords = dragState && dragState.kind === 'panel'
    ? { left: dragState.left, top: dragState.top }
    : clampRect(pos.x, pos.y, panelBox.w, panelBox.h, pos.dock)
  const launcherCoords = dragState && dragState.kind === 'launcher'
    ? { left: dragState.left, top: dragState.top }
    : clampRect(pos.x, pos.y, launcherBox.w, launcherBox.h, pos.dock)

  const visibleCount = Object.keys(state.assets || {}).filter((k) => k.charAt(0) !== '_').length
  const countLabel = visibleCount > 0 ? t('panel.header.count', { count: visibleCount }, locale) : ''
  const accent = state.meta.accent || (isDark ? '#7C9DFF' : '#4C6EF5')
  const showCoverImg = Boolean(state.meta.coverUrl) && !coverFailed
  const isHorizontalBar = pos.dock === 'bottom' || pos.dock === 'float'
  const wsTitle = state.workspace && state.workspace.title ? state.workspace.title : t('panel.workspace.none', undefined, locale)
  const isGlobalWritable = state.scope === 'global' && state.globalWriteGranted
  const displayScopeLabel = localizeMemoryLabel(state.ledgerLabel, locale)

  let body
  if (state.error !== null) {
    body = h('div', { className: 'ic-warn' }, h('b', null, t('panel.warn.syncTitle', undefined, locale)), h('div', null, t('panel.warn.syncDesc', undefined, locale)))
  } else if (state.revision < 0) {
    body = h(UISkeleton, { compact: true, label: t('panel.loading', undefined, locale) })
  } else {
    body = h(MotionGrow, { className: 'ic-body-grow', active: open },
      h('div', { className: 'ic-program dsh-openui' + (switching ? ' is-switching' : ''), 'data-theme': isDark ? 'dark' : 'light' },
        h(RendererBoundary, { key: 'boundary-' + session + ':' + (state.ledgerId || 'init'), locale },
          h(Renderer, {
            key: 'openui-' + session + ':' + (state.ledgerId || 'init'),
            response: state.program,
            library,
            isStreaming: false,
            onAction,
            onError: (errors) => {
              if (Array.isArray(errors) && errors.length > 0) {
                report('renderer-error', errors.map((e) => String((e && e.message) || e)).join(' | '))
              }
            },
          }))))
  }

  // Toast positioning relative to collapsed block so it never clips off-screen
  const { vw, vh } = viewportSize()
  const toastStyle = !open && toast ? (() => {
    if (activeDock === 'right' || launcherCoords.left > vw * 0.55) {
      return { right: Math.max(12, vw - launcherCoords.left + 10) + 'px', top: clamp(launcherCoords.top + 8, 12, vh - 44) + 'px' }
    }
    if (activeDock === 'left' || launcherCoords.left < vw * 0.45) {
      return { left: Math.max(12, launcherCoords.left + launcherBox.w + 10) + 'px', top: clamp(launcherCoords.top + 8, 12, vh - 44) + 'px' }
    }
    return { left: clamp(launcherCoords.left, 12, vw - 180) + 'px', top: (activeDock === 'bottom' ? launcherCoords.top - 42 : launcherCoords.top + launcherBox.h + 10) + 'px' }
  })() : null

  // Hidden, not unmounted: collapsing the panel keeps the OpenUI subtree alive and animates via @starting-style.
  return h('div', { className: 'ic-root' },
    h('div', { className: 'ic-sr-only', 'aria-live': 'polite' }, liveMsg),
    dragState && dragState.snap && dragState.snap !== 'float'
      ? h('div', {
          className: 'ic-snap-hint is-' + dragState.snap,
          style: { background: accent, boxShadow: '0 0 14px ' + accent },
        })
      : null,
    h('section', {
      ref: panelRef,
      className:
        'ic-panel is-dock-' +
        activeDock +
        (open ? ' is-open' : ' is-closed') +
        (dragState ? ' is-dragging' : '') +
        (snapping && !dragState ? ' is-snapping' : '') +
        (pulseSeq > 0 ? ' is-pulsing' : ''),
      style: { left: panelCoords.left + 'px', top: panelCoords.top + 'px', '--ic-accent': accent },
      'aria-hidden': open ? undefined : 'true',
    },
      h('div', { className: 'ic-hairline' }),
      showCoverImg
        ? h('div', { className: 'ic-cover-wrap' },
            h('img', {
              className: 'ic-cover-img',
              src: state.meta.coverUrl,
              alt: '',
              onError: () => setCoverFailed(true),
            }),
            h('div', { className: 'ic-cover-scrim' }))
        : null,
      h('header', {
        className: 'ic-head' + (showCoverImg ? ' has-cover' : '') + (dragState ? ' dragging' : ''),
        onPointerDown: (e) => startDrag(e, 'panel'),
        onPointerMove: moveDrag,
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
        onLostPointerCapture: handleLostPointerCapture,
      },
        h('button', {
          type: 'button',
          className: 'ic-grip',
          title: t('panel.header.dragTitle', undefined, locale),
          'aria-label': t('panel.header.dragAria', undefined, locale),
          onKeyDown: handleGripKeyDown,
        }, '⋮⋮'),
        h('span', { className: 'ic-dot', style: { background: accent } }),
        h('div', { className: 'ic-scope-wrap' },
          h('button', {
            ref: scopeBtnRef,
            type: 'button',
            className: 'ic-scope-pill' + (isGlobalWritable ? ' is-writable-global' : state.scope === 'global' ? ' is-readonly-global' : ''),
            onClick: () => {
              setScopeError('')
              setScopeOpen((v) => {
                const next = !v
                if (next) updateScopeMenuPos()
                return next
              })
            },
            disabled: switching,
            title: t('panel.header.scopeTitle', undefined, locale),
          },
            h('span', { className: 'ic-scope-text' }, displayScopeLabel),
            h('span', { className: 'ic-scope-caret' }, '▾'))),
        h('span', { className: 'ic-rev', title: state.revision >= 0 ? t('panel.header.syncTitle', { revision: state.revision }, locale) : undefined }, switching ? t('panel.header.switching', undefined, locale) : countLabel),
        h('button', {
          className: 'ic-x',
          type: 'button',
          onClick: () => {
            setScopeOpen(false)
            setOpen(false)
          },
          title: t('panel.header.collapseTitle', undefined, locale),
        }, '−')),
      open && toast
        ? h('div', { className: 'ic-panel-toast' },
            h('span', { className: 'ic-dot', style: { background: accent } }),
            h('span', null, toast))
        : null,
      open && state.memoryBoard && state.memoryBoard.enabled !== false && state.pendingUpgradeConfirm
        ? h('div', { className: 'ic-upgrade-bar', role: 'status' },
            h('div', { className: 'ic-upgrade-copy' },
              h('div', { className: 'ic-upgrade-title' }, t('panel.memory.upgradeTitle', undefined, locale)),
              h('div', { className: 'ic-upgrade-desc' }, t('panel.memory.upgradeDesc', undefined, locale))),
            h('div', { className: 'ic-upgrade-actions' },
              h('button', {
                type: 'button',
                className: 'ic-upgrade-btn is-primary',
                disabled: switching,
                onClick: () => submitUpgradeConsent(true),
              }, t('panel.memory.upgradeGotIt', undefined, locale)),
              h('button', {
                type: 'button',
                className: 'ic-upgrade-btn',
                disabled: switching,
                onClick: () => submitUpgradeConsent(false),
              }, t('panel.memory.upgradeTurnOff', undefined, locale))))
        : null,
      open && state.scope === 'global' && state.memoryBoard && state.memoryBoard.enabled !== false && state.legacyUnassignedCount > 0
        ? h('button', {
            type: 'button',
            className: 'ic-legacy-bar',
            onClick: openPluginSettings,
          }, t('panel.memory.legacyNotice', { count: state.legacyUnassignedCount }, locale))
        : null,
      h('div', { className: 'ic-body' }, body)),
    open && scopeOpen && scopeMenuPos
      ? h('div', { ref: scopeMenuRef, className: 'ic-scope-menu', 'data-dir': scopeMenuPos.dir || 'down', role: 'menu', style: { left: scopeMenuPos.left, top: scopeMenuPos.top, bottom: scopeMenuPos.bottom, maxHeight: scopeMenuPos.maxHeight, '--ic-accent': accent } },
          h('div', { className: 'ic-scope-brand' },
            h('span', { className: 'ic-scope-brand-name' }, t('brand.name', undefined, locale)),
            h('span', { className: 'ic-scope-brand-by' }, t('brand.byline', undefined, locale))),
          h('div', { className: 'ic-scope-heading' }, t('panel.menu.heading', undefined, locale)),
          h('button', {
            type: 'button',
            className: 'ic-scope-opt' + (state.scope === 'session' ? ' is-active' : ''),
            disabled: switching,
            onClick: () => switchBinding('session', false),
          },
            h('span', { className: 'ic-scope-opt-title' }, t('panel.menu.sessionTitle', undefined, locale)),
            h('span', { className: 'ic-scope-opt-sub' }, t('panel.menu.sessionSub', undefined, locale))),
          h('button', {
            type: 'button',
            className: 'ic-scope-opt' + (state.scope === 'project' ? ' is-active' : ''),
            disabled: switching || !(state.workspace && state.workspace.available),
            onClick: () => switchBinding('project', false),
          },
            h('span', { className: 'ic-scope-opt-title' }, t('panel.menu.projectTitle', { name: wsTitle }, locale)),
            h('span', { className: 'ic-scope-opt-sub' },
              t(state.workspace && state.workspace.available ? 'panel.menu.projectSubReady' : 'panel.menu.projectSubNoWs', undefined, locale))),
          h('button', {
            type: 'button',
            className: 'ic-scope-opt' + (state.scope === 'global' ? ' is-active' : ''),
            disabled: switching || (state.memoryBoard && state.memoryBoard.enabled === false),
            onClick: () => switchBinding('global', state.scope === 'global' ? state.globalWriteGranted : false),
          },
            h('span', { className: 'ic-scope-opt-title' },
              t(state.memoryBoard && state.memoryBoard.source === 'external' ? 'panel.menu.globalTitleExternal' : 'panel.menu.globalTitleBuiltin', undefined, locale)),
            h('span', { className: 'ic-scope-opt-sub' },
              t(
                state.memoryBoard && state.memoryBoard.enabled === false
                  ? 'panel.menu.globalSubDisabled'
                  : state.memoryBoard && state.memoryBoard.source === 'external'
                    ? 'panel.menu.globalSubExternal'
                    : 'panel.menu.globalSubBuiltin',
                undefined,
                locale,
              ))),
          state.scope === 'global'
            ? (state.memoryBoard && state.memoryBoard.source === 'external'
                ? h('div', { className: 'ic-scope-grant-box' },
                    h('button', {
                      type: 'button',
                      className: 'ic-scope-grant-btn',
                      disabled: switching,
                      onClick: triggerConsolidate,
                    }, t(switching ? 'panel.menu.consolidating' : 'panel.menu.consolidateBtn', undefined, locale)),
                    h('div', { className: 'ic-scope-grant-hint' }, t('panel.menu.consolidateHint', undefined, locale)),
                    h('button', {
                      type: 'button',
                      className: 'ic-scope-secondary-btn',
                      disabled: switching,
                      onClick: toggleRecentMemory,
                    }, t(state.memoryRecentEnabled ? 'panel.memory.recentMenuOn' : 'panel.memory.recentMenuOff', undefined, locale)),
                    h('button', {
                      type: 'button',
                      className: 'ic-scope-secondary-btn',
                      disabled: switching || state.memoryScopeMode === 'session',
                      onClick: toggleGlobalProfile,
                    }, t(state.memoryGlobalProfileEnabled ? 'panel.memory.globalProfileMenuOn' : 'panel.memory.globalProfileMenuOff', undefined, locale)))
                : h('div', { className: 'ic-scope-grant-box' },
                    h('button', {
                      type: 'button',
                      className: 'ic-scope-grant-btn' + (state.globalWriteGranted ? ' is-granted' : ''),
                      disabled: switching || (state.memoryBoard && state.memoryBoard.enabled === false),
                      onClick: () => switchBinding('global', !state.globalWriteGranted),
                    }, t(state.globalWriteGranted ? 'panel.menu.revokeWriteBtn' : 'panel.menu.grantWriteBtn', undefined, locale)),
                    h('div', { className: 'ic-scope-grant-hint' },
                      t(state.globalWriteGranted ? 'panel.menu.grantedHint' : 'panel.menu.readOnlyHint', undefined, locale))))
            : null,
          scopeError
            ? h('div', { className: 'ic-scope-err' }, scopeError)
            : null,
          h('div', { className: 'ic-scope-foot' },
            h('button', {
              type: 'button',
              className: 'ic-scope-settings-link',
              onClick: openPluginSettings,
            }, t('panel.menu.openSettings', undefined, locale))))
      : null,
    !open && toast && toastStyle
      ? h('div', { className: 'ic-toast', style: toastStyle },
          h('span', { className: 'ic-dot', style: { background: accent } }),
          h('span', null, toast))
      : null,
    !open
      ? h('button', {
          ref: launcherRef,
          className:
            'ic-launcher is-dock-' +
            activeDock +
            (isHorizontalBar ? ' is-horizontal' : ' is-vertical') +
            (dragState ? ' dragging' : '') +
            (snapping && !dragState ? ' is-snapping' : '') +
            (pulseSeq > 0 ? ' is-pulsing' : ''),
          type: 'button',
          style: { left: launcherCoords.left + 'px', top: launcherCoords.top + 'px' },
          title: t('panel.launcher.title', undefined, locale),
          'aria-label': t('panel.launcher.aria', undefined, locale),
          onPointerDown: (e) => startDrag(e, 'launcher'),
          onPointerMove: moveDrag,
          onPointerUp: endDrag,
          onPointerCancel: endDrag,
          onLostPointerCapture: handleLostPointerCapture,
          onKeyDown: handleGripKeyDown,
          onClick: () => {
            if (Date.now() - lastDragEndRef.current < 350) return
            setOpen(true)
          },
        },
          h('span', { className: 'ic-dot', style: { background: accent } }),
          h('span', { className: 'ic-sentinel-val', style: { color: accent } }, state.meta.shortVal),
          h('span', { className: 'ic-sentinel-track' },
            h('span', {
              className: 'ic-sentinel-fill',
              style: isHorizontalBar
                ? { width: state.meta.pct + '%', background: accent }
                : { height: state.meta.pct + '%', background: accent },
            })),
          h('span', { className: 'ic-sentinel-arrow' },
            activeDock === 'left' ? '›' : activeDock === 'bottom' ? '⌃' : '‹'))
      : null)
}

export function applyPanel(ctx) {
  hostCtx = ctx

  try {
    ctx.effect(() => {
      if (activeBuildWatcherDispose) {
        activeBuildWatcherDispose()
        activeBuildWatcherDispose = null
      }
      const dispose = watchBuild()
      activeBuildWatcherDispose = dispose
      return () => {
        if (activeBuildWatcherDispose === dispose) activeBuildWatcherDispose = null
        dispose()
      }
    }, 'immersive: dev build watcher')
  } catch {
    /* build watcher optional in minimal hosts */
  }

  try {
    ctx.effect(() => {
      const style = document.createElement('style')
      style.dataset.plugin = 'daybreak-for-dsh'
      style.textContent = STYLE
      document.head.appendChild(style)
      return () => style.remove()
    }, 'immersive: panel styles')
  } catch (error) {
    report('style-failed', error && error.message)
  }

  try {
    ctx.inject(['uiSession'], (sub) => {
      const current = sub.uiSession && sub.uiSession.adapter ? sub.uiSession.adapter.current : null
      setActiveSession(readSessionId(sub.uiSession))
      if (current && typeof current.subscribe === 'function') {
        sub.effect(() => current.subscribe(() => setActiveSession(readSessionId(sub.uiSession))), 'immersive: session identity')
      }
      report('session', activeSessionId || 'none')
    })
  } catch (error) {
    report('session-failed', error && error.message)
  }

  try {
    ctx.inject(['pluginNavigation'], (sub) => {
      pluginNav = sub.pluginNavigation || null
    })
  } catch {
    /* pluginNavigation optional */
  }

  try {
    const register = ctx.slots.register.bind(ctx.slots)
    ctx.slots.inject('shell.overlay', () =>
      register({ name: 'shell.overlay', id: 'immersive-companion', order: 100 }, Panel))
    report('registered', 'shell.overlay')
  } catch (error) {
    report('register-failed', error && error.message)
  }
}

const STYLE = `
.ic-root{
  position:fixed;inset:0;z-index:999;pointer-events:none;font-family:inherit;
  --ic-ease:cubic-bezier(0.22, 1, 0.36, 1);
  --ic-serif:"Daybreak Serif","Iowan Old Style","New York","Songti SC","STSong","Source Han Serif SC","Noto Serif CJK SC","Noto Serif SC",Georgia,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
  --ic-fg:var(--dsw-alias-label-primary, #171A21);
  --ic-muted:var(--dsw-alias-label-secondary, rgba(23,26,33,.66));
  --ic-faint:var(--dsw-alias-label-caption, rgba(23,26,33,.46));
  --ic-launcher-bg:rgba(255,255,255,.92);
  --ic-launcher-hover:#FFFFFF;
  --ic-panel-bg:var(--dsw-alias-bg-base, #FFFFFF);
  --ic-menu-bg:var(--dsw-alias-bg-base, #FFFFFF);
  --ic-surface:var(--dsw-alias-bg-layer-1, rgba(23,26,33,.04));
  --ic-surface-hover:var(--dsw-alias-bg-layer-2, rgba(23,26,33,.075));
  --ic-border:var(--dsw-alias-border-l2, rgba(15,23,42,.09));
  --ic-border-strong:var(--dsw-alias-border-l3, rgba(23,26,33,.20));
  --ic-divider:rgba(23,26,33,.08);
  --ic-shadow-panel:0 18px 48px rgba(15,23,42,.16), 0 2px 10px rgba(15,23,42,.08);
  --ic-shadow-launcher:0 8px 24px rgba(15,23,42,.14), 0 1px 4px rgba(15,23,42,.08);
  --ic-shadow-menu:0 14px 36px rgba(15,23,42,.18), 0 2px 8px rgba(15,23,42,.08);
  --ic-scrim:linear-gradient(to top, #FFFFFF, rgba(255,255,255,.16));
  --ic-track:rgba(23,26,33,.11);
  --ic-toast-bg:rgba(255,255,255,.96);
  --ic-active-bg:rgba(76,110,245,.10);
  --ic-active-border:rgba(76,110,245,.38);
  --ic-global-ro-fg:#A86200;
  --ic-global-ro-border:rgba(194,120,3,.40);
  --ic-global-ro-bg:rgba(240,184,79,.12);
  --ic-global-rw-fg:#0C7750;
  --ic-global-rw-border:rgba(15,138,95,.38);
  --ic-global-rw-bg:rgba(15,138,95,.10);
  --ic-err-fg:#C62E28;
  --ic-err-bg:rgba(217,56,50,.08);
  --ic-err-border:rgba(217,56,50,.28);
  --ic-link-fg:#3556D6;
  --ic-link-hover:rgba(76,110,245,.10);
  --ic-warn-b:#B45309;
  color:var(--ic-fg);
}
body[data-ds-dark-theme] .ic-root{
  --ic-fg:#E9EBF2;
  --ic-muted:rgba(240,240,242,.66);
  --ic-faint:rgba(240,240,242,.44);
  --ic-launcher-bg:rgba(11,11,12,.92);
  --ic-launcher-hover:#14151B;
  --ic-panel-bg:#0B0B0C;
  --ic-menu-bg:#15161B;
  --ic-surface:rgba(255,255,255,.05);
  --ic-surface-hover:rgba(255,255,255,.085);
  --ic-border:rgba(255,255,255,.10);
  --ic-border-strong:rgba(255,255,255,.24);
  --ic-divider:rgba(255,255,255,.07);
  --ic-shadow-panel:0 24px 64px rgba(0,0,0,.72);
  --ic-shadow-launcher:0 12px 32px rgba(0,0,0,.52);
  --ic-shadow-menu:0 16px 40px rgba(0,0,0,.78);
  --ic-scrim:linear-gradient(to top,#0B0B0C,rgba(11,11,12,.18));
  --ic-track:rgba(255,255,255,.10);
  --ic-toast-bg:rgba(18,19,26,.94);
  --ic-active-bg:rgba(124,157,255,.12);
  --ic-active-border:rgba(124,157,255,.35);
  --ic-global-ro-fg:#F0B84F;
  --ic-global-ro-border:rgba(240,184,79,.36);
  --ic-global-ro-bg:rgba(240,184,79,.10);
  --ic-global-rw-fg:#5BCF9C;
  --ic-global-rw-border:rgba(91,207,156,.42);
  --ic-global-rw-bg:rgba(91,207,156,.10);
  --ic-err-fg:#FF8E87;
  --ic-err-bg:rgba(255,125,116,.10);
  --ic-err-border:rgba(255,125,116,.28);
  --ic-link-fg:rgba(124,157,255,.92);
  --ic-link-hover:rgba(124,157,255,.12);
  --ic-warn-b:#FFC978;
}
.ic-root > *{pointer-events:auto}
.ic-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}

.ic-snap-hint{position:fixed;pointer-events:none;border-radius:999px;opacity:.92;transition:opacity .12s ease}
.ic-snap-hint.is-left{left:0;top:88px;bottom:16px;width:3px}
.ic-snap-hint.is-right{right:0;top:88px;bottom:16px;width:3px}
.ic-snap-hint.is-bottom{bottom:0;left:16px;right:16px;height:3px}

.ic-launcher{position:fixed;margin:0;border:1px solid var(--ic-border);background:var(--ic-launcher-bg);backdrop-filter:blur(18px);color:var(--ic-fg);display:flex;align-items:center;cursor:grab;touch-action:none;-webkit-app-region:no-drag;app-region:no-drag;-webkit-user-select:none;user-select:none;box-shadow:var(--ic-shadow-launcher);transition:background .15s,border-color .15s,box-shadow .15s}
.ic-launcher:hover{background:var(--ic-launcher-hover);border-color:var(--ic-border-strong)}
.ic-launcher.dragging{cursor:grabbing}

.ic-launcher.is-vertical{width:38px;padding:12px 6px;flex-direction:column;gap:8px}
.ic-launcher.is-vertical.is-dock-right{border-radius:14px 0 0 14px;border-right:0}
.ic-launcher.is-vertical.is-dock-left{border-radius:0 14px 14px 0;border-left:0}
.ic-launcher.is-vertical .ic-sentinel-track{width:5px;height:40px;flex-direction:column;justify-content:flex-end}
.ic-launcher.is-vertical .ic-sentinel-fill{width:100%}

.ic-launcher.is-horizontal{height:34px;padding:0 12px;flex-direction:row;gap:8px}
.ic-launcher.is-horizontal.is-dock-bottom{border-radius:14px 14px 0 0;border-bottom:0}
.ic-launcher.is-horizontal.is-dock-float{border-radius:999px}
.ic-launcher.is-horizontal .ic-sentinel-track{width:36px;height:5px;flex-direction:row;align-items:stretch}
.ic-launcher.is-horizontal .ic-sentinel-fill{height:100%}

.ic-sentinel-val{font-size:11px;font-weight:600;line-height:1;font-variant-numeric:tabular-nums;max-width:44px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ic-sentinel-track{border-radius:999px;background:var(--ic-track);overflow:hidden;display:flex}
.ic-sentinel-fill{border-radius:999px;transition:width 380ms var(--ic-ease),height 380ms var(--ic-ease)}
.ic-sentinel-arrow{font-size:12px;line-height:1;color:var(--ic-faint)}

.ic-toast{position:fixed;padding:6px 12px;border-radius:999px;border:1px solid var(--ic-border);background:var(--ic-toast-bg);backdrop-filter:blur(16px);box-shadow:var(--ic-shadow-launcher);font-size:12px;color:var(--ic-fg);display:flex;align-items:center;gap:6px;white-space:nowrap;-webkit-app-region:no-drag;app-region:no-drag}

.ic-panel{position:fixed;margin:0;width:384px;max-width:calc(100vw - 16px);max-height:min(74vh,calc(100vh - 64px),640px);display:flex;flex-direction:column;border-radius:16px;border:0;background:var(--ic-panel-bg);box-shadow:0 0 0 1px var(--ic-border),var(--ic-shadow-panel);overflow:hidden;-webkit-app-region:no-drag;app-region:no-drag}
.ic-panel.is-open{display:flex;opacity:1;transform:none}
.ic-panel.is-closed{display:none;opacity:0;pointer-events:none}
.ic-panel.is-dock-right{border-radius:16px 0 0 16px}
.ic-panel.is-dock-left{border-radius:0 16px 16px 0}
.ic-panel.is-dock-bottom{border-radius:16px 16px 0 0}
.ic-panel.is-dragging{box-shadow:0 0 0 1px var(--ic-border-strong),0 28px 72px rgba(0,0,0,.32)}

.ic-hairline{position:absolute;top:0;left:0;right:0;height:2px;pointer-events:none;z-index:3;opacity:.92;background:linear-gradient(90deg,transparent 5%,color-mix(in oklab,var(--ic-accent,#3E63DD) 68%,transparent) 24%,var(--ic-accent,#3E63DD) 50%,color-mix(in oklab,var(--ic-accent,#3E63DD) 68%,transparent) 76%,transparent 95%);transition:opacity 240ms ease}
.ic-cover-wrap{position:relative;height:86px;width:100%;flex:0 0 auto;overflow:hidden}
.ic-cover-img{width:100%;height:100%;object-fit:cover;display:block}
.ic-cover-scrim{position:absolute;inset:0;background:var(--ic-scrim)}
.ic-head{position:relative;display:flex;align-items:center;gap:7px;padding:10px 13px 9px;border-bottom:1px solid var(--ic-divider);cursor:grab;touch-action:none;-webkit-app-region:no-drag;app-region:no-drag;-webkit-user-select:none;user-select:none}
.ic-head:not(.has-cover){background:radial-gradient(290px 88px at 50% -20%,color-mix(in oklab,var(--ic-accent,#3E63DD) 28%,transparent),transparent 74%),linear-gradient(180deg,color-mix(in oklab,var(--ic-accent,#3E63DD) 10%,transparent) 0%,transparent 100%);border-bottom-color:color-mix(in oklab,var(--ic-accent,#3E63DD) 13%,var(--ic-divider))}
body[data-ds-dark-theme] .ic-root .ic-head:not(.has-cover){background:radial-gradient(290px 88px at 50% -20%,color-mix(in oklab,var(--ic-accent,#7C9DFF) 36%,transparent),transparent 74%),linear-gradient(180deg,color-mix(in oklab,var(--ic-accent,#7C9DFF) 13%,transparent) 0%,transparent 100%);border-bottom-color:color-mix(in oklab,var(--ic-accent,#7C9DFF) 16%,var(--ic-divider))}
.ic-head.dragging{cursor:grabbing}
.ic-head.has-cover{position:relative;margin-top:-28px;z-index:2;border-bottom-color:var(--ic-divider)}
.ic-grip{border:0;background:transparent;color:var(--ic-faint);font-size:12px;line-height:1;letter-spacing:-1px;padding:2px 4px;border-radius:5px;cursor:grab;touch-action:none;-webkit-app-region:no-drag;app-region:no-drag;-webkit-user-select:none;user-select:none;transition:background 140ms ease,color 140ms ease}
.ic-grip:hover{color:var(--ic-fg);background:var(--ic-surface-hover)}
.ic-dot{width:6px;height:6px;border-radius:50%;flex:0 0 auto;transition:transform 260ms var(--ic-ease),box-shadow 260ms var(--ic-ease)}
.ic-scope-wrap{position:relative;display:flex;align-items:center;min-width:0}
.ic-scope-pill{display:inline-flex;align-items:center;gap:4px;max-width:190px;padding:3px 9px;border-radius:999px;border:1px solid color-mix(in oklab,var(--ic-accent,#3E63DD) 24%,var(--ic-border));background:color-mix(in oklab,var(--ic-accent,#3E63DD) 6%,rgba(255,255,255,.78));backdrop-filter:blur(8px);color:color-mix(in oklab,var(--ic-accent,#3E63DD) 32%,var(--ic-fg));font-size:11.5px;font-weight:500;line-height:1.3;cursor:pointer;-webkit-app-region:no-drag;app-region:no-drag;transition:background 150ms var(--ic-ease),border-color 150ms var(--ic-ease),color 150ms var(--ic-ease),transform 120ms var(--ic-ease)}
body[data-ds-dark-theme] .ic-root .ic-scope-pill{border-color:color-mix(in oklab,var(--ic-accent,#7C9DFF) 30%,var(--ic-border));background:color-mix(in oklab,var(--ic-accent,#7C9DFF) 10%,rgba(255,255,255,.04));color:color-mix(in oklab,var(--ic-accent,#7C9DFF) 28%,var(--ic-fg))}
.ic-scope-pill:hover{background:color-mix(in oklab,var(--ic-accent,#3E63DD) 11%,rgba(255,255,255,.9));border-color:color-mix(in oklab,var(--ic-accent,#3E63DD) 40%,var(--ic-border))}
body[data-ds-dark-theme] .ic-root .ic-scope-pill:hover{background:color-mix(in oklab,var(--ic-accent,#7C9DFF) 16%,rgba(255,255,255,.06));border-color:color-mix(in oklab,var(--ic-accent,#7C9DFF) 46%,var(--ic-border))}
.ic-scope-pill:active{transform:scale(0.97)}
.ic-scope-pill.is-writable-global{border-color:color-mix(in oklab,var(--ic-accent,#12805C) 44%,var(--ic-border));background:color-mix(in oklab,var(--ic-accent,#12805C) 11%,rgba(255,255,255,.78));color:color-mix(in oklab,var(--ic-accent,#12805C) 68%,var(--ic-fg))}
body[data-ds-dark-theme] .ic-root .ic-scope-pill.is-writable-global{border-color:color-mix(in oklab,var(--ic-accent,#5BCF9C) 48%,var(--ic-border));background:color-mix(in oklab,var(--ic-accent,#5BCF9C) 14%,rgba(255,255,255,.04));color:color-mix(in oklab,var(--ic-accent,#5BCF9C) 64%,var(--ic-fg))}
.ic-scope-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ic-scope-caret{font-size:9px;opacity:.65}

.ic-scope-menu{position:fixed;width:284px;max-width:calc(100vw - 16px);overflow:auto;padding:8px;border-radius:12px;border:1px solid var(--ic-border);background:var(--ic-menu-bg);color:var(--ic-fg);box-shadow:var(--ic-shadow-menu);z-index:1005;display:flex;flex-direction:column;gap:5px;-webkit-app-region:no-drag;app-region:no-drag}
.ic-panel-toast{margin:8px 12px 0;padding:6px 10px;border-radius:8px;border:1px solid var(--ic-border);background:var(--ic-surface);font-size:11.5px;color:var(--ic-fg);display:flex;align-items:center;gap:6px}
.ic-upgrade-bar{margin:8px 12px 0;padding:9px 11px;border-radius:10px;border:1px solid var(--ic-border);background:var(--ic-surface);display:flex;flex-direction:column;gap:7px;min-width:0}
.ic-upgrade-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.ic-upgrade-title{font-size:11.5px;font-weight:600;color:var(--ic-fg);line-height:1.35}
.ic-upgrade-desc{font-size:10.5px;color:var(--ic-muted);line-height:1.4}
.ic-upgrade-actions{display:flex;align-items:center;gap:6px}
.ic-upgrade-btn{padding:4px 10px;border-radius:7px;border:1px solid var(--ic-border);background:transparent;color:var(--ic-fg);font-size:11px;font-weight:500;cursor:pointer;transition:background 140ms var(--ic-ease),border-color 140ms var(--ic-ease),transform 110ms var(--ic-ease)}
.ic-upgrade-btn:hover:not(:disabled){background:var(--ic-surface-hover)}
.ic-upgrade-btn:active:not(:disabled){transform:scale(0.97)}
.ic-upgrade-btn:disabled{opacity:.5;cursor:not-allowed}
.ic-upgrade-btn.is-primary{border-color:color-mix(in oklab,var(--ic-accent,#3E63DD) 40%,var(--ic-border));background:color-mix(in oklab,var(--ic-accent,#3E63DD) 12%,transparent);color:var(--ic-fg)}
.ic-legacy-bar{margin:8px 12px 0;padding:6px 10px;border-radius:8px;border:1px solid var(--ic-global-ro-border);background:var(--ic-global-ro-bg);color:var(--ic-global-ro-fg);font-size:11px;line-height:1.35;text-align:left;cursor:pointer;transition:filter 140ms ease,transform 110ms var(--ic-ease)}
.ic-legacy-bar:hover{filter:brightness(1.04)}
.ic-legacy-bar:active{transform:scale(0.985)}
.ic-scope-secondary-btn{width:100%;margin-top:2px;padding:5px 9px;border-radius:7px;border:1px solid var(--ic-border);background:var(--ic-surface);color:var(--ic-muted);font-size:11px;line-height:1.35;text-align:left;cursor:pointer;transition:background 140ms var(--ic-ease),color 140ms var(--ic-ease)}
.ic-scope-secondary-btn:hover:not(:disabled){background:var(--ic-surface-hover);color:var(--ic-fg)}
.ic-scope-secondary-btn:disabled{opacity:.5;cursor:not-allowed}
.ic-scope-brand{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 6px 6px;margin-bottom:1px;border-bottom:1px solid var(--ic-divider)}
.ic-scope-brand-name{font-size:11px;font-weight:600;letter-spacing:.01em;color:var(--ic-fg)}
.ic-scope-brand-by{font-size:10px;color:var(--ic-faint)}
.ic-scope-heading{font-size:10.5px;color:var(--ic-faint);padding:2px 6px 2px}
.ic-scope-opt{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;padding:7px 8px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--ic-fg);text-align:left;cursor:pointer;transition:background 140ms var(--ic-ease),border-color 140ms var(--ic-ease),transform 110ms var(--ic-ease)}
.ic-scope-opt:hover:not(:disabled){background:var(--ic-surface-hover)}
.ic-scope-opt:active:not(:disabled){transform:scale(0.985)}
.ic-scope-opt.is-active{background:color-mix(in oklab,var(--ic-accent,#3E63DD) 10%,transparent);border-color:color-mix(in oklab,var(--ic-accent,#3E63DD) 34%,transparent)}
.ic-scope-opt:disabled{opacity:.42;cursor:not-allowed}
.ic-scope-opt-title{font-size:12px;font-weight:500}
.ic-scope-opt-sub{font-size:10.5px;color:var(--ic-muted)}
.ic-scope-grant-box{margin-top:4px;padding-top:7px;border-top:1px solid var(--ic-divider);display:flex;flex-direction:column;gap:5px}
.ic-scope-grant-btn{width:100%;padding:6px 10px;border-radius:8px;border:1px solid var(--ic-global-rw-border);background:var(--ic-global-rw-bg);color:var(--ic-global-rw-fg);font-size:11.5px;font-weight:500;cursor:pointer;transition:filter 140ms ease,transform 110ms var(--ic-ease)}
.ic-scope-grant-btn:hover:not(:disabled){filter:brightness(1.06)}
.ic-scope-grant-btn:active:not(:disabled){transform:scale(0.98)}
.ic-scope-grant-btn.is-granted{border-color:var(--ic-global-ro-border);background:var(--ic-global-ro-bg);color:var(--ic-global-ro-fg)}
.ic-scope-grant-hint{font-size:10.5px;line-height:1.45;color:var(--ic-muted);padding:0 2px}
.ic-scope-err{font-size:11px;line-height:1.45;color:var(--ic-err-fg);background:var(--ic-err-bg);border:1px solid var(--ic-err-border);border-radius:8px;padding:6px 8px}
.ic-scope-foot{margin-top:2px;padding-top:6px;border-top:1px solid var(--ic-divider);display:flex;justify-content:flex-end}
.ic-scope-settings-link{border:0;background:transparent;color:var(--ic-link-fg);font-size:11px;cursor:pointer;padding:2px 4px;border-radius:6px;transition:background 140ms ease}
.ic-scope-settings-link:hover{background:var(--ic-link-hover)}

.ic-rev{margin-left:auto;font-size:10.5px;color:var(--ic-faint);font-variant-numeric:tabular-nums}
.ic-x{width:24px;height:24px;border-radius:7px;border:0;background:transparent;color:var(--ic-muted);font-size:15px;line-height:1;cursor:pointer;flex:0 0 auto;-webkit-app-region:no-drag;app-region:no-drag;transition:background 140ms ease,color 140ms ease,transform 110ms var(--ic-ease)}
.ic-x:hover{background:var(--ic-surface-hover);color:var(--ic-fg)}
.ic-x:active{transform:scale(0.92)}

.ic-body{padding:15px 17px 17px;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;display:flex;flex-direction:column;gap:12px;scrollbar-width:thin;background:radial-gradient(300px 58px at 50% 0%,color-mix(in oklab,var(--ic-accent,#3E63DD) 6.5%,transparent),transparent 76%)}
body[data-ds-dark-theme] .ic-root .ic-body{background:radial-gradient(300px 58px at 50% 0%,color-mix(in oklab,var(--ic-accent,#7C9DFF) 8.5%,transparent),transparent 76%)}
.ic-body-grow,.ic-program{min-width:0;width:100%}
.ic-body::-webkit-scrollbar{width:6px}
.ic-body::-webkit-scrollbar-thumb{background:var(--ic-border);border-radius:3px}
.ic-program.is-switching{opacity:.6;pointer-events:none}
/* openui resolves its neutral colours through --iui-*. Keep explicit light & dark
   blocks so the panel stays high-contrast regardless of stylesheet load order. */
.ic-program.dsh-openui{
  color-scheme:light;
  font-size:12.5px;line-height:1.6;color:#171A21;
  --iui-canvas:transparent;
  --iui-ink:#171A21;
  --iui-ink-hover:#0B0D12;
  --iui-on-ink:#FFFFFF;
  --iui-muted:rgba(23,26,33,.58);
  --iui-faint:rgba(23,26,33,.42);
  --iui-border:rgba(15,23,42,.075);
  --iui-border-strong:rgba(15,23,42,.14);
  --iui-surface:rgba(15,23,42,.032);
  --iui-surface-strong:rgba(15,23,42,.06);
  --iui-surface-hover:rgba(23,26,33,.065);
  --iui-hover:rgba(23,26,33,.045);
  --iui-pressed:rgba(23,26,33,.08);
  --iui-focus:#171A21;
  --iui-ring:#171A21;
  --iui-range-thumb:#171A21;
  --iui-range-track:rgba(23,26,33,.09);
  --iui-shadow:0 4px 20px rgba(15,23,42,.12);
  --iui-shadow-sm:0 1px 3px rgba(15,23,42,.10);
  --iui-segmented-active:#FFFFFF;
  --iui-segmented-shadow:0 1px 2px rgba(15,23,42,.08), 0 0 0 0.5px rgba(15,23,42,.06);
  --iui-badge-neutral-soft:rgba(15,23,42,.055);
}
body[data-ds-dark-theme] .ic-root .ic-program.dsh-openui,
.ic-program.dsh-openui[data-theme="dark"]{
  color-scheme:dark;
  color:#F2F2F4;
  --iui-canvas:transparent;
  --iui-ink:#F2F2F4;
  --iui-ink-hover:#FFFFFF;
  --iui-on-ink:#0F1116;
  --iui-muted:rgba(237,240,247,.62);
  --iui-faint:rgba(237,240,247,.44);
  --iui-border:rgba(255,255,255,.085);
  --iui-border-strong:rgba(255,255,255,.16);
  --iui-surface:rgba(255,255,255,.042);
  --iui-surface-strong:rgba(255,255,255,.075);
  --iui-surface-hover:rgba(255,255,255,.075);
  --iui-hover:rgba(255,255,255,.05);
  --iui-pressed:rgba(255,255,255,.08);
  --iui-focus:#EDF0F7;
  --iui-ring:#EDF0F7;
  --iui-range-thumb:#EDF0F7;
  --iui-range-track:rgba(255,255,255,.08);
  --iui-shadow:0 4px 20px rgba(0,0,0,.35);
  --iui-shadow-sm:0 1px 3px rgba(0,0,0,.30);
  --iui-segmented-active:rgba(255,255,255,.11);
  --iui-segmented-shadow:0 1px 2px rgba(0,0,0,.38), inset 0 0.5px 0 rgba(255,255,255,.10);
  --iui-badge-neutral-soft:rgba(255,255,255,.08);
}
.ic-program .iui-title{font-family:var(--ic-serif);font-weight:600;letter-spacing:-0.015em;}
.ic-program .iui-title-md{font-size:19px;line-height:1.32;}
.ic-program .iui-text-lg.iui-weight-semibold,
.ic-program .iui-text-md.iui-weight-semibold{font-family:var(--ic-serif);font-size:17px;line-height:1.25;letter-spacing:-0.01em;}
.ic-program .iui-text-lg.iui-weight-semibold{font-size:18px;}
.ic-program .iui-segmented{background:transparent;padding:0;gap:4px;border-radius:0;}
.ic-program .iui-segmented.iui-block{display:inline-flex;align-self:flex-start;}
.ic-program .iui-segmented > button{flex:0 0 auto;padding:4px 11px;border-radius:999px;font-size:12.5px;color:var(--iui-muted);}
.ic-program .iui-segmented > button.is-selected{background:var(--iui-surface-strong);color:var(--iui-ink);font-weight:600;box-shadow:none;}
.ic-program .iui-grid:not(:has(.iui-svg)){gap:12px 14px !important;padding-top:4px;border-top:0;}
.ic-program .iui-grid:not(:has(.iui-svg)) > *{position:relative;padding:9px 4px 4px 0;border-top:1px solid var(--iui-border);border-left:0;transition:border-color 180ms ease;}
.ic-program .iui-grid:not(:has(.iui-svg)) > *::before{content:"";position:absolute;top:-1px;left:0;width:16px;height:1.5px;border-radius:999px;background:color-mix(in oklab,var(--ic-accent,var(--iui-faint)) 46%,transparent);transition:width 220ms var(--ic-ease),background 220ms ease;}
.ic-program .iui-grid:not(:has(.iui-svg)) > *:hover{border-top-color:color-mix(in oklab,var(--ic-accent,var(--iui-border-strong)) 26%,var(--iui-border));}
.ic-program .iui-grid:not(:has(.iui-svg)) > *:hover::before{width:32px;background:var(--ic-accent,var(--iui-ink));}
.ic-program .iui-quote{padding-left:14px;}
.ic-program .iui-quote::before{display:none;}
.ic-program .iui-quote > p{font-size:13.5px;line-height:1.55;}
.ic-program .iui-list{gap:4px;font-size:13px;line-height:1.56;}
.ic-program .iui-list:not(.iui-list-status) > li{padding:4px 8px;margin:0 -8px;border-radius:8px;transition:background 130ms ease;}
.ic-program .iui-list:not(.iui-list-status) > li:hover{background:var(--iui-hover);}
.ic-program .iui-list-bullet:not(.iui-timeline):not(.iui-list-wide) > li{grid-template-columns:10px minmax(0,1fr);column-gap:7px;}
.ic-program .iui-list-bullet .iui-list-marker:empty::before{width:4px;height:4px;background:color-mix(in oklab,var(--ic-accent,var(--iui-faint)) 55%,var(--iui-faint));}
.ic-program .iui-code{padding:0 3px;border-radius:3px;background:color-mix(in oklab,var(--iui-ink) 5%,transparent);font-size:0.87em;overflow-wrap:anywhere;}
.ic-program .iui-pressable:has(> .iui-row){padding:5px 8px;margin:0 -8px;border-radius:8px;}
.ic-program .iui-divider{margin:6px 0;}
.ic-program > *{max-width:100%}
@media (forced-colors: active){.ic-panel{outline:1px solid CanvasText}}
.ic-warn{font-size:11px;line-height:1.6;color:var(--ic-muted);padding:10px 12px;border-radius:10px;border:1px dashed var(--ic-border)}
.ic-warn b{color:var(--ic-warn-b);font-weight:600}

@media (prefers-reduced-motion: no-preference){
  .ic-panel.is-open{
    transition:opacity 220ms var(--ic-ease),transform 240ms var(--ic-ease),box-shadow 220ms var(--ic-ease),display 240ms;
    transition-behavior:allow-discrete;
  }
  .ic-panel.is-closed{
    transition:opacity 200ms var(--ic-ease),transform 220ms var(--ic-ease),display 220ms;
    transition-behavior:allow-discrete;
  }
  .ic-panel.is-dock-right.is-closed{transform:translateX(14px) scale(0.96)}
  .ic-panel.is-dock-left.is-closed{transform:translateX(-14px) scale(0.96)}
  .ic-panel.is-dock-bottom.is-closed{transform:translateY(14px) scale(0.96)}
  .ic-panel.is-dock-float.is-closed{transform:translateY(10px) scale(0.96)}
  @starting-style{
    .ic-panel.is-open.is-dock-right{opacity:0;transform:translateX(14px) scale(0.96)}
    .ic-panel.is-open.is-dock-left{opacity:0;transform:translateX(-14px) scale(0.96)}
    .ic-panel.is-open.is-dock-bottom{opacity:0;transform:translateY(14px) scale(0.96)}
    .ic-panel.is-open.is-dock-float{opacity:0;transform:translateY(10px) scale(0.96)}
  }
  .ic-panel.is-snapping:not(.is-dragging),
  .ic-launcher.is-snapping:not(.dragging){
    transition:left 280ms var(--ic-ease),top 280ms var(--ic-ease),border-radius 220ms var(--ic-ease);
  }
  .ic-panel.is-dragging{transform:scale(1.01)}
  .ic-launcher{animation:ic-launcher-in 200ms var(--ic-ease) both}
  .ic-launcher:active{transform:scale(0.96)}
  .ic-scope-menu[data-dir="down"]{animation:ic-menu-down 180ms var(--ic-ease) both;transform-origin:top left}
  .ic-scope-menu[data-dir="up"]{animation:ic-menu-up 180ms var(--ic-ease) both;transform-origin:bottom left}
  .ic-panel-toast,.ic-toast{animation:ic-rise 200ms var(--ic-ease) both}
  .ic-panel.is-pulsing .ic-dot,.ic-launcher.is-pulsing .ic-dot{animation:ic-dot-pulse 640ms var(--ic-ease) 1}
  .ic-panel.is-pulsing .ic-hairline{opacity:1}
}
@media (prefers-reduced-motion: reduce){
  .ic-panel,.ic-launcher,.ic-scope-menu,.ic-toast,.ic-panel-toast{animation:none;transition:none}
}

@keyframes ic-rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes ic-launcher-in{from{opacity:0;transform:scale(0.9)}to{opacity:1;transform:none}}
@keyframes ic-menu-down{from{opacity:0;transform:translateY(-6px) scale(0.96)}to{opacity:1;transform:none}}
@keyframes ic-menu-up{from{opacity:0;transform:translateY(6px) scale(0.96)}to{opacity:1;transform:none}}
@keyframes ic-dot-pulse{
  0%{transform:scale(1);box-shadow:0 0 0 0 currentColor}
  45%{transform:scale(1.45);box-shadow:0 0 0 6px transparent}
  100%{transform:scale(1);box-shadow:none}
}
`
