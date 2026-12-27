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
  buildReveriePanelData,
  buildReverieView,
  buildSettingsPanelData,
  buildSettingsView,
  buildStripStatusData,
  isEnglishLocale,
  truncateToastText,
} from './dsh-go-views.js'

const STRIP_DEBOUNCE_MS = 150
const FEED_DEBOUNCE_MS = 150
const DEFERRED_TIMEOUT_MS = 60_000
const MAX_REVERIE_UI_SESSIONS = 64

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
  if (res && res.ok) {
    if (res.status === 'skipped' && res.reason === 'no_changes') {
      return truncateToastText(isEn ? 'Memories are already up to date' : '当前记忆已是最新')
    }
    return truncateToastText(isEn ? 'Memories updated' : '记忆整理已完成')
  }
  const code = String((res && (res.error || res.reason)) || '')
  if (code === 'delete_propagation_pending') {
    return truncateToastText(isEn ? 'Cleanup in progress, try again soon' : '正在同步清理删除项，请稍后再试')
  }
  if (code === 'memory-board-disabled' || (res && res.status === 'disabled')) {
    return truncateToastText(isEn ? 'REVERIE memory is turned off' : 'REVERIE 记忆开关未开启')
  }
  if (/quota|rate.?limit|429/i.test(code)) {
    return truncateToastText(isEn ? 'Model quota reached, switch model' : '当前模型额度不足，请在设置更换模型')
  }
  if (code === 'AUTH') {
    return truncateToastText(isEn ? 'Model authorization needs review' : '当前模型授权未通过，请检查设置')
  }
  if (code === 'cooldown') {
    return truncateToastText(isEn ? 'Synced moments ago, try shortly' : '刚刚整理过，请稍后再试')
  }
  return truncateToastText(isEn ? 'Unable to sync memories right now' : '暂时未能完成整理，请稍后再试')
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
      entry = { query: '', selectedThreadId: '', selectedScopeKey: '' }
      reverieUiState.set(key, entry)
    }
    return entry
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
          const unsubCards =
            openuiHandle && typeof openuiHandle.subscribeCardActions === 'function'
              ? openuiHandle.subscribeCardActions((changedSid) => {
                  if (disposed) return
                  if (!changedSid || !sid || changedSid === sid) schedulePush()
                })
              : () => {}

          return pushNow().then(() => () => {
            disposed = true
            if (timer !== null) {
              clearTimeout(timer)
              timer = null
            }
            try { unsubLedger() } catch { /* ignore */ }
            try { unsubCards() } catch { /* ignore */ }
          })
        }),
      'daybreak: dsh-go strip_status',
    )

    /* --------------------------------------------------- 2. panel: companion */
    effect(
      () =>
        dshGo.panel('companion', {
          async view(scope, caps) {
            const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
            const data = await companionApi.getCompanionData(sid).catch(() => null)
            const cardActions = readCardActions(sid)
            const sessionKeys = Object.keys(data?.sessionBoard?.assets || {}).filter((k) => !k.startsWith('_'))
            const projectKeys = Object.keys(data?.projectBoard?.assets || {}).filter((k) => !k.startsWith('_'))
            return buildCompanionView(caps, {
              sessionEmpty: sessionKeys.length === 0,
              projectEmpty: projectKeys.length === 0,
              actionsEmpty: cardActions.length === 0,
            })
          },
          data(scope, emit, caps) {
            let disposed = false
            let timer = null
            let prevEmptySig = null
            const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''

            const push = async () => {
              if (disposed) return
              try {
                const raw = await companionApi.getCompanionData(sid)
                if (disposed) return
                const cardActions = readCardActions(sid)
                const sessionKeys = Object.keys(raw?.sessionBoard?.assets || {}).filter((k) => !k.startsWith('_'))
                const projectKeys = Object.keys(raw?.projectBoard?.assets || {}).filter((k) => !k.startsWith('_'))
                const nextEmptySig = `${sessionKeys.length === 0}|${projectKeys.length === 0}|${cardActions.length === 0}`
                emit(buildCompanionPanelData(raw, cardActions, caps?.locale))
                if (prevEmptySig !== null && prevEmptySig !== nextEmptySig) {
                  try { dshGo.refresh('companion', scope) } catch { /* ignore */ }
                }
                prevEmptySig = nextEmptySig
              } catch {
                /* keep last good frame */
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

            return push().then(() => () => {
              disposed = true
              if (timer !== null) {
                clearTimeout(timer)
                timer = null
              }
              try { unsubLedger() } catch { /* ignore */ }
              try { unsubCards() } catch { /* ignore */ }
            })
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
                const text = String(target.text || '').trim().slice(0, 1500)
                if (!text) return { toast: truncateToastText(isEn ? 'Nothing to insert' : '没有可填入的内容') }
                return { insert: text }
              }
              if (target.kind === 'copy') {
                const text = String(target.text || '').trim().slice(0, 1500)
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
            const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
            const ui = getReverieUiState(scope)
            const raw = await companionApi
              .getReverieData(sid, { query: ui.query, selectedThreadId: ui.selectedThreadId })
              .catch(() => ({ available: false, unavailableReason: 'mempipe-unavailable' }))
            return buildReverieView(caps, {
              available: raw.available !== false,
              unavailableReason: raw.unavailableReason || null,
              pendingUpgradeConfirm: Boolean(raw.pendingUpgradeConfirm),
              recentEmpty: !Array.isArray(raw.recentItems) || raw.recentItems.length === 0,
            })
          },
          data(scope, emit, caps) {
            let disposed = false
            let timer = null
            let prevShapeSig = null
            const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''

            const push = async () => {
              if (disposed) return
              try {
                const ui = getReverieUiState(scope)
                const raw = await companionApi.getReverieData(sid, {
                  query: ui.query,
                  selectedThreadId: ui.selectedThreadId,
                })
                if (disposed) return
                const nextShapeSig = `${raw.available}|${raw.unavailableReason || ''}|${Boolean(raw.pendingUpgradeConfirm)}|${(raw.recentItems || []).length === 0}`
                emit(buildReveriePanelData(raw, caps?.locale))
                if (prevShapeSig !== null && prevShapeSig !== nextShapeSig) {
                  try { dshGo.refresh('reverie', scope) } catch { /* ignore */ }
                }
                prevShapeSig = nextShapeSig
              } catch {
                /* keep last good frame */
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

            return push().then(() => () => {
              disposed = true
              if (timer !== null) {
                clearTimeout(timer)
                timer = null
              }
              try { unsub() } catch { /* ignore */ }
            })
          },
          actions: {
            // P0-7: textField onChange has userGesture=false -> MUST return ONLY `{ patch }`, NEVER `toast`!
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
              ui.query = nextQuery.slice(0, 80)
              const raw = await companionApi.getReverieData(sid, {
                query: ui.query,
                selectedThreadId: ui.selectedThreadId,
              })
              return { patch: buildReveriePanelData(raw, event?.locale) }
            },
            async select_session(scope, event) {
              const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
              const ui = getReverieUiState(scope)
              const val = event && event.value && typeof event.value === 'object' ? event.value : {}
              const threadId = typeof val.threadId === 'string' ? val.threadId.trim() : ''
              const scopeKey = typeof val.scopeKey === 'string' ? val.scopeKey.trim() : ''
              ui.selectedThreadId = threadId
              ui.selectedScopeKey = scopeKey
              const raw = await companionApi.getReverieData(sid, {
                query: ui.query,
                selectedThreadId: ui.selectedThreadId,
              })
              return { patch: buildReveriePanelData(raw, event?.locale) }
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
                  const res = await companionApi.consolidateReverie(sid)
                  if (signal && signal.aborted) return []
                  const ui = getReverieUiState(scope)
                  const fresh = await companionApi.getReverieData(sid, {
                    query: ui.query,
                    selectedThreadId: ui.selectedThreadId,
                  })
                  if (signal && signal.aborted) return []
                  return [
                    { type: 'patch', data: buildReveriePanelData(fresh, event?.locale) },
                    { type: 'toast', text: formatConsolidateToast(res, isEn) },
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
                ui.selectedThreadId = ''
                ui.selectedScopeKey = ''
                const fresh = await companionApi.getReverieData(sid, { query: ui.query, selectedThreadId: '' })
                return { patch: buildReveriePanelData(fresh, event?.locale) }
              }
              if (!ui.selectedThreadId) {
                return { toast: truncateToastText(isEn ? 'Select a memory item first' : '请先点选一条对话记忆') }
              }
              const targetThreadId = ui.selectedThreadId
              const targetScopeKey = ui.selectedScopeKey
              return {
                pending: {
                  label: isEn ? 'Deleting memory' : '正在删除记忆',
                  timeoutMs: DEFERRED_TIMEOUT_MS,
                },
                result: async (signal) => {
                  if (signal && signal.aborted) return []
                  // Let atomic deletion + BFS propagation complete cleanly without aborting the Python worker.
                  const res = await companionApi.deleteReverieSession(sid, {
                    scopeKey: targetScopeKey,
                    threadId: targetThreadId,
                  })
                  if (res && res.ok) {
                    ui.selectedThreadId = ''
                    ui.selectedScopeKey = ''
                  }
                  if (signal && signal.aborted) return []
                  const fresh = await companionApi.getReverieData(sid, {
                    query: ui.query,
                    selectedThreadId: ui.selectedThreadId,
                  })
                  if (signal && signal.aborted) return []
                  const toastText = res && res.ok
                    ? (isEn ? 'Memory removed' : '已删除该条记忆')
                    : (isEn ? 'Cleanup will finish in background' : '已开始清理，剩余部分将在后台完成')
                  return [
                    { type: 'patch', data: buildReveriePanelData(fresh, event?.locale) },
                    { type: 'toast', text: truncateToastText(toastText) },
                  ]
                },
              }
            },
            async upgrade_consent(scope, event) {
              const isEn = isEnglishLocale(event?.locale)
              const sid = (scope && typeof scope.sessionId === 'string' && scope.sessionId) || ''
              const enabled = Boolean(event && event.value && event.value.enabled === true)
              companionApi.dismissUpgradeConfirm(enabled)
              try { dshGo.refresh('reverie', scope) } catch { /* ignore */ }
              const ui = getReverieUiState(scope)
              const fresh = await companionApi.getReverieData(sid, {
                query: ui.query,
                selectedThreadId: ui.selectedThreadId,
              })
              return [
                { type: 'patch', data: buildReveriePanelData(fresh, event?.locale) },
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
            const formInfo = await companionApi.getSettingsFormData(caps?.locale)
            return buildSettingsView(caps, formInfo)
          },
          data(scope, emit, caps) {
            let disposed = false
            let timer = null

            const push = async () => {
              if (disposed) return
              try {
                const formInfo = await companionApi.getSettingsFormData(caps?.locale)
                if (disposed) return
                emit(buildSettingsPanelData(formInfo, caps?.locale))
              } catch {
                /* keep last good frame */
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

            return push().then(() => () => {
              disposed = true
              if (timer !== null) {
                clearTimeout(timer)
                timer = null
              }
              try { unsub() } catch { /* ignore */ }
            })
          },
          actions: {
            async save_settings(scope, event) {
              const isEn = isEnglishLocale(event?.locale)
              const submitted = extractFormPayload(event?.value)
              const saved = companionApi.saveSettingsPatch(submitted)
              if (!saved || saved.ok !== true) {
                return { toast: truncateToastText(isEn ? 'Some settings were invalid' : '部分设置项未能保存，请检查') }
              }
              const fresh = await companionApi.getSettingsFormData(event?.locale)
              return [
                { type: 'patch', data: buildSettingsPanelData(fresh, event?.locale) },
                { type: 'toast', text: truncateToastText(isEn ? 'Preferences saved' : '偏好设置已保存') },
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
            return { toast: truncateToastText(isEn ? 'Unable to save note right now' : '当前无法写入伴生板') }
          }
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
