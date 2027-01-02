/**
 * Seam 2 — Pure, zero-IO, zero-Cordis Companion Board & Card Engine.
 *
 * Owns:
 *   1. Dual-board (`session` + `project`) state projections and checklist parsing.
 *   2. Compact strip status projection (`projectStripStatus`).
 *   3. `cardId`-addressed card registry & bounded action queue (`createCardRegistry`).
 *
 * Safe to import from Node servers, DSH Go adapters, Electron/Web clients, or
 * standalone mobile apps without dragging in SQLite, Cordis, or React.
 */

export const DEFAULT_STRIP_MAX_CHARS = 24
export const DEFAULT_MAX_SESSIONS = 64
export const DEFAULT_MAX_CARDS_PER_SESSION = 8
export const DEFAULT_MAX_ACTIONS_PER_SESSION = 12
export const DEFAULT_MAX_ACTION_TEXT_CHARS = 1500
export const DEFAULT_MAX_ACTION_URL_CHARS = 2048
export const DEFAULT_MAX_CARD_STATE_BYTES = 8 * 1024

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g
const ACTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const CARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

function isEnLocale(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en')
}

export function truncateCodepoints(text, maxChars) {
  const clean = String(text ?? '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return chars.join('')
  if (maxChars <= 0) return ''
  if (maxChars === 1) return chars.slice(0, 1).join('')
  return chars.slice(0, maxChars - 1).join('') + '…'
}

export function truncateStripText(text, maxChars = DEFAULT_STRIP_MAX_CHARS) {
  return truncateCodepoints(text, maxChars)
}

export function parseTimestampMs(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return Number.NaN
    const d = new Date(raw)
    return Number.isNaN(d.getTime()) ? Number.NaN : d.getTime()
  }
  if (raw instanceof Date) {
    const t = raw.getTime()
    return Number.isFinite(t) ? t : Number.NaN
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return Number.NaN
    const parsed = Date.parse(trimmed)
    if (!Number.isFinite(parsed)) return Number.NaN
    const d = new Date(parsed)
    return Number.isNaN(d.getTime()) ? Number.NaN : d.getTime()
  }
  return Number.NaN
}

