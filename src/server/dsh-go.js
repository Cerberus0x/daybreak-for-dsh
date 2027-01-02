/**
 * Native dsh-Go surface registration for Daybreak for DSH.
 *
 * Registers strictly via `ctx.inject(['dshGo'], ...)` (never `'dshGo?'`, never top-level `inject`),
 * wrapping every registration in `sub.effect(...)` so Cordis and `check.mjs --load` dispose cleanly.
 *
 * Surfaces wired (matching package.json `dshGo.contributes`):
 *   - composer.strip : `strip_status`
 *   - panels         : `companion`, `reverie`, `settings`
 *   - message.actions: `remember_note`
 */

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
  getCompanionViewState,
  getReverieViewState,
  isEnglishLocale,
  MAX_PATCH_BYTES,
  truncateToastText,
} from './dsh-go-views.js'

const STRIP_DEBOUNCE_MS = 150
const FEED_DEBOUNCE_MS = 150
const DEFERRED_TIMEOUT_MS = 60_000
const MAX_REVERIE_UI_SESSIONS = 64

function cleanActionBlockText(raw, maxChars = 1500) {
  const cleaned = String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim()
  if (!cleaned) return ''
  return Array.from(cleaned).slice(0, maxChars).join('')
}

function companionShapeSig(viewState) {
  return [
    viewState.sessionEmpty,
    viewState.hasSessionSteps,
    viewState.hasSessionKv,
    viewState.hasSessionNotes,
    viewState.projectEmpty,
    viewState.hasProjectSteps,
    viewState.hasProjectKv,
    viewState.hasProjectNotes,
    viewState.hasCardActions,
  ]
    .map((b) => (b ? '1' : '0'))
    .join('')
}

function reverieShapeSig(viewState) {
  return [
    viewState.available ? '1' : '0',
    String(viewState.unavailableReason || ''),
    viewState.pendingUpgradeConfirm ? '1' : '0',
    viewState.hasOverviewText ? '1' : '0',
    viewState.hasHighlights ? '1' : '0',
    viewState.hasCrossProject ? '1' : '0',
    viewState.hasAnySessions ? '1' : '0',
    viewState.hasRecent ? '1' : '0',
  ].join('|')
}

function settingsShapeSig(formInfo) {
  const custom = Boolean(formInfo?.customModelActive)
  const extChoice = String(formInfo?.form?.memoryExtractChoice || '')
  const conChoice = String(formInfo?.form?.memoryConsolidateChoice || '')
  const extOpts = Array.isArray(formInfo?.extractModelOptions)
    ? formInfo.extractModelOptions.map((o) => String(o?.value || '')).join(',')
    : ''
  const conOpts = Array.isArray(formInfo?.consolidateModelOptions)
    ? formInfo.consolidateModelOptions.map((o) => String(o?.value || '')).join(',')
    : ''
  return `${custom ? '1' : '0'}|${extChoice}|${conChoice}|${extOpts}|${conOpts}`
}

function safeHttpsLink(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) return null
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username !== '' || parsed.password !== '') return null
    if (parsed.href.length > 2048) return null
    return parsed.href
  } catch {
    return null
  }
}

function extractFormPayload(rawValue) {
  if (!rawValue || typeof rawValue !== 'object') return {}
  const src =
    rawValue.values && typeof rawValue.values === 'object'
      ? rawValue.values
      : rawValue.data && typeof rawValue.data === 'object'
        ? rawValue.data
        : rawValue.form && typeof rawValue.form === 'object'
          ? rawValue.form
          : rawValue
  const out = {}
  for (const [rawKey, val] of Object.entries(src)) {
    const cleanKey = rawKey.startsWith('data.') ? rawKey.slice(5) : rawKey
    if (cleanKey.startsWith('form.')) {
      out[cleanKey.slice(5)] = val
    } else {
      out[cleanKey] = val
    }
  }
  return out
}

