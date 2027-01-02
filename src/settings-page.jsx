/**
 * Native DSH Plugin Configuration page (`plugins.bundle.config`, key `daybreak-for-dsh`).
 *
 * Written in plain everyday Chinese for normal users:
 *   - Where new conversations save notes by default
 *   - Safety locks and custom look for the shared status panel
 *   - Browse, copy, or clean up saved notes across conversations
 */
import { createElement as h, useEffect, useState, useCallback, useRef } from 'react'
import { formatShortDateTime, getLocale, localizeMemoryLabel, t, useLocale } from './i18n'

const SETTINGS_ROUTE = '/plugins/immersive-companion/settings'
const LEDGER_ROUTE = '/plugins/immersive-companion/ledger'
const GLOBAL_META_ROUTE = '/plugins/immersive-companion/global-meta'
const IMPORT_ROUTE = '/plugins/immersive-companion/import'
const CLEAR_ROUTE = '/plugins/immersive-companion/clear'
const MEMORY_CONSOLIDATE_ROUTE = '/plugins/immersive-companion/memory/consolidate'
const MEMORY_SESSION_ROUTE = '/plugins/immersive-companion/memory/session'
const MEMORY_LEGACY_UNASSIGNED_ROUTE = '/plugins/immersive-companion/memory/legacy-unassigned'
const MEMORY_LEGACY_CLAIM_ROUTE = '/plugins/immersive-companion/memory/legacy-claim'
const MEMORY_UPGRADE_CONSENT_ROUTE = '/plugins/immersive-companion/memory/upgrade-consent'

const TONE_OPTIONS = [
  ['', 'settings.tone.auto'],
  ['neutral', 'settings.tone.neutral'],
  ['emerald', 'settings.tone.emerald'],
  ['amber', 'settings.tone.amber'],
  ['pink', 'settings.tone.pink'],
  ['purple', 'settings.tone.purple'],
]

const COVER_PRESETS = [
  ['', 'settings.cover.none'],
  ['preset:night', 'settings.cover.night'],
  ['preset:grid', 'settings.cover.grid'],
  ['preset:dusk', 'settings.cover.dusk'],
  ['preset:aurora', 'settings.cover.aurora'],
]

const DENSITY_OPTIONS = [
  ['rich', 'settings.density.richTitle', 'settings.density.richDesc'],
  ['balanced', 'settings.density.balancedTitle', 'settings.density.balancedDesc'],
  ['minimal', 'settings.density.minimalTitle', 'settings.density.minimalDesc'],
]

const SMART_UI_MODE_OPTIONS = [
  ['full', 'settings.smartUiMode.fullTitle', 'settings.smartUiMode.fullDesc'],
  ['coexist', 'settings.smartUiMode.coexistTitle', 'settings.smartUiMode.coexistDesc'],
  ['companion_only', 'settings.smartUiMode.companionOnlyTitle', 'settings.smartUiMode.companionOnlyDesc'],
]

function scopeBadge(scope, locale = getLocale()) {
  if (scope === 'global') return t('settings.scopeBadge.global', undefined, locale)
  if (scope === 'project') return t('settings.scopeBadge.project', undefined, locale)
  if (scope === 'session') return t('settings.scopeBadge.session', undefined, locale)
  return t('settings.scopeBadge.other', undefined, locale)
}

function friendlyLedgerTitle(item, locale = getLocale()) {
  if (!item) return ''
  if (item.scope === 'global') {
    return item.label ? localizeMemoryLabel(item.label, locale) : t('brand.reverieMemory', undefined, locale)
  }
  if (item.scope === 'project') {
    return item.label ? localizeMemoryLabel(item.label, locale) : t('settings.ledger.projectFallback', undefined, locale)
  }
  if (item.scope === 'session') {
    const rawId = String(item.ledgerId || '').replace(/^session:/, '')
    const shortId = rawId.replace(/^session-/, '').slice(0, 6)
    return t('settings.ledger.sessionTitle', { id: shortId || t('settings.ledger.sessionDefaultId', undefined, locale) }, locale)
  }
  return item.label ? localizeMemoryLabel(item.label, locale) : item.ledgerId
}

function friendlySessionTag(sessionId, locale = getLocale()) {
  const clean = String(sessionId || '').replace(/^session-/, '')
  return t('settings.sessionTag', { id: clean.slice(0, 8) || t('settings.sessionTagFallbackId', undefined, locale) }, locale)
}

function formatMemoryTime(ts, locale = getLocale()) {
  return formatShortDateTime(ts, locale)
}

function formatTypeLabel(type, locale = getLocale()) {
  switch (type) {
    case 'number':
      return t('settings.type.number', undefined, locale)
    case 'text':
      return t('settings.type.text', undefined, locale)
    case 'set':
      return t('settings.type.set', undefined, locale)
    case 'record':
      return t('settings.type.record', undefined, locale)
    case 'progress':
      return t('settings.type.progress', undefined, locale)
    case 'series':
      return t('settings.type.series', undefined, locale)
    case 'deadline':
      return t('settings.type.deadline', undefined, locale)
    default:
      return t('settings.type.default', undefined, locale)
  }
}

function formatValuePreview(type, value, max, locale = getLocale()) {
  if (value === null || value === undefined) return t('settings.val.none', undefined, locale)
  if (type === 'number') return max ? String(value) + ' / ' + String(max) : String(value)
  if (type === 'text') return localizeMemoryLabel(String(value), locale)
  if (type === 'set' && Array.isArray(value)) {
    if (value.length === 0) return t('settings.val.empty', undefined, locale)
    const joined = value.slice(0, 3).join(t('settings.val.setEllipsis', undefined, locale)) + (value.length > 3 ? '…' : '')
    return t('settings.val.setPreview', { count: value.length, items: joined }, locale)
  }
  if (type === 'record' && typeof value === 'object') {
    return Object.entries(value)
      .map(([k, v]) => localizeMemoryLabel(k, locale) + ' ' + v)
      .join(' · ')
  }
  if (type === 'progress' && typeof value === 'object') {
    const cur = value.current ?? 0
    const tot = value.total ?? 0
    const ok = value.correct ?? 0
    return t('settings.val.progressPreview', { current: cur, total: tot, correct: ok }, locale)
  }
  if (type === 'series' && Array.isArray(value)) {
    return t('settings.val.seriesPreview', { count: value.length, latest: value[value.length - 1] ?? '—' }, locale)
  }
  if (type === 'deadline') {
    return formatShortDateTime(value, locale) || String(value)
  }
  return String(value)
}

function formatOpLabel(op, locale = getLocale()) {
  switch (op) {
    case 'set':
      return t('settings.op.set', undefined, locale)
    case 'inc':
      return t('settings.op.inc', undefined, locale)
    case 'add':
      return t('settings.op.add', undefined, locale)
    case 'removeItem':
      return t('settings.op.removeItem', undefined, locale)
    case 'incField':
      return t('settings.op.incField', undefined, locale)
    case 'advance':
      return t('settings.op.advance', undefined, locale)
    case 'append':
      return t('settings.op.append', undefined, locale)
    case 'remove':
      return t('settings.op.remove', undefined, locale)
    case 'settle':
      return t('settings.op.settle', undefined, locale)
    case 'import':
      return t('settings.op.import', undefined, locale)
    default:
      return t('settings.op.default', undefined, locale)
  }
}

function friendlyErrorText(err, locale = getLocale()) {
  const msg = String((err && err.message) || err || '')
  if (msg.includes('workspace_busy')) return t('settings.memory.consolidateBusy', undefined, locale)
  if (msg.includes('retry_backoff')) return t('settings.memory.consolidateBackoff', undefined, locale)
  if (msg.includes('cooldown_deferred')) return t('settings.memory.consolidateCooldown', undefined, locale)
  if (msg.includes('memory-board-disabled')) return t('panel.err.memoryDisabled', undefined, locale)
  if (msg.includes('partial-capture-failure')) return t('settings.memory.consolidatePartial', undefined, locale)
  if (/\bquota\b|rate.?limit|429/i.test(msg)) return t('settings.err.quotaExceeded', undefined, locale)
  if (msg.includes('AUTH')) return t('settings.err.authFailed', undefined, locale)
  if (msg.includes('INVALID_REQUEST')) return t('settings.err.modelRejected', undefined, locale)
  if (msg.includes('provider_unavailable') || msg.includes('no_registered_model')) {
    return t('settings.err.providerUnavailable', undefined, locale)
  }
  if (msg.includes('invalid_custom_endpoint') || msg.includes('custom_endpoint_missing')) {
    return t('settings.err.invalidCustomEndpoint', undefined, locale)
  }
  if (msg.includes('python-missing')) return t('settings.err.pythonMissing', undefined, locale)
  if (msg.includes('key_read_error') || msg.includes('invalid_key_target')) {
    return t('settings.err.keyReadError', undefined, locale)
  }
  if (msg.includes('revision-conflict')) return t('settings.err.revisionConflict', undefined, locale)
  if (msg.includes('Failed to fetch') || msg.includes('NetworkError')) return t('settings.err.network', undefined, locale)
  if (msg.includes('mempipe') || msg.includes('unavailable')) return t('settings.err.mempipeBusy', undefined, locale)
  if (msg.includes('origin-rejected')) return t('settings.err.originRejected', undefined, locale)
  if (locale === 'zh' && /[\u4e00-\u9fa5]/.test(msg)) return msg
  if (locale === 'en' && msg && !/[\u4e00-\u9fa5]/.test(msg) && !/^[a-z0-9_-]+$/i.test(msg)) return msg
  if (msg && /[\u4e00-\u9fa5]/.test(msg)) {
    const localized = localizeMemoryLabel(msg, locale)
    if (localized !== msg) return localized
  }
  return t('settings.err.generic', undefined, locale)
}