export function formatShortTimestamp(raw, maxFallbackChars = 40) {
  const ms = parseTimestampMs(raw)
  if (!Number.isFinite(ms)) {
    return typeof raw === 'string' ? truncateCodepoints(raw, maxFallbackChars) : ''
  }
  const d = new Date(ms)
  const m = d.getMonth() + 1
  const day = d.getDate()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${m}/${day} ${hh}:${mm}`
}

export function parseChecklistItem(raw) {
  const s = String(raw || '').trim()
  if (/^\[x\]\s+/i.test(s)) return { status: 'done', label: s.replace(/^\[x\]\s+/i, '').trim() }
  if (/^\[~\]\s+/.test(s)) return { status: 'current', label: s.replace(/^\[~\]\s+/, '').trim() }
  if (/^\[\s?\]\s+/.test(s)) return { status: 'todo', label: s.replace(/^\[\s?\]\s+/, '').trim() }
  return null
}

export function findPrimaryProgress(assets) {
  if (!assets || typeof assets !== 'object') return null
  if (assets.dsh_live_progress && assets.dsh_live_progress.type === 'progress') {
    return assets.dsh_live_progress
  }
  for (const [key, asset] of Object.entries(assets)) {
    if (key.startsWith('_') || !asset || asset.type !== 'progress') continue
    return asset
  }
  return null
}

export function countVisibleAssets(assets) {
  if (!assets || typeof assets !== 'object') return 0
  let count = 0
  for (const key of Object.keys(assets)) {
    if (!key.startsWith('_')) count += 1
  }
  return count
}

/**
 * Pure projection of one ledger board (`sessionBoard` or `projectBoard`).
 */
export function projectCompanionBoard(board, locale, { nowMs = Date.now() } = {}) {
  const isEn = typeof locale === 'boolean' ? locale : isEnLocale(locale)
  const assets = board && board.assets && typeof board.assets === 'object' ? board.assets : {}
  let progressValue = 0
  let progressFraction = 0
  let progressLabel = isEn ? 'No active tasks' : '暂无进行中任务'
  let progressRingCaption = '—'
  let focusCaption = isEn ? 'Updates as you chat' : '随对话自动同步'
  let visibleCount = 0
  const steps = []
  const keyValues = []
  const notes = []

  const primaryProg = findPrimaryProgress(assets)
  if (primaryProg && primaryProg.value && typeof primaryProg.value === 'object') {
    const cur = Number.isFinite(Number(primaryProg.value.current)) ? Math.max(0, Math.round(Number(primaryProg.value.current))) : 0
    const tot = Number.isFinite(Number(primaryProg.value.total)) ? Math.max(0, Math.round(Number(primaryProg.value.total))) : 0
    if (tot > 0) {
      progressFraction = Math.max(0, Math.min(1, cur / tot))
      progressValue = Math.max(0, Math.min(100, Math.round(progressFraction * 100)))
      progressLabel = isEn ? `${cur} of ${tot} done` : `已完成 ${cur}/${tot}`
      const ratioStr = `${cur}/${tot}`
      progressRingCaption = ratioStr.length <= 6 ? ratioStr : `${progressValue}%`
    }
  }

  for (const [key, asset] of Object.entries(assets)) {
    if (key.startsWith('_') || !asset || typeof asset !== 'object') continue
    visibleCount += 1
    const label = truncateCodepoints(asset.label, 48) || truncateCodepoints(key, 48) || (isEn ? 'Item' : '记录')
    switch (asset.type) {
      case 'progress': {
        if (asset !== primaryProg && asset.value && typeof asset.value === 'object') {
          const cur = Number(asset.value.current) || 0
          const tot = Number(asset.value.total) || 0
          if (keyValues.length < 24) {
            keyValues.push({ label, value: `${cur}/${tot}`, tone: tot > 0 && cur >= tot ? 'good' : 'info' })
          }
        }
        break
      }
      case 'set': {
        const items = Array.isArray(asset.value) ? asset.value : []
        const isSavedNotes = key === 'saved_notes' || key === 'daybreak_saved_notes'
        const isChecklist = key === 'dsh_live_tasks' || items.some((x) => parseChecklistItem(x) !== null)
        if (isChecklist && !isSavedNotes) {
          for (const raw of items) {
            if (steps.length >= 12) break
            const parsed = parseChecklistItem(raw)
            if (parsed && parsed.label) {
              const cleanLabel = truncateCodepoints(parsed.label, 100)
              if (cleanLabel) steps.push({ label: cleanLabel, status: parsed.status })
            } else {
              const clean = truncateCodepoints(String(raw || ''), 100)
              if (clean) steps.push({ label: clean, status: 'todo' })
            }
          }
        } else {
          const icon = isSavedNotes ? 'bookmark' : 'note'
          const noteSubtitle = isSavedNotes ? (isEn ? 'Saved notes' : '已记笔记') : label
          for (const raw of items) {
            if (notes.length >= 24) break
            const clean = truncateCodepoints(String(raw || ''), 100)
            if (!clean) continue
            notes.push({
              title: clean,
              subtitle: noteSubtitle,
              icon,
            })
          }
        }
        break
      }
      case 'text': {
        const val = truncateCodepoints(String(asset.value || ''), 140)
        if (!val) break
        if (/goal|focus|焦点|目标/i.test(key + ' ' + label)) {
          focusCaption = truncateCodepoints(val, 48)
        }
        if (keyValues.length < 24) {
          keyValues.push({ label, value: val })
        }
        break
      }
      case 'number': {
        const num = Number(asset.value)
        if (!Number.isFinite(num)) break
        const valStr = asset.max !== undefined && Number.isFinite(Number(asset.max)) ? `${num}/${asset.max}` : String(num)
        if (keyValues.length < 24) keyValues.push({ label, value: valStr })
        break
      }
      case 'record': {
        if (asset.value && typeof asset.value === 'object') {
          for (const [rk, rv] of Object.entries(asset.value)) {
            if (keyValues.length >= 24) break
            const subKey = truncateCodepoints(rk, 48)
            keyValues.push({
              label: subKey ? truncateCodepoints(`${label} · ${subKey}`, 48) : label,
              value: truncateCodepoints(String(rv ?? ''), 120),
            })
          }
        }
        break
      }
      case 'series': {
        const arr = Array.isArray(asset.value) ? asset.value : []
        if (arr.length > 0 && keyValues.length < 24) {
          const last = arr[arr.length - 1]
          keyValues.push({
            label,
            value: isEn ? `Latest ${last} (${arr.length} pts)` : `最新 ${last}（共 ${arr.length} 项）`,
          })
        }
        break
      }
      case 'deadline': {
        const at = parseTimestampMs(asset.value)
        const overdue = Number.isFinite(at) && at <= nowMs
        const formatted = formatShortTimestamp(asset.value)
        if (formatted && keyValues.length < 24) {
          keyValues.push({
            label,
            value: formatted,
            tone: overdue ? 'warn' : 'info',
          })
        }
        break
      }
      default:
        break
    }
  }

  return {
    visibleCount,
    isEmpty: visibleCount === 0,
    progressValue,
    progressFraction,
    progressLabel,
    progressRingCaption,
    focusCaption,
    steps,
    keyValues,
    notes,
  }
}

/**
 * Pure projection for the compact composer strip status bar.
 */
export function projectStripStatus(companionData, locale) {
  const isEn = isEnLocale(locale)
  const sessionAssets = companionData?.sessionBoard?.assets || {}
  const projectAssets = companionData?.projectBoard?.assets || {}
  const prog = findPrimaryProgress(sessionAssets) || findPrimaryProgress(projectAssets)

  if (prog && prog.value && typeof prog.value === 'object') {
    const cur = Number.isFinite(Number(prog.value.current)) ? Math.max(0, Math.round(Number(prog.value.current))) : 0
    const tot = Number.isFinite(Number(prog.value.total)) ? Math.max(0, Math.round(Number(prog.value.total))) : 0
    if (tot > 0) {
      const done = cur >= tot
      const text = done
        ? (isEn ? `Phase done ${cur}/${tot}` : `本阶段已完成 ${cur}/${tot}`)
        : (isEn ? `Tasks ${cur}/${tot}` : `任务进度 ${cur}/${tot}`)
      return {
        text: truncateStripText(text),
        icon: done ? 'check' : 'sparkle',
        tone: done ? 'good' : 'info',
        progress: Math.max(0, Math.min(1, cur / tot)),
      }
    }
  }

  const pending = Number(companionData?.pendingIntents) || 0
  if (pending > 0) {
    return {
      text: truncateStripText(isEn ? `${pending} action waiting` : `${pending} 项操作待处理`),
      icon: 'bell',
      tone: 'warn',
      progress: null,
    }
  }

  const itemCount = countVisibleAssets(sessionAssets) + countVisibleAssets(projectAssets)
  if (itemCount > 0) {
    return {
      text: truncateStripText(isEn ? `Companion · ${itemCount} items` : `伴生板 · ${itemCount} 项记录`),
      icon: 'panel',
      tone: 'info',
      progress: null,
    }
  }

  const memStats = companionData?.memoryStats
  const memCount = (memStats && (Number(memStats.itemCount) || Number(memStats.rolloutCount))) || 0
  if (companionData?.memoryEnabled && companionData?.memoryAvailable && memCount > 0) {
    return {
      text: truncateStripText(isEn ? `REVERIE · ${memCount} notes` : `REVERIE · ${memCount} 条记忆`),
      icon: 'sparkle',
      tone: 'muted',
      progress: null,
    }
  }

  return {
    text: truncateStripText(isEn ? 'Companion ready' : '伴生已就绪'),
    icon: 'sparkle',
    tone: 'muted',
    progress: null,
  }
}

/**
 * Pure portable FNV-1a 32-bit hash for deterministic cardId generation.
 */
function fnv1aHex(input) {
  const str = String(input ?? '')
  let hash = 0x811c9dc5
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function makeCardId(seq, title = '', firstActionLabel = '') {
  const safeSeq = Number.isInteger(seq) && seq > 0 ? seq : 1
  const digest = fnv1aHex(`${safeSeq}\0${String(title ?? '')}\0${String(firstActionLabel ?? '')}`)
  return `card_${safeSeq}_${digest}`
}

function defaultNormalizeAction(raw, maxTextChars, maxUrlChars) {
  if (!raw || typeof raw !== 'object') return null
  const kind = raw.kind
  if (kind !== 'insert' && kind !== 'copy' && kind !== 'link') return null
  const cleanLabel = truncateCodepoints(raw.label, 40)
  if (!cleanLabel) return null
  if (kind === 'link') {
    if (typeof raw.url !== 'string') return null
    const url = raw.url.trim()
    if (!url || url.length > maxUrlChars) return null
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
    } catch {
      return null
    }
    return { kind: 'link', label: cleanLabel, url }
  }
  if (typeof raw.text !== 'string') return null
  const text = raw.text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
  if (!text) return null
  const chars = Array.from(text)
  const bounded = chars.length > maxTextChars ? chars.slice(0, maxTextChars).join('') : text
  return { kind, label: cleanLabel, text: bounded }
}

function cloneBoundedState(rawState, maxBytes = DEFAULT_MAX_CARD_STATE_BYTES) {
  if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) return {}
  let text
  try {
    text = JSON.stringify(rawState)
  } catch {
    return null
  }
  if (typeof text !== 'string') return {}
  // UTF-8 byte length estimate portable across browser & Node.
  const byteLen = typeof Buffer !== 'undefined'
    ? Buffer.byteLength(text, 'utf8')
    : typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(text).length
      : text.length * 3
  if (byteLen > maxBytes) return null
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return null
  }
}

/**
 * Pure per-session LRU card registry & bounded action queue.
 *
 * Each session stores:
 *   - `cards`: newest-first array of `{ cardId, title, createdAt, state, actions }`
 *   - Backward-compatible `set(sid, actions)`: replaces the session's active card list
 *     (matching historical single-card `createCardActionHub` semantics, including
 *     clearing cleanly on `set(sid, [])`).
 *   - `recordCard(sid, { cardId?, title?, actions, state? })`: prepends/updates a
 *     card addressed by stable `cardId` without wiping earlier interactive cards.
 */
export function createCardRegistry(opts = {}) {
  const maxSessions = Number.isInteger(opts.maxSessions) && opts.maxSessions > 0
    ? opts.maxSessions
    : DEFAULT_MAX_SESSIONS
  const maxCardsPerSession = Number.isInteger(opts.maxCardsPerSession) && opts.maxCardsPerSession > 0
    ? opts.maxCardsPerSession
    : DEFAULT_MAX_CARDS_PER_SESSION
  const maxActionsPerSession = Number.isInteger(opts.maxActionsPerSession) && opts.maxActionsPerSession > 0
    ? opts.maxActionsPerSession
    : DEFAULT_MAX_ACTIONS_PER_SESSION
  const maxTextChars = Number.isInteger(opts.maxTextChars) && opts.maxTextChars > 0
    ? opts.maxTextChars
    : DEFAULT_MAX_ACTION_TEXT_CHARS
  const maxUrlChars = Number.isInteger(opts.maxUrlChars) && opts.maxUrlChars > 0
    ? opts.maxUrlChars
    : DEFAULT_MAX_ACTION_URL_CHARS
  const maxCardStateBytes = Number.isInteger(opts.maxCardStateBytes) && opts.maxCardStateBytes > 0
    ? opts.maxCardStateBytes
    : DEFAULT_MAX_CARD_STATE_BYTES
  const normalizeAction = typeof opts.normalizeAction === 'function'
    ? opts.normalizeAction
    : defaultNormalizeAction
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now()

  const sessions = new Map() // sessionId -> CardEntry[] (newest first)
  const listeners = new Set()
  let cardSeq = 0

  const notify = (sessionId) => {
    for (const fn of listeners) {
      try {
        fn(sessionId)
      } catch {
        // isolate subscriber errors
      }
    }
  }

  const touchSession = (key, cards) => {
    sessions.delete(key)
    sessions.set(key, cards)
    while (sessions.size > maxSessions) {
      const oldestKey = sessions.keys().next().value
      sessions.delete(oldestKey)
    }
  }

  const AUTO_ACTION_ID_RE = /^act_\d+$/

  const sanitizeActions = (rawActions, { cardId, cardTitle, prefixIds } = {}) => {
    if (!Array.isArray(rawActions)) return []
    const out = []
    const seen = new Set()
    const seenIds = new Set()
    for (const item of rawActions) {
      if (out.length >= maxActionsPerSession) break
      const clean = normalizeAction(item, maxTextChars, maxUrlChars)
      if (!clean) continue
      const dedupeKey = `${clean.kind}\0${clean.kind === 'link' ? clean.url : clean.text}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const explicitId = item && typeof item.id === 'string' && ACTION_ID_RE.test(item.id)
        ? item.id
        : ''
      const seqSuffix = `_a${out.length + 1}`
      let candidate
      if (prefixIds && cardId) {
        if (!explicitId || AUTO_ACTION_ID_RE.test(explicitId)) {
          candidate = `${cardId.slice(0, Math.max(1, 64 - seqSuffix.length))}${seqSuffix}`
        } else if (explicitId.startsWith(`${cardId}_`) && explicitId.length <= 64) {
          candidate = explicitId
        } else if (explicitId.length <= 62) {
          candidate = `${cardId.slice(0, Math.max(1, 63 - explicitId.length))}_${explicitId}`
        } else {
          candidate = `${cardId.slice(0, Math.max(1, 64 - seqSuffix.length))}${seqSuffix}`
        }
      } else {
        candidate = explicitId || `act_${out.length + 1}`
      }
      let n = out.length + 1
      while (seenIds.has(candidate)) {
        const sfx = `_a${++n}`
        candidate = `${(cardId || 'act').slice(0, Math.max(1, 64 - sfx.length))}${sfx}`
      }
      seenIds.add(candidate)
      const entry = { id: candidate, ...clean }
      if (cardId) entry.cardId = cardId
      if (cardTitle) entry.cardTitle = cardTitle
      out.push(entry)
    }
    return out
  }

  const cloneAction = (a) => ({ ...a })

  const cloneCard = (c) => ({
    cardId: c.cardId,
    title: c.title,
    createdAt: c.createdAt,
    state: cloneBoundedState(c.state, maxCardStateBytes) || {},
    actions: c.actions.map(cloneAction),
  })

  const flattenActions = (cards) => {
    if (!Array.isArray(cards) || cards.length === 0) return []
    const out = []
    const seen = new Set()
    const seenIds = new Set()
    for (const card of cards) {
      for (const act of card.actions) {
        if (out.length >= maxActionsPerSession) return out
        const dedupeKey = `${act.kind}\0${act.kind === 'link' ? act.url : act.text}`
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        const cloned = cloneAction(act)
        let candidate = typeof cloned.id === 'string' && ACTION_ID_RE.test(cloned.id)
          ? cloned.id
          : `act_${out.length + 1}`
        const base = candidate
        let fIdx = 0
        while (seenIds.has(candidate)) {
          const sfx = `_f${++fIdx}`
          candidate = `${base.slice(0, Math.max(1, 64 - sfx.length))}${sfx}`
        }
        cloned.id = candidate
        seenIds.add(cloned.id)
        out.push(cloned)
      }
    }
    return out
  }

  return {
    recordCard(sessionId, spec = {}) {
      const key = String(sessionId || '__default__')
      const title = truncateCodepoints(spec?.title, 80)
      const rawActions = Array.isArray(spec?.actions) ? spec.actions : []
      const explicitCardId = typeof spec?.cardId === 'string' && CARD_ID_RE.test(spec.cardId)
        ? spec.cardId
        : ''
      const firstLabel = rawActions[0] && typeof rawActions[0].label === 'string' ? rawActions[0].label : ''
      const cardId = explicitCardId || makeCardId(++cardSeq, title, firstLabel)
      const actions = sanitizeActions(rawActions, { cardId, cardTitle: title, prefixIds: true })
      const safeState = cloneBoundedState(spec?.state, maxCardStateBytes) || {}

      const existing = sessions.get(key) || []
      const filtered = existing.filter((c) => c.cardId !== cardId)
      const entry = {
        cardId,
        title,
        createdAt: nowFn(),
        state: safeState,
        actions,
      }
      const next = [entry, ...filtered].slice(0, maxCardsPerSession)
      touchSession(key, next)
      notify(key)
      return cloneCard(entry)
    },

    set(sessionId, actions, meta) {
      if (meta && typeof meta === 'object' && (meta.title || meta.cardId)) {
        return this.recordCard(sessionId, { ...meta, actions }).actions
      }
      const key = String(sessionId || '__default__')
      const clean = sanitizeActions(actions, { cardId: '', cardTitle: '', prefixIds: false })
      if (clean.length === 0) {
        touchSession(key, [])
        notify(key)
        return []
      }
      const cardId = makeCardId(++cardSeq, '', clean[0]?.label || '')
      const entry = {
        cardId,
        title: '',
        createdAt: nowFn(),
        state: {},
        actions: clean,
      }
      touchSession(key, [entry])
      notify(key)
      return clean.map(cloneAction)
    },

    updateCardState(sessionId, cardId, statePatch) {
      const key = String(sessionId || '__default__')
      const cards = sessions.get(key)
      if (!cards || cards.length === 0) return null
      const target = cards.find((c) => c.cardId === cardId)
      if (!target) return null
      if (!statePatch || typeof statePatch !== 'object' || Array.isArray(statePatch)) {
        return cloneCard(target)
      }
      const merged = cloneBoundedState({ ...target.state, ...statePatch }, maxCardStateBytes)
      if (merged === null) return null
      target.state = merged
      touchSession(key, cards)
      notify(key)
      return cloneCard(target)
    },

    getCard(sessionId, cardId) {
      const key = String(sessionId || '__default__')
      const cards = sessions.get(key)
      if (!cards) return null
      const target = cards.find((c) => c.cardId === cardId)
      return target ? cloneCard(target) : null
    },

    listCards(sessionId) {
      const key = String(sessionId || '__default__')
      const cards = sessions.get(key)
      return cards ? cards.map(cloneCard) : []
    },

    get(sessionId) {
      const key = String(sessionId || '__default__')
      if (!sessions.has(key)) return []
      const cards = sessions.get(key)
      // Touch LRU recency.
      sessions.delete(key)
      sessions.set(key, cards)
      return flattenActions(cards)
    },

    removeCard(sessionId, cardId) {
      const key = String(sessionId || '__default__')
      const cards = sessions.get(key)
      if (!cards) return false
      const next = cards.filter((c) => c.cardId !== cardId)
      if (next.length === cards.length) return false
      touchSession(key, next)
      notify(key)
      return true
    },

    clear(sessionId) {
      const key = String(sessionId || '__default__')
      const existed = sessions.delete(key)
      if (existed) notify(key)
      return existed
    },

    size() {
      return sessions.size
    },

    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