function formatConsolidateToast(res, isEn) {
  const status = res && typeof res.status === 'string' ? res.status : ''
  const reason = res && typeof res.reason === 'string' ? res.reason : ''
  const errCode = res && typeof res.error === 'string' ? res.error : ''
  const code = errCode || reason

  if (reason === 'delete_propagation_pending' || errCode === 'delete_propagation_pending') {
    return truncateToastText(isEn ? 'Finishing cleanup, try again soon' : '正在完成删除清理，稍后再整理')
  }
  if (status === 'disabled' || errCode === 'memory-board-disabled' || reason === 'memory-board-disabled') {
    return truncateToastText(isEn ? 'REVERIE memory is turned off' : 'REVERIE 记忆开关未开启')
  }
  if (reason === 'workspace_busy' || errCode === 'workspace_busy') {
    return truncateToastText(isEn ? 'Sync already in progress' : '整理正在进行中，请稍候')
  }
  if (
    reason === 'retry_backoff' ||
    errCode === 'retry_backoff' ||
    reason === 'cooldown_deferred' ||
    errCode === 'cooldown_deferred' ||
    reason === 'cooldown' ||
    errCode === 'cooldown'
  ) {
    return truncateToastText(isEn ? 'Recently synced, try again later' : '上次整理刚结束，稍后再试')
  }
  if (status === 'partial' || errCode === 'partial-capture-failure' || reason === 'partial-capture-failure') {
    return truncateToastText(isEn ? 'Some chats deferred, will retry soon' : '部分对话暂未整理完成，稍后会自动重试')
  }
  if (
    reason === 'nothing_pending' ||
    reason === 'no_changes' ||
    errCode === 'nothing_pending' ||
    errCode === 'no_changes' ||
    (status === 'skipped' && res && res.ok !== false && !errCode && !reason)
  ) {
    return truncateToastText(isEn ? 'No new memories to sync' : '目前没有需要整理的新内容')
  }
  if (/quota|rate.?limit|too_many_requests|429/i.test(code)) {
    return truncateToastText(isEn ? 'Model quota reached, switch model' : '当前模型额度不足，请在设置更换模型')
  }
  if (code === 'AUTH') {
    return truncateToastText(isEn ? 'Model authorization needs review' : '当前模型授权未通过，请检查设置')
  }
  if (!res || res.ok === false || status === 'failed' || status === 'skipped') {
    return truncateToastText(isEn ? 'Unable to sync memories right now' : '暂时未能完成整理，请稍后再试')
  }
  return truncateToastText(isEn ? 'Memories updated' : '记忆整理已完成')
}