export function SettingsPage(props) {
  if (props && props.view === 'summary') {
    return h('span', null, t('brand.summary'))
  }

  const locale = useLocale()
  const localeRef = useRef(locale)
  localeRef.current = locale

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState({ kind: '', text: '' })
  const [guideOpen, setGuideOpen] = useState(true)
  const [hostDiagOpen, setHostDiagOpen] = useState(false)
  const [hostDiagnostics, setHostDiagnostics] = useState(null)

  const [settings, setSettings] = useState({
    defaultScope: 'session',
    globalPresetWhitelistEnabled: false,
    globalPresetWhitelist: [],
    lockGlobalUnderscoreKeys: true,
    proactiveAssist: true,
    autoSyncNativeTasks: true,
    uiDensity: 'balanced',
    smartUiMode: 'full',
    devDiagnostics: false,
    memoryBoardEnabled: true,
    memoryBoardSource: 'auto',
    memoryToolsEnabled: true,
    memoryBudgetTokens: 2500,
    memoryRecentEnabled: true,
    memoryRecentConsentState: 'confirmed',
    memoryRecentBudgetTokens: 768,
    memoryGlobalProfileEnabled: true,
    memoryScopeMode: 'project',
    memoryRetentionDays: 30,
    memoryModelMode: 'dsh',
    memoryExtractProvider: '',
    memoryExtractModel: '',
    memoryConsolidateProvider: '',
    memoryConsolidateModel: '',
    memoryCustomBaseUrl: '',
    memoryCustomExtractModel: '',
    memoryCustomConsolidateModel: '',
  })
  const [memoryBoard, setMemoryBoard] = useState({
    enabled: true,
    localEnabled: true,
    source: 'builtin',
    externalConnected: false,
  })
  const [memoryStats, setMemoryStats] = useState({
    available: false,
    rolloutCount: 0,
    summaryChars: 0,
    itemCount: 0,
    hasRealContent: false,
    lastUpdatedAt: null,
    lastErrorCode: null,
    lastErrorAt: null,
    failedJobCount: 0,
    consolidating: false,
  })
  const [llmModels, setLlmModels] = useState([])
  const [hasCustomApiKey, setHasCustomApiKey] = useState(false)
  const [customKeyInput, setCustomKeyInput] = useState('')
  const [customDraft, setCustomDraft] = useState({
    memoryCustomBaseUrl: '',
    memoryCustomExtractModel: '',
    memoryCustomConsolidateModel: '',
  })
  const [consolidating, setConsolidating] = useState(false)
  const [pendingUpgradeConfirm, setPendingUpgradeConfirm] = useState(false)
  const [legacyUnassignedCount, setLegacyUnassignedCount] = useState(0)
  const [legacyOpen, setLegacyOpen] = useState(false)
  const [legacyItems, setLegacyItems] = useState([])
  const [legacyTargets, setLegacyTargets] = useState([])
  const [legacyTargetScope, setLegacyTargetScope] = useState('')
  const [presets, setPresets] = useState([])
  const [ledgers, setLedgers] = useState([])
  const [bindings, setBindings] = useState([])
  const [manualPreset, setManualPreset] = useState('')
  const [showEmptySessions, setShowEmptySessions] = useState(false)

  const [selectedLedgerId, setSelectedLedgerId] = useState('global:default')
  const selectedLedgerIdRef = useRef('global:default')
  selectedLedgerIdRef.current = selectedLedgerId
  const [ledgerDetail, setLedgerDetail] = useState(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [selectedKeys, setSelectedKeys] = useState([])
  const [copyTarget, setCopyTarget] = useState('global:default')
  const [conflictMode, setConflictMode] = useState('skip')

  const detailReqGenRef = useRef(0)
  const refreshReqGenRef = useRef(0)
  const detailAbortRef = useRef(null)
  const refreshAbortRef = useRef(null)
  const mountedRef = useRef(true)

  const [metaOpen, setMetaOpen] = useState(false)
  const [metaDraft, setMetaDraft] = useState({
    _title: '',
    _subtitle: '',
    _badge: '',
    _tone: '',
    _cover: '',
    _action: '',
  })

  const [confirmClearId, setConfirmClearId] = useState('')

  const abortDetailFetch = () => {
    const ctrl = detailAbortRef.current
    if (ctrl) {
      detailAbortRef.current = null
      try {
        ctrl.abort()
      } catch {
        /* ignore abort errors */
      }
    }
  }

  const abortRefreshFetch = () => {
    const ctrl = refreshAbortRef.current
    if (ctrl) {
      refreshAbortRef.current = null
      try {
        ctrl.abort()
      } catch {
        /* ignore abort errors */
      }
    }
  }

  const showNotice = (kind, text) => {
    setNotice({ kind, text })
  }

  const refreshAll = useCallback(async (focusLedger) => {
    const startSelected = selectedLedgerIdRef.current
    const refreshGen = ++refreshReqGenRef.current
    abortRefreshFetch()
    const refreshAc = typeof AbortController === 'function' ? new AbortController() : null
    refreshAbortRef.current = refreshAc
    try {
      const res = await fetch(SETTINGS_ROUTE + '?locale=' + encodeURIComponent(localeRef.current || 'zh-CN'), {
        cache: 'no-store',
        signal: refreshAc ? refreshAc.signal : undefined,
      })
      const data = await res.json()
      if (!mountedRef.current || refreshGen !== refreshReqGenRef.current || (refreshAc && refreshAc.signal.aborted)) {
        return
      }
      if (!res.ok || data.ok === false) throw new Error(data.error || t('settings.err.loadFailed', undefined, localeRef.current))
      if (data.settings) {
        setSettings(data.settings)
        setCustomDraft({
          memoryCustomBaseUrl: data.settings.memoryCustomBaseUrl || '',
          memoryCustomExtractModel: data.settings.memoryCustomExtractModel || '',
          memoryCustomConsolidateModel: data.settings.memoryCustomConsolidateModel || '',
        })
      }
      if (data.memoryBoard) setMemoryBoard(data.memoryBoard)
      if (data.memoryStats) setMemoryStats(data.memoryStats)
      if (data.hostDiagnostics) setHostDiagnostics(data.hostDiagnostics)
      setLlmModels(Array.isArray(data.llmModels) ? data.llmModels : [])
      setHasCustomApiKey(Boolean(data.hasCustomApiKey))
      setPendingUpgradeConfirm(Boolean(data.pendingUpgradeConfirm))
      setLegacyUnassignedCount(Number(data.legacyUnassignedCount) || 0)
      setPresets(Array.isArray(data.presets) ? data.presets : [])
      const ledgerList = Array.isArray(data.ledgers) ? data.ledgers : []
      setLedgers(ledgerList)
      setBindings(Array.isArray(data.bindings) ? data.bindings : [])

      const userSwitchedDuringLoad = selectedLedgerIdRef.current !== startSelected
      const targetId = userSwitchedDuringLoad
        ? selectedLedgerIdRef.current
        : focusLedger || selectedLedgerIdRef.current || (ledgerList[0] && ledgerList[0].ledgerId) || 'global:default'
      selectedLedgerIdRef.current = targetId
      setSelectedLedgerId(targetId)
      const fallbackTarget = ledgerList.find((l) => l.ledgerId !== targetId && (l.scope === 'global' || l.scope === 'project'))
      if (fallbackTarget) {
        setCopyTarget((cur) => (cur === targetId ? fallbackTarget.ledgerId : cur))
      }

      if (targetId !== startSelected) {
        setLedgerDetail(null)
        setSelectedKeys([])
        setConfirmClearId('')
      }

      const detailGen = ++detailReqGenRef.current
      abortDetailFetch()
      const detailAc = typeof AbortController === 'function' ? new AbortController() : null
      detailAbortRef.current = detailAc
      setDetailLoading(true)

      const detailPromise = (async () => {
        try {
          const detailRes = await fetch(LEDGER_ROUTE + '?ledgerId=' + encodeURIComponent(targetId) + '&history=25', {
            cache: 'no-store',
            signal: detailAc ? detailAc.signal : undefined,
          })
          if (
            !mountedRef.current ||
            detailGen !== detailReqGenRef.current ||
            selectedLedgerIdRef.current !== targetId ||
            (detailAc && detailAc.signal.aborted)
          ) {
            return
          }
          if (detailRes.ok) {
            const detail = await detailRes.json().catch(() => null)
            if (
              !mountedRef.current ||
              detailGen !== detailReqGenRef.current ||
              selectedLedgerIdRef.current !== targetId ||
              (detailAc && detailAc.signal.aborted)
            ) {
              return
            }
            if (detail && detail.ok !== false && detail.ledgerId === targetId) {
              setLedgerDetail(detail)
              const visibleKeys = Object.keys(detail.assets || {}).filter((k) => k.charAt(0) !== '_')
              setSelectedKeys(visibleKeys)
            }
          }
        } catch {
          /* ignore aborted/transient detail fetch */
        } finally {
          if (detailAbortRef.current === detailAc) detailAbortRef.current = null
          if (mountedRef.current && detailGen === detailReqGenRef.current) {
            setDetailLoading(false)
          }
        }
      })()

      const globalPromise = (async () => {
        try {
          const globalRes = await fetch(LEDGER_ROUTE + '?ledgerId=' + encodeURIComponent('global:default') + '&history=5', {
            cache: 'no-store',
            signal: refreshAc ? refreshAc.signal : undefined,
          })
          if (
            !mountedRef.current ||
            refreshGen !== refreshReqGenRef.current ||
            (refreshAc && refreshAc.signal.aborted)
          ) {
            return
          }
          if (globalRes.ok) {
            const gDetail = await globalRes.json().catch(() => null)
            if (
              !mountedRef.current ||
              refreshGen !== refreshReqGenRef.current ||
              (refreshAc && refreshAc.signal.aborted) ||
              !gDetail
            ) {
              return
            }
            const gAssets = gDetail.assets || {}
            setMetaDraft({
              _title: (gAssets._title && gAssets._title.value) || '',
              _subtitle: (gAssets._subtitle && gAssets._subtitle.value) || '',
              _badge: (gAssets._badge && gAssets._badge.value) || '',
              _tone: (gAssets._tone && gAssets._tone.value) || '',
              _cover: (gAssets._cover && gAssets._cover.value) || '',
              _action: (gAssets._action && gAssets._action.value) || '',
            })
          }
        } catch {
          /* ignore aborted global meta fetch */
        }
      })()

      await Promise.all([detailPromise, globalPromise])
    } catch (err) {
      const wasAborted = Boolean((refreshAc && refreshAc.signal.aborted) || (err && err.name === 'AbortError'))
      if (!wasAborted && mountedRef.current && refreshGen === refreshReqGenRef.current) {
        showNotice('error', friendlyErrorText(err, localeRef.current))
      }
    } finally {
      if (refreshAbortRef.current === refreshAc) refreshAbortRef.current = null
      if (mountedRef.current && refreshGen === refreshReqGenRef.current) {
        setLoading(false)
      }
    }
  }, [])

  const prevLocaleRef = useRef(locale)

  useEffect(() => {
    mountedRef.current = true
    void refreshAll('global:default')
    return () => {
      mountedRef.current = false
      ++detailReqGenRef.current
      ++refreshReqGenRef.current
      abortDetailFetch()
      abortRefreshFetch()
    }
  }, [refreshAll])

  useEffect(() => {
    if (prevLocaleRef.current === locale) return
    prevLocaleRef.current = locale
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    ;(async () => {
      try {
        const res = await fetch(SETTINGS_ROUTE + '?locale=' + encodeURIComponent(locale || 'zh-CN'), {
          cache: 'no-store',
          signal: ac ? ac.signal : undefined,
        })
        if (!res.ok || !mountedRef.current || (ac && ac.signal.aborted)) return
        const data = await res.json().catch(() => null)
        if (mountedRef.current && data && data.hostDiagnostics && !(ac && ac.signal.aborted)) {
          setHostDiagnostics(data.hostDiagnostics)
        }
      } catch {
        /* ignore aborted or transient locale refresh */
      }
    })()
    return () => {
      if (ac) {
        try { ac.abort() } catch { /* ignore */ }
      }
    }
  }, [locale])

  const selectLedger = async (ledgerId) => {
    selectedLedgerIdRef.current = ledgerId
    setSelectedLedgerId(ledgerId)
    setLedgerDetail(null)
    setSelectedKeys([])
    setConfirmClearId('')
    setDetailLoading(true)
    if (ledgerId === 'global:default') {
      const firstProj = ledgers.find((l) => l.scope === 'project')
      if (firstProj) setCopyTarget(firstProj.ledgerId)
    } else {
      setCopyTarget('global:default')
    }
    const gen = ++detailReqGenRef.current
    abortDetailFetch()
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    detailAbortRef.current = ac
    try {
      const res = await fetch(LEDGER_ROUTE + '?ledgerId=' + encodeURIComponent(ledgerId) + '&history=25', {
        cache: 'no-store',
        signal: ac ? ac.signal : undefined,
      })
      if (
        !mountedRef.current ||
        gen !== detailReqGenRef.current ||
        selectedLedgerIdRef.current !== ledgerId ||
        (ac && ac.signal.aborted)
      ) {
        return
      }
      const detail = await res.json().catch(() => null)
      if (
        !mountedRef.current ||
        gen !== detailReqGenRef.current ||
        selectedLedgerIdRef.current !== ledgerId ||
        (ac && ac.signal.aborted)
      ) {
        return
      }
      if (res.ok && detail && detail.ok !== false && detail.ledgerId === ledgerId) {
        setLedgerDetail(detail)
        setSelectedKeys(Object.keys(detail.assets || {}).filter((k) => k.charAt(0) !== '_'))
      } else if (!res.ok) {
        showNotice(
          'error',
          friendlyErrorText((detail && detail.error) || t('settings.err.loadFailed', undefined, localeRef.current), localeRef.current),
        )
      }
    } catch (err) {
      const wasAborted = Boolean((ac && ac.signal.aborted) || (err && err.name === 'AbortError'))
      if (!wasAborted && mountedRef.current && gen === detailReqGenRef.current) {
        showNotice('error', friendlyErrorText(err, localeRef.current))
      }
    } finally {
      if (detailAbortRef.current === ac) detailAbortRef.current = null
      if (mountedRef.current && gen === detailReqGenRef.current) {
        setDetailLoading(false)
      }
    }
  }

  const patchSettings = async (patch, successText) => {
    setSaving(true)
    try {
      const res = await fetch(SETTINGS_ROUTE + '?locale=' + encodeURIComponent(localeRef.current || 'zh-CN'), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const body = await res.json()
      if (!res.ok || !body.ok) throw new Error(body.error || t('settings.err.saveFailed', undefined, localeRef.current))
      setSettings(body.settings)
      if (body.hostDiagnostics) setHostDiagnostics(body.hostDiagnostics)
      try {
        window.dispatchEvent(new CustomEvent('daybreak:settings-changed', { detail: body.settings }))
      } catch {
        /* ignore event dispatch failure in minimal hosts */
      }
      if (body.hasCustomApiKey !== undefined) setHasCustomApiKey(Boolean(body.hasCustomApiKey))
      if (body.memoryStats) setMemoryStats(body.memoryStats)
      showNotice('ok', successText || t('settings.savedDefault', undefined, localeRef.current))
    } catch (err) {
      showNotice('error', friendlyErrorText(err, localeRef.current))
    } finally {
      setSaving(false)
    }
  }

  const triggerConsolidateNow = async () => {
    if (consolidating) return
    setConsolidating(true)
    try {
      const res = await fetch(MEMORY_CONSOLIDATE_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      const body = await res.json().catch(() => ({}))
      if (!mountedRef.current) return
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
        res.ok !== false &&
        body.ok !== false
      const isUpToDate =
        status === 'skipped' &&
        !isBusy &&
        !isBackoff &&
        !isCooldown &&
        (reason === 'nothing_pending' || reason === 'no_changes' || (res.ok && body.ok !== false && !errCode && !reason))

      if (body && body.memoryStats) setMemoryStats(body.memoryStats)

      if (isBusy) {
        showNotice('error', t('settings.memory.consolidateBusy', undefined, loc))
        return
      }
      if (isBackoff) {
        showNotice('error', t('settings.memory.consolidateBackoff', undefined, loc))
        return
      }
      if (isCooldown) {
        showNotice('ok', t('settings.memory.consolidateCooldown', undefined, loc))
        await refreshAll(selectedLedgerIdRef.current)
        return
      }
      if (isUpToDate) {
        showNotice('ok', t('settings.memory.consolidateUpToDate', undefined, loc))
        await refreshAll(selectedLedgerIdRef.current)
        return
      }
      if (!res.ok || body.ok === false || status === 'failed' || status === 'partial' || status === 'disabled' || status === 'skipped') {
        if (status === 'disabled' || errCode === 'memory-board-disabled') {
          showNotice('error', t('panel.err.memoryDisabled', undefined, loc))
        } else if (status === 'partial' || errCode === 'partial-capture-failure') {
          showNotice('error', t('settings.memory.consolidatePartial', undefined, loc))
          await refreshAll(selectedLedgerIdRef.current)
        } else {
          const rawMsg = body && (body.hint || body.message || body.reason || body.error)
          const friendly = rawMsg ? friendlyErrorText(rawMsg, loc) : t('settings.err.consolidateFailed', undefined, loc)
          const finalMsg =
            !(body && (body.hint || body.message)) && friendly === t('settings.err.generic', undefined, loc)
              ? t('settings.err.consolidateFailed', undefined, loc)
              : friendly
          showNotice('error', finalMsg)
        }
        return
      }
      showNotice('ok', t('settings.memory.consolidatedNotice', undefined, loc))
      await refreshAll(selectedLedgerIdRef.current)
    } catch (err) {
      if (mountedRef.current) {
        showNotice('error', friendlyErrorText(err, localeRef.current))
      }
    } finally {
      if (mountedRef.current) setConsolidating(false)
    }
  }

  const submitUpgradeConsent = async (enabled) => {
    setSaving(true)
    try {
      const res = await fetch(MEMORY_UPGRADE_CONSENT_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: Boolean(enabled) }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || !body.ok) throw new Error(body.error || t('settings.err.saveFailed', undefined, localeRef.current))
      if (body.settings) setSettings(body.settings)
      setPendingUpgradeConfirm(false)
      showNotice(
        'ok',
        t(enabled ? 'settings.memory.upgradeEnabledNotice' : 'settings.memory.upgradeKeptOffNotice', undefined, localeRef.current),
      )
    } catch (err) {
      showNotice('error', friendlyErrorText(err, localeRef.current))
    } finally {
      setSaving(false)
    }
  }

  const loadLegacyUnassigned = async () => {
    try {
      const res = await fetch(MEMORY_LEGACY_UNASSIGNED_ROUTE, { cache: 'no-store' })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || !body.ok) throw new Error(body.error || t('settings.err.loadFailed', undefined, localeRef.current))
      const items = Array.isArray(body.items) ? body.items : []
      const targets = Array.isArray(body.targetScopes) ? body.targetScopes : []
      setLegacyItems(items)
      setLegacyTargets(targets)
      setLegacyUnassignedCount(items.length)
      if (targets.length > 0 && !targets.some((x) => x.scopeKey === legacyTargetScope)) {
        setLegacyTargetScope(targets[0].scopeKey)
      }
    } catch (err) {
      showNotice('error', friendlyErrorText(err, localeRef.current))
    }
  }

  const claimLegacyItem = async (threadId) => {
    if (!legacyTargetScope) {
      showNotice('error', t('settings.memory.legacyNoWorkspace', undefined, localeRef.current))
      return
    }
    setSaving(true)
    try {
      const res = await fetch(MEMORY_LEGACY_CLAIM_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ threadIds: [threadId], targetScopeKey: legacyTargetScope }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || !body.ok) throw new Error(body.error || t('settings.err.updateFailed', undefined, localeRef.current))
      showNotice('ok', t('settings.memory.legacyClaimedNotice', undefined, localeRef.current))
      await loadLegacyUnassigned()
    } catch (err) {
      showNotice('error', friendlyErrorText(err, localeRef.current))
    } finally {
      setSaving(false)
    }
  }

  const deleteLegacyItem = async (threadId) => {
    setSaving(true)
    try {
      const res = await fetch(MEMORY_SESSION_ROUTE, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: threadId, scopeKey: '_legacy_unassigned' }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || !body.ok) throw new Error(body.error || t('settings.err.clearFailed', undefined, localeRef.current))
      showNotice('ok', t('settings.memory.legacyDeletedNotice', undefined, localeRef.current))
      await loadLegacyUnassigned()
    } catch (err) {
      showNotice('error', friendlyErrorText(err, localeRef.current))
    } finally {
      setSaving(false)
    }
  }

  const saveCustomMemoryModel = async () => {
    const patch = Object.assign({}, customDraft)
    if (customKeyInput.trim().length > 0) patch.memoryCustomApiKey = customKeyInput.trim()
    await patchSettings(patch, t('settings.memory.customSavedNotice', undefined, localeRef.current))
    setCustomKeyInput('')
  }

  const selectDshMemoryModel = (which, combinedValue) => {
    const idx = combinedValue.indexOf('::')
    const provider = idx > 0 ? combinedValue.slice(0, idx) : ''
    const model = idx > 0 ? combinedValue.slice(idx + 2) : ''
    if (which === 'extract') {
      void patchSettings({ memoryExtractProvider: provider, memoryExtractModel: model }, t('settings.memory.extractSaved', undefined, localeRef.current))
    } else {
      void patchSettings({ memoryConsolidateProvider: provider, memoryConsolidateModel: model }, t('settings.memory.consolidateSaved', undefined, localeRef.current))
    }
  }

  const togglePresetInWhitelist = (presetId) => {
    const cur = Array.isArray(settings.globalPresetWhitelist) ? settings.globalPresetWhitelist : []
    const next = cur.includes(presetId) ? cur.filter((x) => x !== presetId) : cur.concat([presetId])
    void patchSettings({ globalPresetWhitelist: next }, t('settings.shared.whitelistSaved', undefined, localeRef.current))
  }

  const addManualPreset = () => {
    const id = manualPreset.trim()
    if (!id) return
    setManualPreset('')
    if (!settings.globalPresetWhitelist.includes(id)) {
      void patchSettings({ globalPresetWhitelist: settings.globalPresetWhitelist.concat([id]) }, t('settings.shared.whitelistAdded', { id }, localeRef.current))
    }
  }

  const saveGlobalMeta = async () => {
    setSaving(true)
    try {
      const res = await fetch(GLOBAL_META_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ updates: metaDraft }),
      })
      const body = await res.json()
      if (!res.ok || !body.ok) throw new Error(body.error || t('settings.err.updateFailed', undefined, localeRef.current))
      showNotice('ok', t('settings.shared.metaSavedNotice', undefined, localeRef.current))
      if (selectedLedgerIdRef.current === 'global:default') await selectLedger('global:default')
    } catch (err) {
      showNotice('error', friendlyErrorText(err, localeRef.current))
    } finally {
      setSaving(false)
    }
  }

  const runImport = async () => {
    const activeTarget = selectedLedgerIdRef.current
    if (detailLoading || !ledgerDetail || ledgerDetail.ledgerId !== activeTarget || selectedKeys.length === 0) {
      showNotice('error', t('settings.browser.copySelectErr', undefined, localeRef.current))
      return
    }
    if (copyTarget === activeTarget) {
      showNotice('error', t('settings.browser.copySameErr', undefined, localeRef.current))
      return
    }
    setSaving(true)
    try {
      const res = await fetch(IMPORT_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fromLedgerId: ledgerDetail.ledgerId,
          toLedgerId: copyTarget,
          keys: selectedKeys,
          conflictMode,
        }),
      })
      const body = await res.json()
      if (!res.ok || !body.ok) throw new Error(body.error || t('settings.err.copyFailed', undefined, localeRef.current))
      const importedCount = Array.isArray(body.imported) ? body.imported.length : 0
      const skippedCount = Array.isArray(body.skipped) ? body.skipped.length : 0
      showNotice(
        'ok',
        skippedCount > 0
          ? t('settings.browser.copiedSkippedNotice', { imported: importedCount, skipped: skippedCount }, localeRef.current)
          : t('settings.browser.copiedNotice', { count: importedCount }, localeRef.current),
      )
      await refreshAll(selectedLedgerIdRef.current)
    } catch (err) {
      showNotice('error', friendlyErrorText(err, localeRef.current))
    } finally {
      setSaving(false)
    }
  }

  const unbindOneSession = async (sessionId) => {
    setSaving(true)
    try {
      const res = await fetch(CLEAR_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'unbind', sessionId }),
      })
      const body = await res.json()
      if (!res.ok || !body.ok) throw new Error(body.error || t('settings.err.switchFailed', undefined, localeRef.current))
      showNotice('ok', t('settings.bindings.unboundNotice', { tag: friendlySessionTag(sessionId, localeRef.current) }, localeRef.current))
      await refreshAll(selectedLedgerIdRef.current)
    } catch (err) {
      showNotice('error', friendlyErrorText(err, localeRef.current))
    } finally {
      setSaving(false)
    }
  }

  const clearSelectedLedger = async (ledgerId) => {
    if (detailLoading || !ledgerDetail || ledgerDetail.ledgerId !== ledgerId) return
    setSaving(true)
    try {
      const res = await fetch(CLEAR_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'clear', ledgerId }),
      })
      const body = await res.json()
      if (!res.ok || !body.ok) throw new Error(body.error || t('settings.err.clearFailed', undefined, localeRef.current))
      setConfirmClearId('')
      setLedgerDetail(null)
      setSelectedKeys([])
      showNotice('ok', t('settings.browser.clearedNotice', { count: body.cleared }, localeRef.current))
      await refreshAll(ledgerId)
    } catch (err) {
      showNotice('error', friendlyErrorText(err, localeRef.current))
    } finally {
      setSaving(false)
    }
  }

  const activeDetail =
    !detailLoading && ledgerDetail && ledgerDetail.ledgerId === selectedLedgerId ? ledgerDetail : null
  const assetEntries = activeDetail ? Object.entries(activeDetail.assets || {}) : []
  const visibleAssets = assetEntries.filter(([k]) => k.charAt(0) !== '_')
  const visibleLedgers = ledgers.filter((item) => {
    if (showEmptySessions) return true
    if (item.scope !== 'session') return true
    return item.assetCount > 0 || item.ledgerId === selectedLedgerId
  })
  const selectedItem = ledgers.find((l) => l.ledgerId === selectedLedgerId) || {
    ledgerId: selectedLedgerId,
    scope: selectedLedgerId === 'global:default' ? 'global' : selectedLedgerId.startsWith('project:') ? 'project' : 'session',
    label: activeDetail && activeDetail.label,
  }
  const copyTargets = ledgers.filter((l) => l.ledgerId !== selectedLedgerId && (l.scope === 'global' || l.scope === 'project'))
  const sharedBindings = bindings.filter((b) => b.scope !== 'session')
  const hiddenEmptyCount = ledgers.length - visibleLedgers.length

  const updatedLabel = formatMemoryTime(memoryStats.lastUpdatedAt, locale)
  const updatedSuffix = updatedLabel ? t('settings.memory.updatedSuffix', { time: updatedLabel }, locale) : ''
  const isMemoryEmpty =
    memoryStats.available &&
    !memoryStats.hasRealContent &&
    !(memoryStats.rolloutCount > 0) &&
    !(memoryStats.summaryChars > 0)
  const memErrCode = String(memoryStats.lastErrorCode || '')
  const memFailedCount = Number(memoryStats.failedJobCount) || 0
  const showMemoryHealthWarn =
    settings.memoryBoardEnabled !== false &&
    (memErrCode.length > 0 || (!memoryStats.hasRealContent && memFailedCount > 0))
  const memoryHealthWarnText = !showMemoryHealthWarn
    ? ''
    : /quota|rate.?limit|429/i.test(memErrCode)
      ? t('settings.memory.warnQuota', undefined, locale)
      : memErrCode === 'AUTH'
        ? t('settings.memory.warnAuth', undefined, locale)
        : memErrCode === 'INVALID_REQUEST'
          ? t('settings.memory.warnInvalidRequest', undefined, locale)
          : memErrCode === 'provider_unavailable' || memErrCode === 'no_registered_model'
            ? t('settings.memory.warnProvider', undefined, locale)
            : memFailedCount > 0
              ? t('settings.memory.warnFailedCount', { count: memFailedCount }, locale)
              : t('settings.memory.warnFailedGeneric', undefined, locale)

  return h('div', { className: 'ic-cfg' },
    notice.text
      ? h('div', { className: 'ic-cfg-notice is-' + notice.kind },
          h('span', null, notice.text),
          h('button', { type: 'button', className: 'ic-cfg-close', onClick: () => setNotice({ kind: '', text: '' }) }, '×'))
      : null,

    h('section', { className: 'ic-cfg-hero' },
      h('div', { className: 'ic-cfg-hero-top' },
        h('div', { className: 'ic-cfg-brand-row' },
          h('h2', { className: 'ic-cfg-brand-name' }, t('brand.name', undefined, locale)),
          h('span', { className: 'ic-cfg-brand-pill' }, t('brand.reverieLongTerm', undefined, locale))),
        h('span', { className: 'ic-cfg-credit' }, t('brand.byline', undefined, locale))),
      h('p', { className: 'ic-cfg-hero-tagline' }, t('settings.hero.tagline', undefined, locale)),
      h('div', { className: 'ic-cfg-pillars' },
        h('div', { className: 'ic-cfg-pillar' },
          h('div', { className: 'ic-cfg-pillar-title' }, t('settings.hero.p1Title', undefined, locale)),
          h('div', { className: 'ic-cfg-pillar-desc' }, t('settings.hero.p1Desc', undefined, locale))),
        h('div', { className: 'ic-cfg-pillar' },
          h('div', { className: 'ic-cfg-pillar-title' }, t('settings.hero.p2Title', undefined, locale)),
          h('div', { className: 'ic-cfg-pillar-desc' }, t('settings.hero.p2Desc', undefined, locale))),
        h('div', { className: 'ic-cfg-pillar' },
          h('div', { className: 'ic-cfg-pillar-title' }, t('settings.hero.p3Title', undefined, locale)),
          h('div', { className: 'ic-cfg-pillar-desc' }, t('settings.hero.p3Desc', undefined, locale))))),

    h('section', { className: 'ic-cfg-card ic-cfg-guide' },
      h('div', { className: 'ic-cfg-title-row' },
        h('div', null,
          h('h3', { className: 'ic-cfg-h3' }, t('settings.guide.title', undefined, locale)),
          h('p', { className: 'ic-cfg-desc' }, t('settings.guide.desc', undefined, locale))),
        h('button', {
          type: 'button',
          className: 'ic-cfg-btn',
          onClick: () => setGuideOpen((v) => !v),
        }, t(guideOpen ? 'settings.guide.collapse' : 'settings.guide.expand', undefined, locale))),
      guideOpen
        ? h('div', { className: 'ic-cfg-guide-grid' },
            h('div', { className: 'ic-cfg-guide-item' },
              h('div', { className: 'ic-cfg-guide-title' },
                h('span', { className: 'ic-cfg-guide-num' }, '1'),
                h('span', null, t('settings.guide.s1Title', undefined, locale))),
              h('ul', { className: 'ic-cfg-guide-list' },
                h('li', null, t('settings.guide.s1Item1', undefined, locale)),
                h('li', null, t('settings.guide.s1Item2', undefined, locale)),
                h('li', null, t('settings.guide.s1Item3', undefined, locale)))),
            h('div', { className: 'ic-cfg-guide-item' },
              h('div', { className: 'ic-cfg-guide-title' },
                h('span', { className: 'ic-cfg-guide-num' }, '2'),
                h('span', null, t('settings.guide.s2Title', undefined, locale))),
              h('ul', { className: 'ic-cfg-guide-list' },
                h('li', null, t('settings.guide.s2Item1', undefined, locale)),
                h('li', null, t('settings.guide.s2Item2', undefined, locale)))),
            h('div', { className: 'ic-cfg-guide-item' },
              h('div', { className: 'ic-cfg-guide-title' },
                h('span', { className: 'ic-cfg-guide-num' }, '3'),
                h('span', null, t('settings.guide.s3Title', undefined, locale))),
              h('ul', { className: 'ic-cfg-guide-list' },
                h('li', null, t('settings.guide.s3Item1', undefined, locale)),
                h('li', null, t('settings.guide.s3Item2', undefined, locale)),
                h('li', null, t('settings.guide.s3Item3', undefined, locale)))))
        : null),

    h('section', { className: 'ic-cfg-card' },
      h('div', { className: 'ic-cfg-title-row' },
        h('div', null,
          h('h3', { className: 'ic-cfg-h3' }, t('settings.defaultScope.title', undefined, locale)),
          h('p', { className: 'ic-cfg-desc' }, t('settings.defaultScope.desc', undefined, locale)))),
      h('div', { className: 'ic-cfg-scope-grid' },
        [
          ['session', 'settings.defaultScope.sessionTitle', 'settings.defaultScope.sessionClean', 'settings.defaultScope.sessionDesc'],
          ['project', 'settings.defaultScope.projectTitle', 'settings.defaultScope.projectClean', 'settings.defaultScope.projectDesc'],
        ].map(([value, titleKey, cleanKey, descKey]) => {
          const isSelected = (settings.defaultScope === 'project' ? 'project' : 'session') === value
          return h('button', {
            key: value,
            type: 'button',
            disabled: saving,
            className: 'ic-cfg-radio' + (isSelected ? ' is-selected' : ''),
            onClick: () =>
              patchSettings(
                { defaultScope: value },
                t('settings.defaultScope.savedNotice', { title: t(cleanKey, undefined, localeRef.current) }, localeRef.current),
              ),
          },
            h('div', { className: 'ic-cfg-radio-head' },
              h('span', { className: 'ic-cfg-dot' + (isSelected ? ' is-on' : '') }),
              h('strong', null, t(titleKey, undefined, locale))),
            h('div', { className: 'ic-cfg-radio-sub' }, t(descKey, undefined, locale)))
        })),

      h('label', { className: 'ic-cfg-toggle' },
        h('input', {
          type: 'checkbox',
          checked: settings.proactiveAssist !== false,
          disabled: saving,
          onChange: (e) =>
            patchSettings(
              { proactiveAssist: e.target.checked },
              t(e.target.checked ? 'settings.proactive.onNotice' : 'settings.proactive.offNotice', undefined, localeRef.current),
            ),
        }),
        h('div', null,
          h('div', { className: 'ic-cfg-toggle-title' }, t('settings.proactive.title', undefined, locale)),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.proactive.desc', undefined, locale)))),

      h('label', { className: 'ic-cfg-toggle' },
        h('input', {
          type: 'checkbox',
          checked: settings.autoSyncNativeTasks !== false,
          disabled: saving,
          onChange: (e) =>
            patchSettings(
              { autoSyncNativeTasks: e.target.checked },
              t(e.target.checked ? 'settings.autoSyncTasks.onNotice' : 'settings.autoSyncTasks.offNotice', undefined, localeRef.current),
            ),
        }),
        h('div', null,
          h('div', { className: 'ic-cfg-toggle-title' }, t('settings.autoSyncTasks.title', undefined, locale)),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.autoSyncTasks.desc', undefined, locale)))),

      h('div', {
        className: 'ic-cfg-density-group' + (settings.proactiveAssist === false ? ' is-disabled' : ''),
        role: 'radiogroup',
        'aria-label': t('settings.density.title', undefined, locale),
        'aria-disabled': settings.proactiveAssist === false ? 'true' : undefined,
      },
        h('div', { className: 'ic-cfg-density-head' },
          h('div', { className: 'ic-cfg-toggle-title' }, t('settings.density.title', undefined, locale)),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.density.desc', undefined, locale))),
        h('div', { className: 'ic-cfg-density-grid' },
          DENSITY_OPTIONS.map(([value, titleKey, descKey]) => {
            const activeDensity = settings.uiDensity === 'rich' || settings.uiDensity === 'minimal' ? settings.uiDensity : 'balanced'
            const isSelected = activeDensity === value
            const isDisabled = saving || settings.proactiveAssist === false
            return h('button', {
              key: value,
              type: 'button',
              role: 'radio',
              'aria-checked': isSelected,
              disabled: isDisabled,
              className: 'ic-cfg-radio' + (isSelected ? ' is-selected' : ''),
              onClick: () =>
                patchSettings(
                  { uiDensity: value },
                  t('settings.density.savedNotice', { label: t(titleKey, undefined, localeRef.current) }, localeRef.current),
                ),
            },
              h('div', { className: 'ic-cfg-radio-head' },
                h('span', { className: 'ic-cfg-dot' + (isSelected ? ' is-on' : '') }),
                h('strong', null, t(titleKey, undefined, locale))),
              h('div', { className: 'ic-cfg-radio-sub' }, t(descKey, undefined, locale)))
          }))),

      h('div', {
        className: 'ic-cfg-density-group',
        role: 'radiogroup',
        'aria-label': t('settings.smartUiMode.title', undefined, locale),
      },
        h('div', { className: 'ic-cfg-density-head' },
          h('div', { className: 'ic-cfg-toggle-title' }, t('settings.smartUiMode.title', undefined, locale)),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.smartUiMode.desc', undefined, locale))),
        h('div', { className: 'ic-cfg-density-grid' },
          SMART_UI_MODE_OPTIONS.map(([value, titleKey, descKey]) => {
            const activeMode =
              settings.smartUiMode === 'coexist' || settings.smartUiMode === 'companion_only'
                ? settings.smartUiMode
                : 'full'
            const isSelected = activeMode === value
            return h('button', {
              key: value,
              type: 'button',
              role: 'radio',
              'aria-checked': isSelected,
              disabled: saving,
              className: 'ic-cfg-radio' + (isSelected ? ' is-selected' : ''),
              onClick: () =>
                patchSettings(
                  { smartUiMode: value },
                  t('settings.smartUiMode.savedNotice', { label: t(titleKey, undefined, localeRef.current) }, localeRef.current),
                ),
            },
              h('div', { className: 'ic-cfg-radio-head' },
                h('span', { className: 'ic-cfg-dot' + (isSelected ? ' is-on' : '') }),
                h('strong', null, t(titleKey, undefined, locale))),
              h('div', { className: 'ic-cfg-radio-sub' }, t(descKey, undefined, locale)))
          }))),

      h('div', { className: 'ic-cfg-density-group' },
        h('div', { className: 'ic-cfg-title-row' },
          h('div', null,
            h('div', { className: 'ic-cfg-toggle-title' }, t('settings.hostDiag.title', undefined, locale)),
            h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.hostDiag.desc', undefined, locale))),
          h('button', {
            type: 'button',
            className: 'ic-cfg-btn',
            'aria-expanded': hostDiagOpen ? 'true' : 'false',
            onClick: () => setHostDiagOpen((open) => !open),
          }, t(hostDiagOpen ? 'settings.hostDiag.collapse' : 'settings.hostDiag.expand', undefined, locale))),
        hostDiagOpen
          ? h('div', { style: { marginTop: '10px', display: 'grid', gap: '6px' } },
              Array.isArray(hostDiagnostics?.diagnosticItems) && hostDiagnostics.diagnosticItems.length > 0
                ? hostDiagnostics.diagnosticItems.map((item, idx) =>
                    h('div', {
                      key: idx,
                      style: {
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: '12px',
                        fontSize: '12px',
                        padding: '4px 0',
                        borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.16))',
                      },
                    },
                      h('span', { style: { opacity: 0.72 } }, String(item.label || '')),
                      h('strong', { style: { fontWeight: 500, textAlign: 'right' } }, String(item.value || ''))))
                : h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.hostDiag.empty', undefined, locale)))
          : null)),

    h('section', { className: 'ic-cfg-card' },
      h('div', { className: 'ic-cfg-title-row' },
        h('div', null,
          h('h3', { className: 'ic-cfg-h3' }, t('settings.memory.title', undefined, locale)),
          h('p', { className: 'ic-cfg-desc' },
            memoryStats.available
              ? isMemoryEmpty
                ? t('settings.memory.emptyStats', undefined, locale)
                : t(
                    'settings.memory.readyStats',
                    { rollouts: memoryStats.rolloutCount || 0, chars: memoryStats.summaryChars || 0, updated: updatedSuffix },
                    locale,
                  )
              : t('settings.memory.readyDesc', undefined, locale))),
        memoryStats.available
          ? h('button', {
              type: 'button',
              className: 'ic-cfg-btn',
              disabled: consolidating || settings.memoryBoardEnabled === false,
              onClick: triggerConsolidateNow,
            }, t(consolidating ? 'settings.memory.consolidating' : 'settings.memory.consolidateBtn', undefined, locale))
          : null),

      showMemoryHealthWarn
        ? h('div', { className: 'ic-cfg-health-warn', role: 'status' },
            h('span', null, memoryHealthWarnText))
        : null,

      settings.memoryBoardEnabled !== false && pendingUpgradeConfirm
        ? h('div', { className: 'ic-cfg-health-warn', role: 'status', style: { flexWrap: 'wrap', gap: '8px' } },
            h('div', { style: { flex: '1 1 240px' } },
              h('div', { style: { fontWeight: 600 } }, t('settings.memory.upgradeBannerTitle', undefined, locale)),
              h('div', { style: { opacity: 0.85, marginTop: '2px' } }, t('settings.memory.upgradeBannerDesc', undefined, locale))),
            h('div', { style: { display: 'flex', gap: '6px' } },
              h('button', {
                type: 'button',
                className: 'ic-cfg-btn is-primary',
                disabled: saving,
                onClick: () => submitUpgradeConsent(true),
              }, t('settings.memory.upgradeEnableBtn', undefined, locale)),
              h('button', {
                type: 'button',
                className: 'ic-cfg-btn',
                disabled: saving,
                onClick: () => submitUpgradeConsent(false),
              }, t('settings.memory.upgradeKeepOffBtn', undefined, locale))))
        : null,

      h('label', { className: 'ic-cfg-toggle' },
        h('input', {
          type: 'checkbox',
          checked: settings.memoryBoardEnabled !== false,
          disabled: saving,
          onChange: (e) =>
            patchSettings(
              { memoryBoardEnabled: e.target.checked },
              t(e.target.checked ? 'settings.memory.enableNoticeOn' : 'settings.memory.enableNoticeOff', undefined, localeRef.current),
            ),
        }),
        h('div', null,
          h('div', { className: 'ic-cfg-toggle-title' },
            t('settings.memory.enableTitle', undefined, locale) +
            (memoryBoard.externalConnected ? t('settings.memory.connectedSuffix', undefined, locale) : '')),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.memory.enableDesc', undefined, locale)))),

      h('label', { className: 'ic-cfg-toggle' },
        h('input', {
          type: 'checkbox',
          checked: settings.memoryRecentEnabled === true,
          disabled: saving || settings.memoryBoardEnabled === false,
          onChange: (e) =>
            patchSettings(
              { memoryRecentEnabled: e.target.checked, memoryRecentConsentState: 'confirmed' },
              t(e.target.checked ? 'settings.memory.recentOnNotice' : 'settings.memory.recentOffNotice', undefined, localeRef.current),
            ).then(() => setPendingUpgradeConfirm(false)),
        }),
        h('div', null,
          h('div', { className: 'ic-cfg-toggle-title' }, t('settings.memory.recentTitle', undefined, locale)),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.memory.recentDesc', undefined, locale)))),

      h('label', { className: 'ic-cfg-toggle' },
        h('input', {
          type: 'checkbox',
          checked: settings.memoryGlobalProfileEnabled !== false,
          disabled: saving || settings.memoryBoardEnabled === false || settings.memoryScopeMode === 'session',
          onChange: (e) =>
            patchSettings(
              { memoryGlobalProfileEnabled: e.target.checked },
              t(e.target.checked ? 'settings.memory.globalProfileOnNotice' : 'settings.memory.globalProfileOffNotice', undefined, localeRef.current),
            ),
        }),
        h('div', null,
          h('div', { className: 'ic-cfg-toggle-title' }, t('settings.memory.globalProfileTitle', undefined, locale)),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.memory.globalProfileDesc', undefined, locale)))),

      h('div', { className: 'ic-cfg-meta-form', style: { marginTop: '8px', marginBottom: '8px' } },
        h('div', { className: 'ic-cfg-field' },
          h('label', null, t('settings.memory.recentBudgetLabel', undefined, locale)),
          h('select', {
            className: 'ic-cfg-select',
            disabled: saving || settings.memoryBoardEnabled === false,
            value: String(settings.memoryRecentBudgetTokens || 768),
            onChange: (e) =>
              patchSettings(
                { memoryRecentBudgetTokens: Number(e.target.value) },
                t('settings.memory.savedOptionNotice', undefined, localeRef.current),
              ),
          },
            h('option', { value: '384' }, t('settings.memory.recentBudgetCompact', undefined, locale)),
            h('option', { value: '768' }, t('settings.memory.recentBudgetBalanced', undefined, locale)),
            h('option', { value: '1280' }, t('settings.memory.recentBudgetRich', undefined, locale)))),
        h('div', { className: 'ic-cfg-field' },
          h('label', null, t('settings.memory.scopeModeLabel', undefined, locale)),
          h('select', {
            className: 'ic-cfg-select',
            disabled: saving || settings.memoryBoardEnabled === false,
            value: settings.memoryScopeMode || 'project',
            onChange: (e) =>
              patchSettings(
                { memoryScopeMode: e.target.value },
                t('settings.memory.savedOptionNotice', undefined, localeRef.current),
              ),
          },
            h('option', { value: 'project' }, t('settings.memory.scopeProject', undefined, locale)),
            h('option', { value: 'session' }, t('settings.memory.scopeSession', undefined, locale)))),
        h('div', { className: 'ic-cfg-field' },
          h('label', null, t('settings.memory.retentionLabel', undefined, locale)),
          h('select', {
            className: 'ic-cfg-select',
            disabled: saving || settings.memoryBoardEnabled === false,
            value: String(settings.memoryRetentionDays || 30),
            onChange: (e) =>
              patchSettings(
                { memoryRetentionDays: Number(e.target.value) },
                t('settings.memory.savedOptionNotice', undefined, localeRef.current),
              ),
          },
            h('option', { value: '14' }, t('settings.memory.retentionDays', { days: 14 }, locale)),
            h('option', { value: '30' }, t('settings.memory.retentionDays', { days: 30 }, locale)),
            h('option', { value: '90' }, t('settings.memory.retentionDays', { days: 90 }, locale))))),

      legacyUnassignedCount > 0 || legacyOpen
        ? h('div', { className: 'ic-cfg-subpanel' },
            h('button', {
              type: 'button',
              className: 'ic-cfg-link-btn',
              onClick: () => {
                const next = !legacyOpen
                setLegacyOpen(next)
                if (next) void loadLegacyUnassigned()
              },
            }, t('settings.memory.legacyBtn', { count: legacyUnassignedCount }, locale)),
            legacyOpen
              ? h('div', { style: { marginTop: '8px' } },
                  h('div', { className: 'ic-cfg-desc', style: { marginBottom: '6px' } }, t('settings.memory.legacyDesc', undefined, locale)),
                  legacyTargets.length > 0
                    ? h('div', { className: 'ic-cfg-field', style: { marginBottom: '8px', maxWidth: '320px' } },
                        h('select', {
                          className: 'ic-cfg-select',
                          value: legacyTargetScope,
                          onChange: (e) => setLegacyTargetScope(e.target.value),
                        }, legacyTargets.map((ws) =>
                          h('option', { key: ws.scopeKey, value: ws.scopeKey }, ws.displayName || ws.rootPath))))
                    : null,
                  legacyItems.length === 0
                    ? h('div', { className: 'ic-cfg-empty' }, t('settings.memory.legacyEmpty', undefined, locale))
                    : legacyItems.map((it) =>
                        h('div', { key: it.thread_id, className: 'ic-cfg-asset-row', style: { justifyContent: 'space-between', gap: '8px' } },
                          h('span', { className: 'ic-cfg-asset-val', style: { flex: 1 }, title: it.summary_preview || it.rollout_slug || it.thread_id },
                            it.summary_preview || it.rollout_slug || it.thread_id),
                          h('div', { style: { display: 'flex', gap: '6px' } },
                            h('button', {
                              type: 'button',
                              className: 'ic-cfg-btn',
                              disabled: saving || !legacyTargetScope,
                              onClick: () => claimLegacyItem(it.thread_id),
                            }, t('settings.memory.legacyClaimBtn', undefined, locale)),
                            h('button', {
                              type: 'button',
                              className: 'ic-cfg-btn is-danger-ghost',
                              disabled: saving,
                              onClick: () => deleteLegacyItem(it.thread_id),
                            }, t('settings.memory.legacyDeleteBtn', undefined, locale))))))
              : null)
        : null,

      h('label', { className: 'ic-cfg-toggle' },
        h('input', {
          type: 'checkbox',
          checked: settings.memoryToolsEnabled !== false,
          disabled: saving || settings.memoryBoardEnabled === false,
          onChange: (e) =>
            patchSettings(
              { memoryToolsEnabled: e.target.checked },
              t(e.target.checked ? 'settings.memory.toolsOnNotice' : 'settings.memory.toolsOffNotice', undefined, localeRef.current),
            ),
        }),
        h('div', null,
          h('div', { className: 'ic-cfg-toggle-title' }, t('settings.memory.toolsTitle', undefined, locale)),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.memory.toolsDesc', undefined, locale)))),

      h('div', { className: 'ic-cfg-subpanel' },
        h('div', { className: 'ic-cfg-h4', style: { marginBottom: '8px' } }, t('settings.memory.modelHeading', undefined, locale)),
        h('div', { className: 'ic-cfg-chip-row', style: { marginBottom: '10px' } },
          [
            ['dsh', 'settings.memory.modeDsh', 'settings.memory.modeDshNotice'],
            ['custom', 'settings.memory.modeCustom', 'settings.memory.modeCustomNotice'],
          ].map(([mode, labelKey, noticeKey]) =>
            h('button', {
              key: mode,
              type: 'button',
              disabled: saving,
              className: 'ic-cfg-chip' + ((settings.memoryModelMode || 'dsh') === mode ? ' is-on' : ''),
              onClick: () => patchSettings({ memoryModelMode: mode }, t(noticeKey, undefined, localeRef.current)),
            }, t(labelKey, undefined, locale)))),

        (settings.memoryModelMode || 'dsh') === 'dsh'
          ? h('div', { className: 'ic-cfg-meta-form' },
              h('div', { className: 'ic-cfg-field' },
                h('label', null, t('settings.memory.extractLabel', undefined, locale)),
                h('select', {
                  className: 'ic-cfg-select',
                  disabled: saving,
                  value: settings.memoryExtractProvider && settings.memoryExtractModel ? settings.memoryExtractProvider + '::' + settings.memoryExtractModel : '',
                  onChange: (e) => selectDshMemoryModel('extract', e.target.value),
                },
                  h('option', { value: '' }, t('settings.memory.autoModel', undefined, locale)),
                  llmModels.map((m) =>
                    h('option', { key: 'ex-' + m.value, value: m.value }, (m.providerName || m.provider) + ' · ' + (m.name || m.id))))),
              h('div', { className: 'ic-cfg-field' },
                h('label', null, t('settings.memory.consolidateLabel', undefined, locale)),
                h('select', {
                  className: 'ic-cfg-select',
                  disabled: saving,
                  value: settings.memoryConsolidateProvider && settings.memoryConsolidateModel ? settings.memoryConsolidateProvider + '::' + settings.memoryConsolidateModel : '',
                  onChange: (e) => selectDshMemoryModel('consolidate', e.target.value),
                },
                  h('option', { value: '' }, t('settings.memory.autoModel', undefined, locale)),
                  llmModels.map((m) =>
                    h('option', { key: 'co-' + m.value, value: m.value }, (m.providerName || m.provider) + ' · ' + (m.name || m.id))))))
          : h('div', { className: 'ic-cfg-meta-form' },
              h('div', { className: 'ic-cfg-field', style: { gridColumn: '1 / -1' } },
                h('label', null, t('settings.memory.customUrlLabel', undefined, locale)),
                h('input', {
                  type: 'text',
                  className: 'ic-cfg-input',
                  value: customDraft.memoryCustomBaseUrl,
                  placeholder: t('settings.memory.customUrlPlaceholder', undefined, locale),
                  onChange: (e) => setCustomDraft((cur) => Object.assign({}, cur, { memoryCustomBaseUrl: e.target.value })),
                })),
              h('div', { className: 'ic-cfg-field' },
                h('label', null, t('settings.memory.customExtractLabel', undefined, locale)),
                h('input', {
                  type: 'text',
                  className: 'ic-cfg-input',
                  value: customDraft.memoryCustomExtractModel,
                  placeholder: t('settings.memory.customExtractPlaceholder', undefined, locale),
                  onChange: (e) => setCustomDraft((cur) => Object.assign({}, cur, { memoryCustomExtractModel: e.target.value })),
                })),
              h('div', { className: 'ic-cfg-field' },
                h('label', null, t('settings.memory.customConsolidateLabel', undefined, locale)),
                h('input', {
                  type: 'text',
                  className: 'ic-cfg-input',
                  value: customDraft.memoryCustomConsolidateModel,
                  placeholder: t('settings.memory.customConsolidatePlaceholder', undefined, locale),
                  onChange: (e) => setCustomDraft((cur) => Object.assign({}, cur, { memoryCustomConsolidateModel: e.target.value })),
                })),
              h('div', { className: 'ic-cfg-field', style: { gridColumn: '1 / -1' } },
                h('label', null, t('settings.memory.customKeyLabel', undefined, locale)),
                h('input', {
                  type: 'password',
                  className: 'ic-cfg-input',
                  value: customKeyInput,
                  placeholder: t(
                    hasCustomApiKey ? 'settings.memory.customKeySavedPlaceholder' : 'settings.memory.customKeyEmptyPlaceholder',
                    undefined,
                    locale,
                  ),
                  onChange: (e) => setCustomKeyInput(e.target.value),
                })),
              h('div', { className: 'ic-cfg-actions-end' },
                h('button', { type: 'button', className: 'ic-cfg-btn is-primary', disabled: saving, onClick: saveCustomMemoryModel }, t('settings.memory.saveCustomBtn', undefined, locale)))))),

    h('section', { className: 'ic-cfg-card' },
      h('div', { className: 'ic-cfg-title-row' },
        h('div', null,
          h('h3', { className: 'ic-cfg-h3' }, t('settings.shared.title', undefined, locale)),
          h('p', { className: 'ic-cfg-desc' }, t('settings.shared.desc', undefined, locale)))),

      h('label', { className: 'ic-cfg-toggle' },
        h('input', {
          type: 'checkbox',
          checked: Boolean(settings.lockGlobalUnderscoreKeys),
          disabled: saving,
          onChange: (e) => patchSettings({ lockGlobalUnderscoreKeys: e.target.checked }, t('settings.shared.lockUpdated', undefined, localeRef.current)),
        }),
        h('div', null,
          h('div', { className: 'ic-cfg-toggle-title' }, t('settings.shared.lockTitle', undefined, locale)),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.shared.lockDesc', undefined, locale)))),

      h('label', { className: 'ic-cfg-toggle' },
        h('input', {
          type: 'checkbox',
          checked: Boolean(settings.globalPresetWhitelistEnabled),
          disabled: saving,
          onChange: (e) => patchSettings({ globalPresetWhitelistEnabled: e.target.checked }, t('settings.shared.whitelistUpdated', undefined, localeRef.current)),
        }),
        h('div', null,
          h('div', { className: 'ic-cfg-toggle-title' }, t('settings.shared.whitelistTitle', undefined, locale)),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.shared.whitelistDesc', undefined, locale)))),

      settings.globalPresetWhitelistEnabled
        ? h('div', { className: 'ic-cfg-presets' },
            presets.length > 0
              ? h('div', { className: 'ic-cfg-chip-row' },
                  presets.map((p) =>
                    h('button', {
                      key: p.id,
                      type: 'button',
                      className: 'ic-cfg-chip' + (settings.globalPresetWhitelist.includes(p.id) ? ' is-on' : ''),
                      onClick: () => togglePresetInWhitelist(p.id),
                    }, p.title || p.id)))
              : null,
            settings.globalPresetWhitelist.length > 0
              ? h('div', { className: 'ic-cfg-chip-row' },
                  settings.globalPresetWhitelist.map((id) =>
                    h('span', { key: id, className: 'ic-cfg-tag' },
                      id,
                      h('button', { type: 'button', onClick: () => togglePresetInWhitelist(id) }, '×'))))
              : h('div', { className: 'ic-cfg-empty' }, t('settings.shared.whitelistEmpty', undefined, locale)),
            h('div', { className: 'ic-cfg-inline-form' },
              h('input', {
                type: 'text',
                className: 'ic-cfg-input',
                value: manualPreset,
                placeholder: t('settings.shared.whitelistPlaceholder', undefined, locale),
                onChange: (e) => setManualPreset(e.target.value),
                onKeyDown: (e) => { if (e.key === 'Enter') addManualPreset() },
              }),
              h('button', { type: 'button', className: 'ic-cfg-btn', onClick: addManualPreset }, t('settings.shared.whitelistAddBtn', undefined, locale))))
        : null,

      h('div', { className: 'ic-cfg-subpanel' },
        h('button', {
          type: 'button',
          className: 'ic-cfg-link-btn',
          onClick: () => setMetaOpen((v) => !v),
        }, t(metaOpen ? 'settings.shared.metaClose' : 'settings.shared.metaOpen', undefined, locale)),
        metaOpen
          ? h('div', { className: 'ic-cfg-meta-form' },
              h('div', { className: 'ic-cfg-field' },
                h('label', null, t('settings.shared.metaTitleLabel', undefined, locale)),
                h('input', {
                  type: 'text',
                  className: 'ic-cfg-input',
                  value: metaDraft._title || '',
                  placeholder: t('settings.shared.metaTitlePlaceholder', undefined, locale),
                  onChange: (e) => setMetaDraft((cur) => Object.assign({}, cur, { _title: e.target.value })),
                })),
              h('div', { className: 'ic-cfg-field' },
                h('label', null, t('settings.shared.metaSubtitleLabel', undefined, locale)),
                h('input', {
                  type: 'text',
                  className: 'ic-cfg-input',
                  value: metaDraft._subtitle || '',
                  placeholder: t('settings.shared.metaSubtitlePlaceholder', undefined, locale),
                  onChange: (e) => setMetaDraft((cur) => Object.assign({}, cur, { _subtitle: e.target.value })),
                })),
              h('div', { className: 'ic-cfg-field' },
                h('label', null, t('settings.shared.metaBadgeLabel', undefined, locale)),
                h('input', {
                  type: 'text',
                  className: 'ic-cfg-input',
                  value: metaDraft._badge || '',
                  placeholder: t('settings.shared.metaBadgePlaceholder', undefined, locale),
                  onChange: (e) => setMetaDraft((cur) => Object.assign({}, cur, { _badge: e.target.value })),
                })),
              h('div', { className: 'ic-cfg-field' },
                h('label', null, t('settings.shared.metaToneLabel', undefined, locale)),
                h('select', {
                  className: 'ic-cfg-select',
                  value: metaDraft._tone || '',
                  onChange: (e) => setMetaDraft((cur) => Object.assign({}, cur, { _tone: e.target.value })),
                }, TONE_OPTIONS.map(([val, labelKey]) => h('option', { key: val || 'auto', value: val }, t(labelKey, undefined, locale))))),
              h('div', { className: 'ic-cfg-field', style: { gridColumn: '1 / -1' } },
                h('label', null, t('settings.shared.metaCoverLabel', undefined, locale)),
                h('div', { className: 'ic-cfg-chip-row', style: { marginBottom: '6px' } },
                  COVER_PRESETS.map(([val, labelKey]) =>
                    h('button', {
                      key: val || 'none',
                      type: 'button',
                      className: 'ic-cfg-chip' + ((metaDraft._cover || '') === val ? ' is-on' : ''),
                      onClick: () => setMetaDraft((cur) => Object.assign({}, cur, { _cover: val })),
                    }, t(labelKey, undefined, locale)))),
                h('input', {
                  type: 'text',
                  className: 'ic-cfg-input',
                  value: metaDraft._cover || '',
                  placeholder: t('settings.shared.metaCoverPlaceholder', undefined, locale),
                  onChange: (e) => setMetaDraft((cur) => Object.assign({}, cur, { _cover: e.target.value })),
                })),
              h('div', { className: 'ic-cfg-field', style: { gridColumn: '1 / -1' } },
                h('label', null, t('settings.shared.metaActionLabel', undefined, locale)),
                h('input', {
                  type: 'text',
                  className: 'ic-cfg-input',
                  value: metaDraft._action || '',
                  placeholder: t('settings.shared.metaActionPlaceholder', undefined, locale),
                  onChange: (e) => setMetaDraft((cur) => Object.assign({}, cur, { _action: e.target.value })),
                })),
              h('div', { className: 'ic-cfg-actions-end' },
                h('button', { type: 'button', className: 'ic-cfg-btn is-primary', disabled: saving, onClick: saveGlobalMeta }, t('settings.shared.metaSaveBtn', undefined, locale))))
          : null)),

    h('section', { className: 'ic-cfg-card' },
      h('div', { className: 'ic-cfg-title-row' },
        h('div', null,
          h('h3', { className: 'ic-cfg-h3' }, t('settings.browser.title', undefined, locale)),
          h('p', { className: 'ic-cfg-desc' }, t('settings.browser.desc', undefined, locale))),
        h('div', { className: 'ic-cfg-toolbar' },
          hiddenEmptyCount > 0 || showEmptySessions
            ? h('label', { className: 'ic-cfg-check-inline' },
                h('input', {
                  type: 'checkbox',
                  checked: showEmptySessions,
                  onChange: (e) => setShowEmptySessions(e.target.checked),
                }),
                h('span', null, t('settings.browser.showEmpty', undefined, locale)))
            : null,
          h('button', { type: 'button', className: 'ic-cfg-btn', onClick: () => refreshAll(selectedLedgerIdRef.current) }, t('settings.browser.refresh', undefined, locale)))),

      loading
        ? h('div', { className: 'ic-cfg-empty' }, t('settings.browser.loading', undefined, locale))
        : h('div', { className: 'ic-cfg-browser' },
            h('div', { className: 'ic-cfg-ledger-list' },
              visibleLedgers.map((item) =>
                h('button', {
                  key: item.ledgerId,
                  type: 'button',
                  className: 'ic-cfg-ledger-item' + (selectedLedgerId === item.ledgerId ? ' is-active' : ''),
                  onClick: () => selectLedger(item.ledgerId),
                },
                  h('div', { className: 'ic-cfg-ledger-top' },
                    h('span', { className: 'ic-cfg-badge is-' + item.scope }, scopeBadge(item.scope, locale)),
                    h('span', { className: 'ic-cfg-ledger-name' }, friendlyLedgerTitle(item, locale))),
                  h('div', { className: 'ic-cfg-ledger-meta' },
                    (item.assetCount > 0
                      ? t('settings.browser.itemCount', { count: item.assetCount }, locale)
                      : t('settings.browser.emptyItemCount', undefined, locale)) +
                    (item.sessionCount > 0 ? t('settings.browser.sessionCount', { count: item.sessionCount }, locale) : ''))))),

            h('div', { className: 'ic-cfg-detail' },
              activeDetail
                ? h('div', null,
                    h('div', { className: 'ic-cfg-detail-head' },
                      h('div', { className: 'ic-cfg-detail-title' },
                        h('strong', null, friendlyLedgerTitle(selectedItem, locale)),
                        h('span', { className: 'ic-cfg-muted' },
                          visibleAssets.length > 0
                            ? t('settings.browser.detailItemCount', { count: visibleAssets.length }, locale)
                            : t('settings.browser.detailEmpty', undefined, locale))),
                      confirmClearId === activeDetail.ledgerId
                        ? h('div', { className: 'ic-cfg-confirm' },
                            h('span', null, t('settings.browser.clearConfirm', undefined, locale)),
                            h('button', { type: 'button', className: 'ic-cfg-btn is-danger', disabled: saving || detailLoading, onClick: () => clearSelectedLedger(activeDetail.ledgerId) }, t('settings.browser.clearConfirmBtn', undefined, locale)),
                            h('button', { type: 'button', className: 'ic-cfg-btn', onClick: () => setConfirmClearId('') }, t('settings.browser.cancelBtn', undefined, locale)))
                        : h('button', {
                            type: 'button',
                            className: 'ic-cfg-btn is-danger-ghost',
                            disabled: saving || detailLoading,
                            onClick: () => setConfirmClearId(activeDetail.ledgerId),
                          }, t('settings.browser.clearBtn', undefined, locale))),

                    visibleAssets.length === 0
                      ? h('div', { className: 'ic-cfg-empty' }, t('settings.browser.noAssets', undefined, locale))
                      : h('div', { className: 'ic-cfg-assets' },
                          visibleAssets.map(([key, asset]) => {
                            const checked = selectedKeys.includes(key)
                            const preview = formatValuePreview(asset.type, asset.value, asset.max, locale)
                            return h('label', { key, className: 'ic-cfg-asset-row' },
                              h('input', {
                                type: 'checkbox',
                                checked,
                                onChange: () =>
                                  setSelectedKeys((cur) => (checked ? cur.filter((k) => k !== key) : cur.concat([key]))),
                              }),
                              h('span', { className: 'ic-cfg-asset-label' }, localizeMemoryLabel(asset.label || key, locale)),
                              h('span', { className: 'ic-cfg-badge' }, formatTypeLabel(asset.type, locale)),
                              h('span', { className: 'ic-cfg-asset-val', title: preview }, preview))
                          })),

                    visibleAssets.length > 0 && copyTargets.length > 0
                      ? h('div', { className: 'ic-cfg-import-bar' },
                          h('span', null, t('settings.browser.copyPrompt', undefined, locale)),
                          h('select', {
                            className: 'ic-cfg-select',
                            value: copyTarget,
                            disabled: saving || detailLoading,
                            onChange: (e) => setCopyTarget(e.target.value),
                          }, copyTargets.map((targetItem) =>
                            h('option', { key: targetItem.ledgerId, value: targetItem.ledgerId }, friendlyLedgerTitle(targetItem, locale)))),
                          h('select', {
                            className: 'ic-cfg-select',
                            value: conflictMode,
                            disabled: saving || detailLoading,
                            onChange: (e) => setConflictMode(e.target.value),
                          },
                            h('option', { value: 'skip' }, t('settings.browser.copySkip', undefined, locale)),
                            h('option', { value: 'overwrite' }, t('settings.browser.copyOverwrite', undefined, locale))),
                          h('button', {
                            type: 'button',
                            className: 'ic-cfg-btn is-primary',
                            disabled: saving || detailLoading || selectedKeys.length === 0,
                            onClick: runImport,
                          }, t('settings.browser.copyBtn', { count: selectedKeys.length }, locale)))
                      : null,

                    h('div', { className: 'ic-cfg-audit' },
                      h('div', { className: 'ic-cfg-audit-title' }, t('settings.browser.auditTitle', undefined, locale)),
                      activeDetail.events && activeDetail.events.length > 0
                        ? activeDetail.events.slice(0, 6).map((ev) =>
                            h('div', { key: ev.seq, className: 'ic-cfg-audit-row' },
                              h('span', { className: 'ic-cfg-badge' }, formatOpLabel(ev.op, locale)),
                              h('span', { className: 'ic-cfg-asset-label' }, ev.key),
                              h('span', { className: 'ic-cfg-muted' },
                                ev.after === null || ev.after === undefined
                                  ? t('settings.browser.auditRemoved', undefined, locale)
                                  : formatValuePreview('', ev.after, undefined, locale)),
                              h('span', { className: 'ic-cfg-faint' }, friendlySessionTag(ev.sessionId, locale))))
                        : h('div', { className: 'ic-cfg-empty' }, t('settings.browser.auditEmpty', undefined, locale))))
                : detailLoading
                  ? h('div', { className: 'ic-cfg-empty' }, t('settings.browser.loading', undefined, locale))
                  : null))),

    sharedBindings.length > 0
      ? h('section', { className: 'ic-cfg-card' },
          h('div', { className: 'ic-cfg-title-row' },
            h('div', null,
              h('h3', { className: 'ic-cfg-h3' }, t('settings.bindings.title', undefined, locale)),
              h('p', { className: 'ic-cfg-desc' }, t('settings.bindings.desc', undefined, locale)))),
          h('div', { className: 'ic-cfg-bindings' },
            sharedBindings.map((b) =>
              h('div', { key: b.sessionId, className: 'ic-cfg-binding-row' },
                h('span', { className: 'ic-cfg-asset-label' }, friendlySessionTag(b.sessionId, locale)),
                h('span', { className: 'ic-cfg-badge is-' + b.scope }, localizeMemoryLabel(b.ledgerLabel, locale)),
                b.globalWriteGranted ? h('span', { className: 'ic-cfg-badge is-writable' }, t('settings.bindings.writableBadge', undefined, locale)) : null,
                h('button', {
                  type: 'button',
                  className: 'ic-cfg-btn',
                  disabled: saving,
                  onClick: () => unbindOneSession(b.sessionId),
                }, t('settings.bindings.unbindBtn', undefined, locale))))))
      : null,

    h('section', { className: 'ic-cfg-card ic-cfg-diag-card' },
      h('label', { className: 'ic-cfg-toggle' },
        h('input', {
          type: 'checkbox',
          checked: Boolean(settings.devDiagnostics),
          disabled: saving,
          onChange: (e) =>
            patchSettings(
              { devDiagnostics: e.target.checked },
              t(e.target.checked ? 'settings.diagnostics.onNotice' : 'settings.diagnostics.offNotice', undefined, localeRef.current),
            ),
        }),
        h('div', null,
          h('div', { className: 'ic-cfg-toggle-title' }, t('settings.diagnostics.title', undefined, locale)),
          h('div', { className: 'ic-cfg-toggle-sub' }, t('settings.diagnostics.desc', undefined, locale))))),

    h('footer', { className: 'ic-cfg-footer' },
      h('span', null, t('brand.name', undefined, locale)),
      h('span', { className: 'ic-cfg-footer-dot', 'aria-hidden': 'true' }, '·'),
      h('span', null, t('brand.byline', undefined, locale))))
}

export function applySettings(ctx) {
  try {
    ctx.effect(() => {
      for (const stale of document.querySelectorAll('style[data-plugin="daybreak-for-dsh-settings"]')) {
        stale.remove()
      }
      const style = document.createElement('style')
      style.dataset.plugin = 'daybreak-for-dsh-settings'
      style.textContent = SETTINGS_STYLE
      document.head.appendChild(style)
      return () => style.remove()
    }, 'immersive: settings styles')
  } catch {
    /* ignore style failure */
  }

  try {
    ctx.slots.inject('plugins.bundle.config', () =>
      ctx.slots.register(
        { name: 'plugins.bundle.config', key: 'daybreak-for-dsh' },
        SettingsPage,
      ),
    )
  } catch {
    /* slot optional in minimal hosts */
  }
}

const SETTINGS_STYLE = `
.ic-cfg{
  --ic-cfg-fg:var(--dsw-alias-label-primary, #171A21);
  --ic-cfg-heading:var(--dsw-alias-label-primary, #0F131A);
  --ic-cfg-muted:var(--dsw-alias-label-secondary, rgba(23,26,33,.66));
  --ic-cfg-faint:var(--dsw-alias-label-caption, rgba(23,26,33,.50));
  --ic-cfg-card-bg:var(--dsw-alias-bg-layer-1, rgba(23,26,33,.03));
  --ic-cfg-detail-bg:var(--dsw-alias-bg-layer-2, rgba(23,26,33,.04));
  --ic-cfg-surface:var(--dsw-alias-bg-base, #FFFFFF);
  --ic-cfg-surface-hover:var(--dsw-alias-interactive-bg-hover, rgba(23,26,33,.055));
  --ic-cfg-row-bg:rgba(23,26,33,.035);
  --ic-cfg-input-bg:var(--dsw-alias-bg-base, #FFFFFF);
  --ic-cfg-border:var(--dsw-alias-border-l2, rgba(23,26,33,.13));
  --ic-cfg-border-strong:var(--dsw-alias-border-l3, rgba(23,26,33,.24));
  --ic-cfg-divider:var(--dsw-alias-border-l1, rgba(23,26,33,.09));
  --ic-cfg-accent:#3B5BDB;
  --ic-cfg-accent-soft:rgba(59,91,219,.10);
  --ic-cfg-accent-border:rgba(59,91,219,.45);
  --ic-cfg-primary-fg:#2845B8;
  --ic-cfg-primary-bg:rgba(59,91,219,.12);
  --ic-cfg-primary-border:rgba(59,91,219,.42);
  --ic-cfg-ok-fg:#0C7750;
  --ic-cfg-ok-bg:rgba(15,138,95,.10);
  --ic-cfg-ok-border:rgba(15,138,95,.36);
  --ic-cfg-global-fg:#A86200;
  --ic-cfg-global-border:rgba(194,120,3,.42);
  --ic-cfg-warn-fg:#8A5300;
  --ic-cfg-warn-bg:rgba(194,120,3,.09);
  --ic-cfg-warn-border:rgba(194,120,3,.34);
  --ic-cfg-danger-fg:#C62E28;
  --ic-cfg-danger-bg:rgba(217,56,50,.10);
  --ic-cfg-danger-border:rgba(217,56,50,.38);
  display:flex;flex-direction:column;gap:14px;color:var(--ic-cfg-fg);font-size:13px;line-height:1.5;
}
body[data-ds-dark-theme] .ic-cfg{
  --ic-cfg-fg:var(--dsw-alias-label-primary, #ECEEF4);
  --ic-cfg-heading:var(--dsw-alias-label-primary, #F5F7FC);
  --ic-cfg-muted:var(--dsw-alias-label-secondary, rgba(236,238,244,.62));
  --ic-cfg-faint:var(--dsw-alias-label-caption, rgba(236,238,244,.48));
  --ic-cfg-card-bg:var(--dsw-alias-bg-layer-1, rgba(255,255,255,.025));
  --ic-cfg-detail-bg:var(--dsw-alias-bg-layer-2, rgba(0,0,0,.22));
  --ic-cfg-surface:var(--dsw-alias-bg-layer-1, rgba(255,255,255,.03));
  --ic-cfg-surface-hover:var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.08));
  --ic-cfg-row-bg:rgba(255,255,255,.03);
  --ic-cfg-input-bg:var(--dsw-alias-bg-base, #0F1014);
  --ic-cfg-border:var(--dsw-alias-border-l2, rgba(255,255,255,.12));
  --ic-cfg-border-strong:var(--dsw-alias-border-l3, rgba(255,255,255,.24));
  --ic-cfg-divider:var(--dsw-alias-border-l1, rgba(255,255,255,.08));
  --ic-cfg-accent:#7C9DFF;
  --ic-cfg-accent-soft:rgba(124,157,255,.12);
  --ic-cfg-accent-border:#7C9DFF;
  --ic-cfg-primary-fg:#DCE6FF;
  --ic-cfg-primary-bg:rgba(124,157,255,.20);
  --ic-cfg-primary-border:rgba(124,157,255,.5);
  --ic-cfg-ok-fg:#7CE3B4;
  --ic-cfg-ok-bg:rgba(91,207,156,.12);
  --ic-cfg-ok-border:rgba(91,207,156,.34);
  --ic-cfg-global-fg:#F0B84F;
  --ic-cfg-global-border:rgba(240,184,79,.4);
  --ic-cfg-warn-fg:#F5CC7A;
  --ic-cfg-warn-bg:rgba(240,184,79,.12);
  --ic-cfg-warn-border:rgba(240,184,79,.36);
  --ic-cfg-danger-fg:#FF9A93;
  --ic-cfg-danger-bg:rgba(255,125,116,.16);
  --ic-cfg-danger-border:rgba(255,125,116,.40);
}
.ic-cfg-notice{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 12px;border-radius:10px;font-size:12.5px}
.ic-cfg-notice.is-ok{background:var(--ic-cfg-ok-bg);border:1px solid var(--ic-cfg-ok-border);color:var(--ic-cfg-ok-fg)}
.ic-cfg-notice.is-error{background:var(--ic-cfg-danger-bg);border:1px solid var(--ic-cfg-danger-border);color:var(--ic-cfg-danger-fg)}
.ic-cfg-health-warn{display:flex;align-items:flex-start;gap:8px;padding:9px 12px;border-radius:9px;font-size:12px;line-height:1.48;background:var(--ic-cfg-warn-bg);border:1px solid var(--ic-cfg-warn-border);color:var(--ic-cfg-warn-fg)}
.ic-cfg-close{border:0;background:transparent;color:inherit;font-size:16px;cursor:pointer;padding:0 4px}

.ic-cfg-hero{padding:16px 18px;border-radius:14px;border:1px solid var(--ic-cfg-border);background:linear-gradient(135deg,var(--ic-cfg-accent-soft) 0%,var(--ic-cfg-card-bg) 55%);display:flex;flex-direction:column;gap:10px}
.ic-cfg-hero-top{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.ic-cfg-brand-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ic-cfg-brand-name{margin:0;font-size:16px;font-weight:700;letter-spacing:-0.01em;color:var(--ic-cfg-heading)}
.ic-cfg-brand-pill{padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:600;border:1px solid var(--ic-cfg-primary-border);background:var(--ic-cfg-primary-bg);color:var(--ic-cfg-primary-fg)}
.ic-cfg-credit{font-size:11.5px;color:var(--ic-cfg-faint);letter-spacing:0.01em}
.ic-cfg-hero-tagline{margin:0;font-size:12.5px;color:var(--ic-cfg-muted);line-height:1.55}
.ic-cfg-pillars{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:9px;margin-top:2px}
.ic-cfg-pillar{padding:10px 12px;border-radius:10px;border:1px solid var(--ic-cfg-border);background:var(--ic-cfg-surface);display:flex;flex-direction:column;gap:4px}
.ic-cfg-pillar-title{font-size:12.5px;font-weight:600;color:var(--ic-cfg-heading)}
.ic-cfg-pillar-desc{font-size:11.5px;color:var(--ic-cfg-muted);line-height:1.48}

.ic-cfg-guide-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.ic-cfg-guide-item{padding:11px 12px;border-radius:10px;border:1px solid var(--ic-cfg-divider);background:var(--ic-cfg-surface);display:flex;flex-direction:column;gap:7px}
.ic-cfg-guide-title{display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:600;color:var(--ic-cfg-heading)}
.ic-cfg-guide-num{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;background:var(--ic-cfg-primary-bg);border:1px solid var(--ic-cfg-primary-border);color:var(--ic-cfg-primary-fg);font-size:10.5px;font-weight:700;flex:0 0 auto}
.ic-cfg-guide-list{margin:0;padding-left:16px;display:flex;flex-direction:column;gap:5px;font-size:11.5px;line-height:1.52;color:var(--ic-cfg-muted)}

.ic-cfg-card{padding:14px 16px;border-radius:12px;border:1px solid var(--ic-cfg-border);background:var(--ic-cfg-card-bg);display:flex;flex-direction:column;gap:12px}
.ic-cfg-title-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.ic-cfg-toolbar{display:flex;align-items:center;gap:10px}
.ic-cfg-check-inline{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--ic-cfg-muted);cursor:pointer;white-space:nowrap}
.ic-cfg-check-inline input{accent-color:var(--ic-cfg-accent)}
.ic-cfg-h3{margin:0;font-size:14px;font-weight:600;color:var(--ic-cfg-heading)}
.ic-cfg-h4{font-size:12.5px;font-weight:600;color:var(--ic-cfg-heading)}
.ic-cfg-desc{margin:3px 0 0;font-size:12px;color:var(--ic-cfg-muted)}

.ic-cfg-scope-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px}
.ic-cfg-radio{display:flex;flex-direction:column;gap:6px;padding:11px 12px;border-radius:10px;border:1px solid var(--ic-cfg-border);background:var(--ic-cfg-surface);color:var(--ic-cfg-fg);text-align:left;cursor:pointer}
.ic-cfg-radio:hover{border-color:var(--ic-cfg-border-strong);background:var(--ic-cfg-surface-hover)}
.ic-cfg-radio.is-selected{border-color:var(--ic-cfg-accent-border);background:var(--ic-cfg-accent-soft)}
.ic-cfg-radio-head{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--ic-cfg-heading)}
.ic-cfg-dot{width:10px;height:10px;border-radius:50%;border:2px solid var(--ic-cfg-border-strong)}
.ic-cfg-dot.is-on{border-color:var(--ic-cfg-accent);background:var(--ic-cfg-accent)}
.ic-cfg-radio-sub{font-size:11.5px;color:var(--ic-cfg-muted);line-height:1.45}

.ic-cfg-toggle{display:flex;align-items:flex-start;gap:10px;padding:8px 10px;border-radius:9px;background:var(--ic-cfg-row-bg);cursor:pointer}
.ic-cfg-toggle input{margin-top:3px;accent-color:var(--ic-cfg-accent)}
.ic-cfg-toggle-title{font-size:12.5px;font-weight:500;color:var(--ic-cfg-fg)}
.ic-cfg-toggle-sub{font-size:11.5px;color:var(--ic-cfg-muted)}
.ic-cfg-density-group{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid var(--ic-cfg-divider);background:var(--ic-cfg-row-bg)}
.ic-cfg-density-group.is-disabled{opacity:.52}
.ic-cfg-density-head{display:flex;flex-direction:column;gap:2px}
.ic-cfg-density-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px}
.ic-cfg-radio:disabled{cursor:not-allowed}
.ic-cfg-radio:disabled:hover{border-color:var(--ic-cfg-border);background:var(--ic-cfg-surface)}
.ic-cfg-radio.is-selected:disabled:hover{border-color:var(--ic-cfg-accent-border);background:var(--ic-cfg-accent-soft)}
.ic-cfg-diag-card{padding:6px;background:transparent;border-color:var(--ic-cfg-divider);gap:0}

.ic-cfg-presets{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:1px dashed var(--ic-cfg-border-strong)}
.ic-cfg-chip-row{display:flex;flex-wrap:wrap;gap:6px}
.ic-cfg-chip{padding:4px 10px;border-radius:999px;border:1px solid var(--ic-cfg-border);background:var(--ic-cfg-surface);color:var(--ic-cfg-fg);font-size:11.5px;cursor:pointer}
.ic-cfg-chip.is-on{border-color:var(--ic-cfg-ok-border);background:var(--ic-cfg-ok-bg);color:var(--ic-cfg-ok-fg)}
.ic-cfg-tag{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;background:var(--ic-cfg-primary-bg);border:1px solid var(--ic-cfg-primary-border);color:var(--ic-cfg-primary-fg);font-size:11.5px}
.ic-cfg-tag button{border:0;background:transparent;color:inherit;cursor:pointer;padding:0}
.ic-cfg-inline-form{display:flex;gap:8px}
.ic-cfg-input,.ic-cfg-select{padding:6px 10px;border-radius:8px;border:1px solid var(--ic-cfg-border-strong);background:var(--ic-cfg-input-bg);color:var(--ic-cfg-fg);font-size:12px}
.ic-cfg-input{flex:1;min-width:140px}

.ic-cfg-subpanel{border-top:1px solid var(--ic-cfg-divider);padding-top:8px}
.ic-cfg-link-btn{border:0;background:transparent;color:var(--ic-cfg-accent);font-size:12px;cursor:pointer;padding:2px 0;font-weight:500}
.ic-cfg-meta-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin-top:10px}
.ic-cfg-field{display:flex;flex-direction:column;gap:4px;font-size:11.5px;color:var(--ic-cfg-muted)}
.ic-cfg-actions-end{grid-column:1 / -1;display:flex;justify-content:flex-end}

.ic-cfg-btn{padding:6px 11px;border-radius:8px;border:1px solid var(--ic-cfg-border);background:var(--ic-cfg-surface);color:var(--ic-cfg-fg);font-size:12px;cursor:pointer;white-space:nowrap}
.ic-cfg-btn:hover:not(:disabled){background:var(--ic-cfg-surface-hover);border-color:var(--ic-cfg-border-strong)}
.ic-cfg-btn:disabled{opacity:.45;cursor:not-allowed}
.ic-cfg-btn.is-primary{border-color:var(--ic-cfg-primary-border);background:var(--ic-cfg-primary-bg);color:var(--ic-cfg-primary-fg)}
.ic-cfg-btn.is-danger{border-color:var(--ic-cfg-danger-border);background:var(--ic-cfg-danger-bg);color:var(--ic-cfg-danger-fg)}
.ic-cfg-btn.is-danger-ghost{border-color:var(--ic-cfg-danger-border);color:var(--ic-cfg-danger-fg);background:transparent}

.ic-cfg-browser{display:grid;grid-template-columns:220px 1fr;gap:12px}
@media (max-width:720px){.ic-cfg-browser{grid-template-columns:1fr}}
.ic-cfg-ledger-list{display:flex;flex-direction:column;gap:6px;max-height:320px;overflow:auto}
.ic-cfg-ledger-item{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:9px;border:1px solid var(--ic-cfg-border);background:var(--ic-cfg-surface);color:var(--ic-cfg-fg);text-align:left;cursor:pointer}
.ic-cfg-ledger-item:hover{background:var(--ic-cfg-surface-hover)}
.ic-cfg-ledger-item.is-active{border-color:var(--ic-cfg-accent-border);background:var(--ic-cfg-accent-soft)}
.ic-cfg-ledger-top{display:flex;align-items:center;gap:6px}
.ic-cfg-ledger-name{font-size:12px;font-weight:500;color:var(--ic-cfg-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ic-cfg-ledger-meta{font-size:11px;color:var(--ic-cfg-faint)}

.ic-cfg-badge{padding:1px 6px;border-radius:999px;font-size:10.5px;border:1px solid var(--ic-cfg-border);background:var(--ic-cfg-row-bg);color:var(--ic-cfg-fg);white-space:nowrap}
.ic-cfg-badge.is-global{border-color:var(--ic-cfg-global-border);color:var(--ic-cfg-global-fg)}
.ic-cfg-badge.is-project{border-color:var(--ic-cfg-primary-border);color:var(--ic-cfg-primary-fg)}
.ic-cfg-badge.is-writable{border-color:var(--ic-cfg-ok-border);color:var(--ic-cfg-ok-fg)}

.ic-cfg-detail{padding:10px 12px;border-radius:10px;border:1px solid var(--ic-cfg-border);background:var(--ic-cfg-detail-bg);color:var(--ic-cfg-fg)}
.ic-cfg-detail-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--ic-cfg-divider)}
.ic-cfg-detail-title{display:flex;align-items:center;gap:8px}
.ic-cfg-confirm{display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--ic-cfg-danger-fg)}
.ic-cfg-muted{font-size:11px;color:var(--ic-cfg-muted)}
.ic-cfg-faint{font-size:11px;color:var(--ic-cfg-faint);margin-left:auto}
.ic-cfg-empty{font-size:12px;color:var(--ic-cfg-faint);padding:10px 0}

.ic-cfg-assets{display:flex;flex-direction:column;gap:5px;margin:10px 0;max-height:180px;overflow:auto}
.ic-cfg-asset-row{display:flex;align-items:center;gap:8px;padding:5px 7px;border-radius:7px;background:var(--ic-cfg-surface);border:1px solid var(--ic-cfg-divider);font-size:12px;color:var(--ic-cfg-fg)}
.ic-cfg-asset-label{font-weight:500}
.ic-cfg-asset-val{margin-left:auto;color:var(--ic-cfg-muted);max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.ic-cfg-import-bar{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:8px 0;border-top:1px solid var(--ic-cfg-divider);font-size:12px}
.ic-cfg-audit{margin-top:8px;padding-top:8px;border-top:1px solid var(--ic-cfg-divider)}
.ic-cfg-audit-title{font-size:11.5px;color:var(--ic-cfg-muted);margin-bottom:5px}
.ic-cfg-audit-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11.5px;padding:3px 0}

.ic-cfg-bindings{display:flex;flex-direction:column;gap:6px}
.ic-cfg-binding-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:7px 10px;border-radius:9px;background:var(--ic-cfg-row-bg);border:1px solid var(--ic-cfg-divider)}
.ic-cfg-binding-row .ic-cfg-btn{margin-left:auto}
.ic-cfg-footer{display:flex;align-items:center;justify-content:center;gap:6px;padding:6px 4px 2px;font-size:11.5px;color:var(--ic-cfg-faint)}
.ic-cfg-footer-dot{opacity:.6}
`