export function registerDshGo(ctx, { companionApi, openuiHandle } = {}) {
  if (!ctx || typeof ctx.inject !== 'function' || !companionApi) return

  const reverieUiState = new Map()

  function stateKeyFor(scope) {
    return (scope && typeof scope.sessionId === 'string' && scope.sessionId.trim()) || '__default__'
  }

  function getReverieUiState(scope) {
    const key = stateKeyFor(scope)
    let entry = reverieUiState.get(key)
    if (!entry) {
      if (reverieUiState.size >= MAX_REVERIE_UI_SESSIONS) {
        const oldest = reverieUiState.keys().next().value
        if (oldest !== undefined) reverieUiState.delete(oldest)
      }
      entry = { query: '', selectedThreadId: '', selectedScopeKey: '', seq: 0, deletingThreadId: '' }
      reverieUiState.set(key, entry)
    }
    return entry
  }

  function syncReverieUiAfterEmptyCheck(ui, raw) {
    if (
      raw &&
      raw.available !== false &&
      typeof raw.totalSessions === 'number' &&
      Number.isFinite(raw.totalSessions) &&
      raw.totalSessions === 0 &&
      (!Array.isArray(raw.sessions) || raw.sessions.length === 0)
    ) {
      const changed = ui.query !== '' || ui.selectedThreadId !== '' || ui.selectedScopeKey !== ''
      if (changed) {
        ui.seq += 1
        ui.query = ''
        ui.selectedThreadId = ''
        ui.selectedScopeKey = ''
      }
      return changed
    }
    return false
  }

  ctx.inject(['dshGo'], (sub) => {
    const dshGo = sub && sub.dshGo
    if (!dshGo) return

    const effect = (fn, label) => {
      if (typeof sub.effect === 'function') return sub.effect(fn, label)
      return fn()
    }

    const readCardActions = (sessionId) => {
      if (!openuiHandle || typeof openuiHandle.getCardActions !== 'function') return []
      try {
        const items = openuiHandle.getCardActions(sessionId)
        return Array.isArray(items) ? items : []
      } catch {
        return []
      }
    }

    const recordPanelCaps = (caps) => {
      try {
        companionApi.hostDiagnostics?.recordHostCaps(caps, { bridgeVersion: dshGo.bridge })
      } catch {
        /* ignore diagnostics errors */
      }
    }

    const recordCapOutcome = (key, outcome) => {
      try {
        companionApi.hostDiagnostics?.recordAttempt(key, outcome)
      } catch {
        /* ignore diagnostics errors */
      }
    }

    /* ---------------------------------------------------- 1. strip_status */
    effect(
      () =>
        dshGo.strip('strip_status', (scope, emit, caps) => {
          let disposed = false
          let timer = null
          let inFlight = false
          let queued = false
          const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''

          const pushNow = async () => {
            if (disposed) return
            if (inFlight) {
              queued = true
              return
            }
            inFlight = true
            try {
              const data = await companionApi.getCompanionData(sid)
              if (disposed) return
              emit(buildStripStatusData(data, caps?.locale))
              recordCapOutcome('composerStrip', 'succeeded')
            } catch {
              if (!disposed) {
                emit(buildStripStatusData(null, caps?.locale))
              }
            } finally {
              inFlight = false
              if (queued && !disposed) {
                queued = false
                schedulePush()
              }
            }
          }

          const schedulePush = () => {
            if (disposed) return
            if (timer !== null) clearTimeout(timer)
            timer = setTimeout(() => {
              timer = null
              if (!disposed) void pushNow()
            }, STRIP_DEBOUNCE_MS)
            if (typeof timer.unref === 'function') timer.unref()
          }

          const unsubLedger = companionApi.subscribe((changedSid) => {
            if (disposed) return
            if (!changedSid || !sid || changedSid === sid) schedulePush()
          })

          return pushNow().then(() => () => {
            disposed = true
            if (timer !== null) {
              clearTimeout(timer)
              timer = null
            }
            try { unsubLedger() } catch { /* ignore */ }
          })
        }),
      'daybreak: dsh-go strip_status',
    )

    /* --------------------------------------------------- 2. panel: companion */
    effect(
      () =>
        dshGo.panel('companion', {
          async view(scope, caps) {
            recordPanelCaps(caps)
            const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
            const data = await companionApi.getCompanionData(sid).catch(() => null)
            const cardActions = readCardActions(sid)
            const view = buildCompanionView(caps, getCompanionViewState(data, cardActions, caps?.locale))
            recordCapOutcome('panels', 'succeeded')
            if (view && view.v === 2) recordCapOutcome('v2Views', 'succeeded')
            return view
          },
          data(scope, emit, caps) {
            let disposed = false
            let timer = null
            let inFlight = false
            let queued = false
            let prevShapeSig = null
            const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''

            const push = async () => {
              if (disposed) return
              if (inFlight) {
                queued = true
                return
              }
              inFlight = true
              try {
                const raw = await companionApi.getCompanionData(sid)
                if (disposed) return
                const cardActions = readCardActions(sid)
                const nextShapeSig = companionShapeSig(getCompanionViewState(raw, cardActions, caps?.locale))
                emit(buildCompanionPanelData(raw, cardActions, caps?.locale))
                if (prevShapeSig !== null && prevShapeSig !== nextShapeSig) {
                  try { dshGo.refresh('companion', scope) } catch { /* ignore */ }
                }
                prevShapeSig = nextShapeSig
              } catch {
                /* keep last good frame */
              } finally {
                inFlight = false
                if (queued && !disposed) {
                  queued = false
                  schedule()
                }
              }
            }

            const schedule = () => {
              if (disposed) return
              if (timer !== null) clearTimeout(timer)
              timer = setTimeout(() => {
                timer = null
                if (!disposed) void push()
              }, FEED_DEBOUNCE_MS)
              if (typeof timer.unref === 'function') timer.unref()
            }

            const unsubLedger = companionApi.subscribe((changedSid) => {
              if (disposed) return
              if (!changedSid || !sid || changedSid === sid) schedule()
            })
            const unsubCards =
              openuiHandle && typeof openuiHandle.subscribeCardActions === 'function'
                ? openuiHandle.subscribeCardActions((changedSid) => {
                    if (disposed) return
                    if (!changedSid || !sid || changedSid === sid) schedule()
                  })
                : () => {}

            void push()

            return () => {
              disposed = true
              if (timer !== null) {
                clearTimeout(timer)
                timer = null
              }
              try { unsubLedger() } catch { /* ignore */ }
              try { unsubCards() } catch { /* ignore */ }
            }
          },
          actions: {
            run_card_action(scope, event) {
              const isEn = isEnglishLocale(event?.locale)
              const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
              const actionId =
                (event && event.value && typeof event.value.actionId === 'string' && event.value.actionId) ||
                (event && event.value && typeof event.value.id === 'string' && event.value.id) ||
                ''
              const list = readCardActions(sid)
              const target = list.find((item) => item && item.id === actionId)
              if (!target) {
                return { toast: truncateToastText(isEn ? 'Card action is no longer active' : '该卡片操作已过期') }
              }
              if (target.kind === 'insert') {
                const text = cleanActionBlockText(target.text, 1500)
                if (!text) return { toast: truncateToastText(isEn ? 'Nothing to insert' : '没有可填入的内容') }
                return { insert: text }
              }
              if (target.kind === 'copy') {
                const text = cleanActionBlockText(target.text, 1500)
                if (!text) return { toast: truncateToastText(isEn ? 'Nothing to copy' : '没有可复制的内容') }
                return [
                  { type: 'copy', text },
                  { type: 'toast', text: truncateToastText(isEn ? 'Copied to clipboard' : '已复制到剪贴板') },
                ]
              }
              if (target.kind === 'link') {
                const href = safeHttpsLink(target.url)
                if (!href) {
                  return { toast: truncateToastText(isEn ? 'Only secure web links can open' : '仅支持打开安全的网页链接') }
                }
                return { link: href }
              }
              return { toast: truncateToastText(isEn ? 'Unsupported card action' : '暂不支持此卡片操作') }
            },
            open_reverie() {
              return { open: 'panel:reverie' }
            },
          },
        }),
      'daybreak: dsh-go companion panel',
    )

    /* ----------------------------------------------------- 3. panel: reverie */
    effect(
      () =>
        dshGo.panel('reverie', {
          async view(scope, caps) {
            recordPanelCaps(caps)
            const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
            const ui = getReverieUiState(scope)
            const raw = await companionApi
              .getReverieData(sid, { query: ui.query, selectedThreadId: ui.selectedThreadId })
              .catch(() => ({ available: false, unavailableReason: 'mempipe-unavailable' }))
            syncReverieUiAfterEmptyCheck(ui, raw)
            const view = buildReverieView(caps, getReverieViewState(raw, caps?.locale))
            recordCapOutcome('panels', 'succeeded')
            if (view && view.v === 2) recordCapOutcome('v2Views', 'succeeded')
            return view
          },
          data(scope, emit, caps) {
            let disposed = false
            let timer = null
            let inFlight = false
            let queued = false
            let prevShapeSig = null
            const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''

            const push = async () => {
              if (disposed) return
              if (inFlight) {
                queued = true
                return
              }
              inFlight = true
              try {
                const ui = getReverieUiState(scope)
                const startSeq = ui.seq
                const startQuery = ui.query
                const raw = await companionApi.getReverieData(sid, {
                  query: ui.query,
                  selectedThreadId: ui.selectedThreadId,
                })
                if (disposed) return
                // Never emit a stale background frame if the user typed/selected while getReverieData was in flight.
                if (ui.seq !== startSeq || ui.query !== startQuery) {
                  queued = true
                  return
                }
                const clearedEmpty = syncReverieUiAfterEmptyCheck(ui, raw)
                const effectiveRaw = clearedEmpty ? { ...raw, query: '', selectedSession: null } : raw
                const nextShapeSig = reverieShapeSig(getReverieViewState(effectiveRaw, caps?.locale))
                emit(buildReveriePanelData(effectiveRaw, caps?.locale))
                if (prevShapeSig !== null && prevShapeSig !== nextShapeSig) {
                  try { dshGo.refresh('reverie', scope) } catch { /* ignore */ }
                }
                prevShapeSig = nextShapeSig
              } catch {
                /* keep last good frame */
              } finally {
                inFlight = false
                if (queued && !disposed) {
                  queued = false
                  schedule()
                }
              }
            }

            const schedule = () => {
              if (disposed) return
              if (timer !== null) clearTimeout(timer)
              timer = setTimeout(() => {
                timer = null
                if (!disposed) void push()
              }, FEED_DEBOUNCE_MS)
              if (typeof timer.unref === 'function') timer.unref()
            }

            const unsub = companionApi.subscribe(() => {
              if (!disposed) schedule()
            })

            void push()

            return () => {
              disposed = true
              if (timer !== null) {
                clearTimeout(timer)
                timer = null
              }
              try { unsub() } catch { /* ignore */ }
            }
          },
          actions: {
            // P0-7 + P1-3: textField onChange has userGesture=false -> MUST return ONLY `{ patch }`,
            // NEVER `toast`, and MUST omit `query` so Flutter owns the active input draft.
            async filter(scope, event) {
              const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
              const ui = getReverieUiState(scope)
              const rawVal = event?.value
              const nextQuery = typeof rawVal === 'string'
                ? rawVal
                : rawVal && typeof rawVal === 'object' && typeof rawVal.value === 'string'
                  ? rawVal.value
                  : rawVal && typeof rawVal === 'object' && typeof rawVal.query === 'string'
                    ? rawVal.query
                    : ''
              const reqSeq = ++ui.seq
              ui.query = Array.from(nextQuery).slice(0, 80).join('')
              const raw = await companionApi.getReverieData(sid, {
                query: ui.query,
                selectedThreadId: ui.selectedThreadId,
              })
              if (ui.seq !== reqSeq) {
                return { patch: {} }
              }
              if (!raw || !raw.selectedSession) {
                ui.selectedThreadId = ''
                ui.selectedScopeKey = ''
              }
              return { patch: buildReverieFilterPatch(raw, event?.locale) }
            },
            async select_session(scope, event) {
              const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
              const ui = getReverieUiState(scope)
              const val = event && event.value && typeof event.value === 'object' ? event.value : {}
              const threadId = typeof val.threadId === 'string' ? val.threadId.trim() : ''
              const scopeKey = typeof val.scopeKey === 'string' ? val.scopeKey.trim() : ''
              const reqSeq = ++ui.seq
              ui.selectedThreadId = threadId
              ui.selectedScopeKey = scopeKey
              const raw = await companionApi.getReverieData(sid, {
                query: ui.query,
                selectedThreadId: ui.selectedThreadId,
              })
              if (ui.seq !== reqSeq) {
                return { patch: {} }
              }
              if (!raw || !raw.selectedSession) {
                ui.selectedThreadId = ''
                ui.selectedScopeKey = ''
              } else if (typeof raw.selectedSession.scopeKey === 'string' && raw.selectedSession.scopeKey.trim()) {
                ui.selectedScopeKey = raw.selectedSession.scopeKey.trim()
              }
              return { patch: buildReverieSelectionPatch(raw, event?.locale) }
            },
            // P0-7: Consolidate MUST use deferred effect with pending.label <= 16 codepoints & deferred-only effects.
            consolidate(scope, event) {
              const isEn = isEnglishLocale(event?.locale)
              const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
              return {
                pending: {
                  label: isEn ? 'Syncing memory' : '正在整理记忆',
                  timeoutMs: DEFERRED_TIMEOUT_MS,
                },
                result: async (signal) => {
                  if (signal && signal.aborted) return []
                  let res
                  try {
                    res = await companionApi.consolidateReverie(sid)
                  } catch (err) {
                    res = { ok: false, error: (err && err.code) || 'consolidate_failed' }
                  }
                  if (signal && signal.aborted) return []
                  const ui = getReverieUiState(scope)
                  const readSeq = ui.seq
                  let fresh = null
                  try {
                    fresh = await companionApi.getReverieData(sid, {
                      query: ui.query,
                      selectedThreadId: ui.selectedThreadId,
                    })
                  } catch {
                    fresh = null
                  }
                  if (signal && signal.aborted) return []
                  const toastEffect = { type: 'toast', text: formatConsolidateToast(res, isEn) }
                  if (!fresh) return [toastEffect]
                  const patchData = buildReveriePanelData(fresh, event?.locale, { maxBytes: MAX_PATCH_BYTES })
                  if (ui.seq !== readSeq) delete patchData.query
                  return [
                    { type: 'patch', data: patchData },
                    toastEffect,
                  ]
                },
              }
            },
            // P0-7: Confirm-Delete MUST use deferred effect, check signal before starting & before returning, NEVER kill Python worker mid-delete.
            async confirm_delete(scope, event) {
              const isEn = isEnglishLocale(event?.locale)
              const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
              const ui = getReverieUiState(scope)
              const confirmed = Boolean(event && event.value && event.value.confirmed === true)
              if (!confirmed) {
                const reqSeq = ++ui.seq
                ui.selectedThreadId = ''
                ui.selectedScopeKey = ''
                const fresh = await companionApi.getReverieData(sid, { query: ui.query, selectedThreadId: '' })
                if (ui.seq !== reqSeq) return { patch: {} }
                return { patch: buildReverieSelectionPatch(fresh, event?.locale) }
              }
              if (!ui.selectedThreadId) {
                return { toast: truncateToastText(isEn ? 'Select a memory item first' : '请先点选一条对话记忆') }
              }
              const targetThreadId = ui.selectedThreadId
              if (ui.deletingThreadId === targetThreadId) {
                return { toast: truncateToastText(isEn ? 'Deletion already in progress' : '正在删除这段记忆，请稍候') }
              }
              const checkRaw = await companionApi
                .getReverieData(sid, { query: ui.query, selectedThreadId: targetThreadId })
                .catch(() => null)
              const visibleSessions = Array.isArray(checkRaw?.sessions) ? checkRaw.sessions : []
              const visibleMatch = visibleSessions.find((s) => s && s.threadId === targetThreadId)
              if (!visibleMatch) {
                ui.seq += 1
                ui.selectedThreadId = ''
                ui.selectedScopeKey = ''
                const clearedRaw = checkRaw ? { ...checkRaw, selectedSession: null } : { selectedSession: null }
                return [
                  { type: 'patch', data: buildReverieSelectionPatch(clearedRaw, event?.locale) },
                  { type: 'toast', text: truncateToastText(isEn ? 'Select a visible memory item first' : '请先点选当前列表中的对话记忆') },
                ]
              }
              const targetScopeKey =
                (typeof visibleMatch.scopeKey === 'string' && visibleMatch.scopeKey.trim()) ||
                ui.selectedScopeKey ||
                (typeof checkRaw?.scopeKey === 'string' ? checkRaw.scopeKey : '')
              return {
                pending: {
                  label: isEn ? 'Deleting memory' : '正在删除记忆',
                  timeoutMs: DEFERRED_TIMEOUT_MS,
                },
                result: async (signal) => {
                  if (signal && signal.aborted) return []
                  if (ui.deletingThreadId === targetThreadId) {
                    return [
                      {
                        type: 'toast',
                        text: truncateToastText(isEn ? 'Deletion already in progress' : '正在删除这段记忆，请稍候'),
                      },
                    ]
                  }
                  ui.deletingThreadId = targetThreadId
                  // Let atomic deletion + BFS propagation complete cleanly without aborting the Python worker.
                  let res
                  try {
                    res = await companionApi.deleteReverieSession(sid, {
                      scopeKey: targetScopeKey,
                      threadId: targetThreadId,
                    })
                  } catch {
                    res = { ok: false, incomplete: false, error: 'delete_failed' }
                  } finally {
                    if (ui.deletingThreadId === targetThreadId) ui.deletingThreadId = ''
                  }
                  if (res && (res.ok === true || res.incomplete === true) && ui.selectedThreadId === targetThreadId) {
                    ui.seq += 1
                    ui.selectedThreadId = ''
                    ui.selectedScopeKey = ''
                  }
                  if (signal && signal.aborted) return []
                  const postSeq = ui.seq
                  let fresh = null
                  try {
                    fresh = await companionApi.getReverieData(sid, {
                      query: ui.query,
                      selectedThreadId: ui.selectedThreadId,
                    })
                  } catch {
                    fresh = null
                  }
                  if (signal && signal.aborted) return []
                  const toastText = res && res.ok === true
                    ? (isEn ? 'Memory removed' : '已删除这段对话记忆')
                    : res && res.incomplete === true
                      ? (isEn ? 'Cleanup will finish in background' : '已开始清理，剩余部分将在后台完成')
                      : (isEn ? 'Unable to delete memory right now' : '暂时无法删除这段记忆')
                  const toastEffect = { type: 'toast', text: truncateToastText(toastText) }
                  if (!fresh) return [toastEffect]
                  const clearedEmpty = syncReverieUiAfterEmptyCheck(ui, fresh)
                  const effectiveFresh = clearedEmpty ? { ...fresh, query: '', selectedSession: null } : fresh
                  const patchData = buildReveriePanelData(effectiveFresh, event?.locale, { maxBytes: MAX_PATCH_BYTES })
                  if (ui.seq !== postSeq && !clearedEmpty) delete patchData.query
                  return [
                    { type: 'patch', data: patchData },
                    toastEffect,
                  ]
                },
              }
            },
            async upgrade_consent(scope, event) {
              const isEn = isEnglishLocale(event?.locale)
              const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
              const enabled = Boolean(event && event.value && event.value.enabled === true)
              try {
                await companionApi.dismissUpgradeConfirm(enabled)
              } catch {
                return { toast: truncateToastText(isEn ? 'Unable to update preference right now' : '暂时无法更新此项设置') }
              }
              const ui = getReverieUiState(scope)
              const fresh = await companionApi.getReverieData(sid, {
                query: ui.query,
                selectedThreadId: ui.selectedThreadId,
              })
              return [
                { type: 'refresh' },
                { type: 'patch', data: buildReveriePanelData(fresh, event?.locale, { maxBytes: MAX_PATCH_BYTES }) },
                {
                  type: 'toast',
                  text: truncateToastText(
                    enabled
                      ? (isEn ? 'Recent recall kept on' : '已保持开启近期对话回忆')
                      : (isEn ? 'Recent recall turned off' : '已关闭近期对话回忆'),
                  ),
                },
              ]
            },
          },
        }),
      'daybreak: dsh-go reverie panel',
    )

    /* ---------------------------------------------------- 4. panel: settings */
    effect(
      () =>
        dshGo.panel('settings', {
          // P0-5 & P0-6: async view inlines concrete non-empty `options` arrays (1-24 items, '__follow__' sentinel).
          async view(scope, caps) {
            recordPanelCaps(caps)
            const formInfo = await companionApi.getSettingsFormData(caps?.locale)
            const view = buildSettingsView(caps, formInfo)
            recordCapOutcome('panels', 'succeeded')
            if (view && view.v === 2) recordCapOutcome('v2Views', 'succeeded')
            if (view && Array.isArray(view.children) && view.children.some((c) => c && c.type === 'collapsible')) {
              recordCapOutcome('collapsible', 'succeeded')
            }
            return view
          },
          data(scope, emit, caps) {
            let disposed = false
            let timer = null
            let inFlight = false
            let queued = false
            let prevShapeSig = null

            const push = async () => {
              if (disposed) return
              if (inFlight) {
                queued = true
                return
              }
              inFlight = true
              try {
                const formInfo = await companionApi.getSettingsFormData(caps?.locale)
                if (disposed) return
                const nextShapeSig = settingsShapeSig(formInfo)
                emit(buildSettingsPanelData(formInfo, caps?.locale))
                if (prevShapeSig !== null && prevShapeSig !== nextShapeSig) {
                  try { dshGo.refresh('settings', scope) } catch { /* ignore */ }
                }
                prevShapeSig = nextShapeSig
              } catch {
                /* keep last good frame */
              } finally {
                inFlight = false
                if (queued && !disposed) {
                  queued = false
                  schedule()
                }
              }
            }

            const schedule = () => {
              if (disposed) return
              if (timer !== null) clearTimeout(timer)
              timer = setTimeout(() => {
                timer = null
                if (!disposed) void push()
              }, FEED_DEBOUNCE_MS)
              if (typeof timer.unref === 'function') timer.unref()
            }

            const unsub = companionApi.subscribe(() => {
              if (!disposed) schedule()
            })
            const unsubDiag =
              companionApi.hostDiagnostics && typeof companionApi.hostDiagnostics.subscribe === 'function'
                ? companionApi.hostDiagnostics.subscribe(() => {
                    if (!disposed) schedule()
                  })
                : () => {}

            void push()

            return () => {
              disposed = true
              if (timer !== null) {
                clearTimeout(timer)
                timer = null
              }
              try { unsub() } catch { /* ignore */ }
              try { unsubDiag() } catch { /* ignore */ }
            }
          },
          actions: {
            async save_settings(scope, event) {
              const isEn = isEnglishLocale(event?.locale)
              const submitted = extractFormPayload(event?.value)
              let saved
              try {
                saved = await companionApi.saveSettingsPatch(submitted)
              } catch {
                return { toast: truncateToastText(isEn ? 'Unable to save preferences right now' : '暂时无法保存设置，请稍后再试') }
              }
              if (!saved || saved.ok !== true) {
                return { toast: truncateToastText(isEn ? 'Some settings were invalid' : '部分设置项未能保存，请检查') }
              }
              let fresh = null
              try {
                fresh = await companionApi.getSettingsFormData(event?.locale)
              } catch {
                fresh = null
              }
              const toastEffect = { type: 'toast', text: truncateToastText(isEn ? 'Preferences saved' : '偏好设置已保存') }
              if (!fresh) return [toastEffect]
              return [
                { type: 'patch', data: buildSettingsPanelData(fresh, event?.locale, { maxBytes: MAX_PATCH_BYTES }) },
                toastEffect,
              ]
            },
          },
        }),
      'daybreak: dsh-go settings panel',
    )

    /* -------------------------------------------------- 5. on: remember_note */
    effect(
      () =>
        dshGo.on('remember_note', async (scope, event) => {
          const isEn = isEnglishLocale(event?.locale)
          const rawMessage = scope && typeof scope.message === 'string' ? scope.message.trim() : ''
          if (!rawMessage) {
            return { toast: truncateToastText(isEn ? 'No message text to save' : '这条消息没有可记录的文字') }
          }
          const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
          const res = await companionApi.appendQuickNote(sid, rawMessage)
          if (!res || res.ok !== true) {
            recordCapOutcome('messageActions', 'failed')
            return { toast: truncateToastText(isEn ? 'Unable to save note right now' : '当前无法写入伴生板') }
          }
          recordCapOutcome('messageActions', 'succeeded')
          return { toast: truncateToastText(isEn ? 'Saved to Companion board' : '已记入伴生板') }
        }),
      'daybreak: dsh-go remember_note',
    )

    /* ----------------------------- refresh settings panel when llm attaches */
    if (typeof companionApi.onLlmAttached === 'function') {
      effect(
        () =>
          companionApi.onLlmAttached(() => {
            try {
              dshGo.refresh('settings')
            } catch {
              /* ignore */
            }
          }),
        'daybreak: dsh-go settings llm refresh',
      )
    }
  })
}
