/**
 * Declarative dsh-Go v2 (+ v1 fallback) view builders and data projections
 * for Daybreak for DSH (`companion`, `reverie`, `settings`, `strip_status`).
 *
 * Strict invariants:
 *   - Container style props (`card`/`padding`/`gap`/`columns`/`dividers`/`background`) ONLY on `stack` and `row`.
 *   - Never emit `style: 'primary'` on `actions` items in `v: 2` views.
 *   - Never bind `options`, input `label`, `tabs[].label`, `badge.text`, or `confirm.id` (must stay concrete when `data` is undefined).
 *   - Panel views stay well under 110 nodes, depth <= 7, and 28 KiB JSON; emitted data stays lossless JSON <= 28 KiB.
 *   - Consumer-grade bilingual copy (`zh` / `en`): zero dev jargon, `你` not `您`, no `!`/`！`/`～`, no trailing period on short hints/toasts/labels, zero Chinese characters in English.
 */

export const MAX_DATA_BYTES = 28 * 1024
export const MAX_PATCH_BYTES = 14 * 1024
const STRIP_MAX_CHARS = 24
const TOAST_MAX_CHARS = 40

const COMPANION_V2_COMPONENTS = ['tabs', 'grid', 'emptyState']
const REVERIE_V2_COMPONENTS = ['tabs', 'grid', 'textField', 'emptyState']
const SETTINGS_V2_COMPONENTS = ['form', 'toggle', 'segmented', 'stepper', 'select']

export function isEnglishLocale(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en')
}

export function truncateCodepoints(text, maxChars) {
  const clean = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return chars.join('')
  if (maxChars <= 0) return ''
  if (maxChars === 1) return chars.slice(0, 1).join('')
  return chars.slice(0, maxChars - 1).join('') + '…'
}

export function truncateMultiline(text, maxChars) {
  const normalized = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const chars = Array.from(normalized)
  if (chars.length <= maxChars) return chars.join('')
  if (maxChars <= 0) return ''
  if (maxChars === 1) return chars.slice(0, 1).join('')
  return chars.slice(0, maxChars - 1).join('').replace(/[ \n]+$/, '') + '…'
}

export function truncateStripText(text) {
  return truncateCodepoints(text, STRIP_MAX_CHARS)
}

export function truncateToastText(text) {
  return truncateCodepoints(text, TOAST_MAX_CHARS)
}

export function hasComponents(caps, required) {
  if (!caps || !Array.isArray(caps.components)) return false
  const set = new Set(caps.components)
  return required.every((name) => set.has(name))
}

export function toLosslessJson(value) {
  let raw
  try {
    raw = JSON.stringify(value)
  } catch {
    return {}
  }
  return raw === undefined ? {} : JSON.parse(raw)
}

const KNOWN_BUDGET_ARRAY_KEYS = [
  'sessionList',
  'recentList',
  'sessionNotes',
  'projectNotes',
  'sessionKeyValues',
  'projectKeyValues',
  'sessionSteps',
  'projectSteps',
  'overviewHighlights',
  'crossProjectList',
  'cardActionList',
  'v1SummaryItems',
  'recentSummary',
  'summaryItems',
]

const MULTILINE_BUDGET_TEXT_KEYS = new Set(['selectedDetail', 'summaryText'])

export function fitDataBudget(rawData, maxBytes = MAX_DATA_BYTES) {
  const budget = Number.isFinite(maxBytes) ? Math.max(2, Math.floor(maxBytes)) : MAX_DATA_BYTES
  const data = toLosslessJson(rawData)
  const sizeOf = (obj) => Buffer.byteLength(JSON.stringify(obj), 'utf8')
  if (sizeOf(data) <= budget) return data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data

  const seenArrays = new Set(KNOWN_BUDGET_ARRAY_KEYS)
  const arrayKeys = [...KNOWN_BUDGET_ARRAY_KEYS]
  for (const key of Object.keys(data)) {
    if (Array.isArray(data[key]) && !seenArrays.has(key)) {
      seenArrays.add(key)
      arrayKeys.push(key)
    }
  }

  // Pass 1: preserve as many items as possible down to a 3-item floor via binary search.
  for (const key of arrayKeys) {
    if (sizeOf(data) <= budget) return data
    const arr = data[key]
    if (!Array.isArray(arr) || arr.length <= 3) continue
    data[key] = arr.slice(0, 3)
    if (sizeOf(data) <= budget) {
      let lo = 3
      let hi = arr.length - 1
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        data[key] = arr.slice(0, mid)
        if (sizeOf(data) <= budget) {
          lo = mid
        } else {
          hi = mid - 1
        }
      }
      data[key] = arr.slice(0, lo)
      return data
    }
  }

  // Pass 2: trim long multiline summary/detail fields before popping remaining array items.
  for (const key of MULTILINE_BUDGET_TEXT_KEYS) {
    if (sizeOf(data) <= budget) return data
    if (typeof data[key] === 'string' && Array.from(data[key]).length > 160) {
      data[key] = truncateMultiline(data[key], 160)
    }
  }

  // Pass 3: pop remaining array items down to empty as needed.
  for (const key of arrayKeys) {
    if (sizeOf(data) <= budget) return data
    while (Array.isArray(data[key]) && data[key].length > 0 && sizeOf(data) > budget) {
      data[key].pop()
    }
  }

  // Pass 4: deterministic final cap shrinking remaining strings, nested objects, and excess keys.
  while (sizeOf(data) > budget) {
    let bestKey = null
    let bestBytes = 0
    for (const [key, val] of Object.entries(data)) {
      if (typeof val !== 'string' || val.length === 0) continue
      const b = Buffer.byteLength(val, 'utf8')
      if (b > bestBytes) {
        bestBytes = b
        bestKey = key
      }
    }
    if (bestKey === null) break
    const chars = Array.from(data[bestKey])
    if (chars.length <= 1) {
      data[bestKey] = ''
    } else {
      const nextLen = Math.floor(chars.length / 2)
      data[bestKey] = MULTILINE_BUDGET_TEXT_KEYS.has(bestKey)
        ? truncateMultiline(data[bestKey], nextLen)
        : truncateCodepoints(data[bestKey], nextLen)
      if (Array.from(data[bestKey]).length >= chars.length) {
        data[bestKey] = chars.slice(0, nextLen).join('')
      }
    }
  }

  while (sizeOf(data) > budget) {
    let bestObjKey = null
    let bestObjBytes = 0
    for (const [key, val] of Object.entries(data)) {
      if (!val || typeof val !== 'object' || Array.isArray(val) || Object.keys(val).length === 0) continue
      const b = sizeOf(val)
      if (b > bestObjBytes) {
        bestObjBytes = b
        bestObjKey = key
      }
    }
    if (bestObjKey === null) break
    data[bestObjKey] = {}
  }

  while (sizeOf(data) > budget) {
    const keys = Object.keys(data)
    if (keys.length === 0) break
    let dropKey = keys[keys.length - 1]
    let dropBytes = -1
    for (const key of keys) {
      const b = Buffer.byteLength(key, 'utf8') + sizeOf(data[key])
      if (b > dropBytes) {
        dropBytes = b
        dropKey = key
      }
    }
    delete data[dropKey]
  }

  return data
}

/* ---------------------------------------------------------- strip status */

function findPrimaryProgress(assets) {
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

function countVisibleAssets(assets) {
  if (!assets || typeof assets !== 'object') return 0
  let count = 0
  for (const key of Object.keys(assets)) {
    if (!key.startsWith('_')) count += 1
  }
  return count
}

export function buildStripStatusData(companionData, locale) {
  const isEn = isEnglishLocale(locale)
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
      }
    }
  }

  const pending = Number(companionData?.pendingIntents) || 0
  if (pending > 0) {
    return {
      text: truncateStripText(isEn ? `${pending} action waiting` : `${pending} 项操作待处理`),
      icon: 'bell',
      tone: 'warn',
    }
  }

  const itemCount = countVisibleAssets(sessionAssets) + countVisibleAssets(projectAssets)
  if (itemCount > 0) {
    return {
      text: truncateStripText(isEn ? `Companion · ${itemCount} items` : `伴生板 · ${itemCount} 项记录`),
      icon: 'panel',
      tone: 'info',
    }
  }

  const memStats = companionData?.memoryStats
  const memCount = (memStats && (Number(memStats.itemCount) || Number(memStats.rolloutCount))) || 0
  if (companionData?.memoryEnabled && companionData?.memoryAvailable && memCount > 0) {
    return {
      text: truncateStripText(isEn ? `REVERIE · ${memCount} notes` : `REVERIE · ${memCount} 条记忆`),
      icon: 'sparkle',
      tone: 'muted',
    }
  }

  return {
    text: truncateStripText(isEn ? 'Companion ready' : '伴生已就绪'),
    icon: 'sparkle',
    tone: 'muted',
  }
}

/* -------------------------------------------------------- companion panel */

function parseTimestampMs(raw) {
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

function formatShortTimestamp(raw, maxFallbackChars = 40) {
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

function parseChecklistItem(raw) {
  const s = String(raw || '').trim()
  if (/^\[x\]\s+/i.test(s)) return { status: 'done', label: s.replace(/^\[x\]\s+/i, '').trim() }
  if (/^\[~\]\s+/.test(s)) return { status: 'current', label: s.replace(/^\[~\]\s+/, '').trim() }
  if (/^\[\s?\]\s+/.test(s)) return { status: 'todo', label: s.replace(/^\[\s?\]\s+/, '').trim() }
  return null
}

function projectLedgerBoard(board, isEn) {
  const assets = board && board.assets && typeof board.assets === 'object' ? board.assets : {}
  let progressValue = 0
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
      progressValue = Math.max(0, Math.min(100, Math.round((cur / tot) * 100)))
      progressLabel = isEn ? `${cur} of ${tot} done` : `已完成 ${cur}/${tot}`
      const ratioStr = `${cur}/${tot}`
      progressRingCaption = ratioStr.length <= 6 ? ratioStr : `${progressValue}%`
    }
  }

  const nowMs = Date.now()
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
    progressLabel,
    progressRingCaption,
    focusCaption,
    steps,
    keyValues,
    notes,
  }
}

function hostOfHttpsUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''))
    if (parsed.protocol === 'https:') return parsed.hostname
  } catch {
    /* ignore */
  }
  return ''
}

export function getCompanionViewState(companionData, cardActions, locale) {
  const isEn = isEnglishLocale(locale)
  const sessionProj = projectLedgerBoard(companionData?.sessionBoard, isEn)
  const projectProj = projectLedgerBoard(companionData?.projectBoard, isEn)
  const hasSessionSteps = sessionProj.steps.length > 0
  const hasSessionKv = sessionProj.keyValues.length > 0
  const hasSessionNotes = sessionProj.notes.length > 0
  const hasProjectSteps = projectProj.steps.length > 0
  const hasProjectKv = projectProj.keyValues.length > 0
  const hasProjectNotes = projectProj.notes.length > 0
  const hasCardActions = Array.isArray(cardActions) && cardActions.length > 0
  return {
    hasSessionSteps,
    hasSessionKv,
    hasSessionNotes,
    sessionEmpty: sessionProj.visibleCount === 0,
    hasProjectSteps,
    hasProjectKv,
    hasProjectNotes,
    projectEmpty: projectProj.visibleCount === 0,
    hasCardActions,
    actionsEmpty: !hasCardActions,
  }
}

export function buildCompanionPanelData(companionData, cardActions, locale, { maxBytes = MAX_DATA_BYTES } = {}) {
  const isEn = isEnglishLocale(locale)
  const sessionProj = projectLedgerBoard(companionData?.sessionBoard, isEn)
  const projectProj = projectLedgerBoard(companionData?.projectBoard, isEn)
  const actions = Array.isArray(cardActions) ? cardActions : []

  const cardActionList = actions.slice(0, 8).map((act) => {
    const kind = act.kind
    const icon = kind === 'link' ? 'external' : kind === 'copy' ? 'copy' : 'send'
    const subtitle = kind === 'link'
      ? (hostOfHttpsUrl(act.url) || (isEn ? 'Open link' : '打开链接'))
      : kind === 'copy'
        ? (isEn ? 'Copy to clipboard' : '复制到剪贴板')
        : (isEn ? 'Fill into message box' : '填入消息输入框')
    return {
      title: truncateCodepoints(act.label, 60) || (isEn ? 'Card action' : '卡片操作'),
      subtitle,
      icon,
      action: { id: 'run_card_action', args: { actionId: String(act.id || '') } },
    }
  })

  const workspaceTitle = truncateCodepoints(companionData?.workspaceTitle, 48)

  const v1SummaryItems = [
    {
      label: isEn ? 'This chat items' : '本对话记录',
      value: String(sessionProj.visibleCount),
    },
    {
      label: isEn ? 'Progress' : '当前进度',
      value: sessionProj.progressLabel,
    },
    {
      label: isEn ? 'Project board' : '项目共用板',
      value: companionData?.hasWorkspace
        ? (workspaceTitle ? `${workspaceTitle} (${projectProj.visibleCount})` : String(projectProj.visibleCount))
        : (isEn ? 'Not in a project' : '当前不在项目目录'),
    },
  ]

  return fitDataBudget({
    sessionProgressValue: sessionProj.progressValue,
    sessionProgressLabel: sessionProj.progressLabel,
    sessionProgressRingCaption: sessionProj.progressRingCaption,
    sessionItemCount: String(sessionProj.visibleCount),
    sessionFocus: sessionProj.focusCaption,
    sessionSteps: sessionProj.steps,
    sessionKeyValues: sessionProj.keyValues,
    sessionNotes: sessionProj.notes,
    projectProgressValue: projectProj.progressValue,
    projectProgressLabel: projectProj.progressLabel,
    projectProgressRingCaption: projectProj.progressRingCaption,
    projectItemCount: String(projectProj.visibleCount),
    projectFocus: companionData?.hasWorkspace
      ? (workspaceTitle || projectProj.focusCaption)
      : (isEn ? 'Open a project folder to share' : '进入项目目录后自动同步'),
    projectSteps: projectProj.steps,
    projectKeyValues: projectProj.keyValues,
    projectNotes: projectProj.notes,
    cardActionList,
    v1SummaryItems,
  }, maxBytes)
}

export function buildCompanionView(caps, state = {}) {
  const isEn = isEnglishLocale(caps?.locale)
  const title = isEn ? 'Companion' : '伴生板'

  const hasSessionSteps = Boolean(state.hasSessionSteps)
  const hasSessionKv = Boolean(state.hasSessionKv)
  const hasSessionNotes = Boolean(state.hasSessionNotes)
  const hasProjectSteps = Boolean(state.hasProjectSteps)
  const hasProjectKv = Boolean(state.hasProjectKv)
  const hasProjectNotes = Boolean(state.hasProjectNotes)
  const hasCardActions = state.hasCardActions !== undefined ? Boolean(state.hasCardActions) : state.actionsEmpty === false
  const sessionEmpty = state.sessionEmpty !== undefined
    ? Boolean(state.sessionEmpty)
    : (!hasSessionSteps && !hasSessionKv && !hasSessionNotes)
  const projectEmpty = state.projectEmpty !== undefined
    ? Boolean(state.projectEmpty)
    : (!hasProjectSteps && !hasProjectKv && !hasProjectNotes)

  if (!hasComponents(caps, COMPANION_V2_COMPONENTS)) {
    const v1Children = [
      { type: 'keyValue', items: { $: 'data.v1SummaryItems' } },
      { type: 'progress', value: { $: 'data.sessionProgressValue' }, max: 100, label: { $: 'data.sessionProgressLabel' } },
    ]
    if (hasSessionSteps) v1Children.push({ type: 'steps', items: { $: 'data.sessionSteps' } })
    if (hasSessionKv) v1Children.push({ type: 'keyValue', items: { $: 'data.sessionKeyValues' } })
    if (hasSessionNotes) v1Children.push({ type: 'list', items: { $: 'data.sessionNotes' } })
    if (hasCardActions) v1Children.push({ type: 'list', items: { $: 'data.cardActionList' } })
    v1Children.push({
      type: 'actions',
      items: [
        { label: isEn ? 'Open REVERIE Memory' : '打开 REVERIE 记忆', icon: 'book', action: 'open_reverie' },
      ],
    })
    return {
      v: 1,
      type: 'stack',
      title,
      children: v1Children,
    }
  }

  const sessionChildren = [
    {
      type: 'grid',
      columns: 2,
      children: [
        {
          type: 'progress',
          shape: 'ring',
          value: { $: 'data.sessionProgressValue' },
          max: 100,
          label: isEn ? 'Progress' : '任务进度',
          caption: { $: 'data.sessionProgressRingCaption' },
          tone: 'info',
        },
        {
          type: 'metric',
          label: isEn ? 'Tracked items' : '本对话记录',
          value: { $: 'data.sessionItemCount' },
          caption: { $: 'data.sessionFocus' },
        },
      ],
    },
  ]
  if (hasSessionSteps) sessionChildren.push({ type: 'steps', items: { $: 'data.sessionSteps' } })
  if (hasSessionKv) sessionChildren.push({ type: 'keyValue', items: { $: 'data.sessionKeyValues' } })
  if (hasSessionNotes) sessionChildren.push({ type: 'list', items: { $: 'data.sessionNotes' } })
  if (sessionEmpty) {
    sessionChildren.push({
      type: 'emptyState',
      icon: 'sparkle',
      title: isEn ? 'Board is ready' : '伴生板已就绪',
      message: isEn
        ? 'Tasks, milestones, and saved notes from this chat appear here automatically'
        : '对话中的进度、待办与你记下的笔记会自动整理到这里',
    })
  }

  const projectChildren = [
    {
      type: 'grid',
      columns: 2,
      children: [
        {
          type: 'progress',
          shape: 'ring',
          value: { $: 'data.projectProgressValue' },
          max: 100,
          label: isEn ? 'Project progress' : '项目进度',
          caption: { $: 'data.projectProgressRingCaption' },
          tone: 'good',
        },
        {
          type: 'metric',
          label: isEn ? 'Shared items' : '项目记录',
          value: { $: 'data.projectItemCount' },
          caption: { $: 'data.projectFocus' },
        },
      ],
    },
  ]
  if (hasProjectSteps) projectChildren.push({ type: 'steps', items: { $: 'data.projectSteps' } })
  if (hasProjectKv) projectChildren.push({ type: 'keyValue', items: { $: 'data.projectKeyValues' } })
  if (hasProjectNotes) projectChildren.push({ type: 'list', items: { $: 'data.projectNotes' } })
  if (projectEmpty) {
    projectChildren.push({
      type: 'emptyState',
      icon: 'workspace',
      title: isEn ? 'No project items yet' : '暂无项目级记录',
      message: isEn
        ? 'Shared progress and notes across chats in this workspace appear here'
        : '同一工作区下各段对话的共同进度与笔记会同步到这里',
    })
  }

  const actionChildren = hasCardActions
    ? [{ type: 'list', items: { $: 'data.cardActionList' } }]
    : [
        {
          type: 'emptyState',
          icon: 'bolt',
          title: isEn ? 'No card actions yet' : '暂无卡片快捷操作',
          message: isEn
            ? 'Interactive buttons from recent reply cards will appear here for one-tap use'
            : '当回复卡片包含快捷操作时，可以在这里一键点选使用',
        },
      ]

  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    title,
    style: { gap: 'M' },
    children: [
      {
        type: 'tabs',
        items: [
          {
            label: isEn ? 'This Chat' : '本对话',
            children: [{ type: 'stack', style: { gap: 'M' }, children: sessionChildren }],
          },
          {
            label: isEn ? 'Project' : '项目',
            children: [{ type: 'stack', style: { gap: 'M' }, children: projectChildren }],
          },
          {
            label: isEn ? 'Card Actions' : '卡片操作',
            children: [{ type: 'stack', style: { gap: 'M' }, children: actionChildren }],
          },
        ],
      },
      {
        type: 'actions',
        items: [
          {
            label: isEn ? 'Open REVERIE Memory' : '打开 REVERIE 记忆',
            icon: 'book',
            action: 'open_reverie',
          },
        ],
      },
    ],
  }
}

/* ---------------------------------------------------------- reverie panel */

function projectReverieSelected(reverieData, isEn) {
  const sel = reverieData?.selectedSession || null
  const hasQuery = typeof reverieData?.query === 'string' && reverieData.query.trim().length > 0
  const sessions = Array.isArray(reverieData?.sessions) ? reverieData.sessions : []
  const noFilterMatches = !sel && hasQuery && sessions.length === 0
  const selectedTitle = sel
    ? (truncateCodepoints(sel.title, 72) || (isEn ? 'Selected chat' : '已选记忆条目'))
    : noFilterMatches
      ? (isEn ? 'No matching memories' : '没有找到匹配的记忆')
      : (isEn ? 'Tap a chat above to inspect or remove it' : '点选上方一条对话记忆查看详情或删除')
  const rawSelDetail = sel
    ? (truncateMultiline(sel.detail, 600) || truncateMultiline(sel.subtitle, 600))
    : ''
  const selectedDetail = sel
    ? (rawSelDetail || (isEn ? 'No extra details for this chat' : '这段对话暂无更多详细摘录'))
    : noFilterMatches
      ? (isEn
          ? 'Try another keyword or clear the filter to view all chats'
          : '换个关键词试试，或清空筛选查看全部对话记忆')
      : (isEn
          ? 'Removing a chat cleans its recalled notes across linked summaries'
          : '删除某条对话记忆时，会同步清理关联摘要中的对应内容')
  return { selectedTitle, selectedDetail }
}

function projectReverieSessions(reverieData, isEn) {
  const sessions = Array.isArray(reverieData?.sessions) ? reverieData.sessions : []
  return sessions.slice(0, 30).map((s) => ({
    title: truncateCodepoints(s.title, 72) || (isEn ? 'Past chat' : '历史对话'),
    subtitle: truncateCodepoints(s.subtitle || '', 96),
    trailing: s.updatedAt ? formatShortTimestamp(s.updatedAt, 16) : '',
    icon: 'note',
    action: {
      id: 'select_session',
      args: {
        threadId: String(s.threadId || ''),
        scopeKey: String(s.scopeKey || reverieData?.scopeKey || ''),
      },
    },
  }))
}

function projectReverieOverview(reverieData, isEn) {
  const overview = reverieData?.overview || {}
  const cleanSummary = overview.summaryText ? truncateMultiline(overview.summaryText, 600) : ''
  const summaryText = cleanSummary || (isEn
    ? 'Long-term memories are distilled automatically after a few conversations'
    : '正常聊几轮后，重要约定与偏好会自动整理到这里')

  const overviewHighlights = []
  const sections = Array.isArray(overview.sections) ? overview.sections : []
  for (const sec of sections) {
    if (!sec || !Array.isArray(sec.items)) continue
    const secTitle = truncateCodepoints(sec.title, 40) || (isEn ? 'Highlight' : '记忆要点')
    for (const raw of sec.items) {
      if (overviewHighlights.length >= 16) break
      const txt = typeof raw === 'string' ? raw : raw && typeof raw.text === 'string' ? raw.text : ''
      const clean = truncateCodepoints(txt, 140)
      if (!clean) continue
      overviewHighlights.push({ label: secTitle, value: clean })
    }
  }

  const crossProjectList = (Array.isArray(reverieData?.crossProjectItems) ? reverieData.crossProjectItems : [])
    .slice(0, 12)
    .map((item) => ({
      title: truncateCodepoints(String(item || ''), 120),
      icon: 'user',
    }))
    .filter((item) => item.title.length > 0)

  const recentItems = Array.isArray(reverieData?.recentItems) ? reverieData.recentItems : []
  const recentList = recentItems
    .slice(0, 12)
    .map((text) => ({
      title: truncateCodepoints(text, 120),
      icon: 'history',
    }))
    .filter((item) => item.title.length > 0)

  return {
    overview,
    hasOverviewText: cleanSummary.length > 0,
    summaryText,
    overviewHighlights,
    crossProjectList,
    recentList,
  }
}

export function getReverieViewState(reverieData, locale) {
  const isEn = isEnglishLocale(locale)
  const proj = projectReverieOverview(reverieData, isEn)
  const sessions = projectReverieSessions(reverieData, isEn)
  const rawTotal = typeof reverieData?.totalSessions === 'number' ? reverieData.totalSessions : Number.NaN
  const totalSessions = Number.isFinite(rawTotal) && rawTotal >= 0
    ? Math.max(Math.trunc(rawTotal), sessions.length)
    : sessions.length
  const hasAnySessions = totalSessions > 0
  const hasRecent = proj.recentList.length > 0
  return {
    available: reverieData?.available !== false,
    unavailableReason: reverieData?.unavailableReason || null,
    pendingUpgradeConfirm: Boolean(reverieData?.pendingUpgradeConfirm),
    hasOverviewText: proj.hasOverviewText,
    hasHighlights: proj.overviewHighlights.length > 0,
    hasCrossProject: proj.crossProjectList.length > 0,
    hasAnySessions,
    hasRecent,
    recentEmpty: !hasRecent,
  }
}

export function buildReverieSelectionPatch(reverieData, locale, { maxBytes = MAX_PATCH_BYTES } = {}) {
  const isEn = isEnglishLocale(locale)
  const { selectedTitle, selectedDetail } = projectReverieSelected(reverieData, isEn)
  return fitDataBudget({ selectedTitle, selectedDetail }, maxBytes)
}

export function buildReverieFilterPatch(reverieData, locale, { maxBytes = MAX_PATCH_BYTES } = {}) {
  const isEn = isEnglishLocale(locale)
  const sessionList = projectReverieSessions(reverieData, isEn)
  const { selectedTitle, selectedDetail } = projectReverieSelected(reverieData, isEn)
  return fitDataBudget({ sessionList, selectedTitle, selectedDetail }, maxBytes)
}

export function buildReveriePanelData(reverieData, locale, { maxBytes = MAX_DATA_BYTES } = {}) {
  const isEn = isEnglishLocale(locale)
  const { overview, summaryText, overviewHighlights, crossProjectList, recentList } =
    projectReverieOverview(reverieData, isEn)
  const sessionList = projectReverieSessions(reverieData, isEn)
  const { selectedTitle, selectedDetail } = projectReverieSelected(reverieData, isEn)

  const recentSummary = [
    {
      label: isEn ? 'Recent recall' : '近期回忆',
      value: reverieData?.memoryRecentEnabled
        ? (isEn ? 'On' : '已开启')
        : (isEn ? 'Off' : '已关闭'),
      tone: reverieData?.memoryRecentEnabled ? 'good' : 'muted',
    },
    {
      label: isEn ? 'Saved recent notes' : '已记录近况',
      value: String(Number(reverieData?.recentCount) || 0),
    },
  ]

  const formattedUpdatedAt = overview.lastUpdatedAt ? formatShortTimestamp(overview.lastUpdatedAt) : ''
  const scopeName = truncateCodepoints(reverieData?.scopeName, 40)

  return fitDataBudget({
    itemCount: String(Number(overview.itemCount) || 0),
    rolloutCount: String(Number(overview.rolloutCount) || 0),
    scopeCaption: scopeName
      ? (isEn ? `Project · ${scopeName}` : `项目 · ${scopeName}`)
      : (isEn ? 'Current scope' : '当前范围'),
    updatedCaption: formattedUpdatedAt
      ? (isEn ? `Updated ${formattedUpdatedAt}` : `更新于 ${formattedUpdatedAt}`)
      : (isEn ? 'Waiting for first sync' : '等待首次整理'),
    summaryText,
    overviewHighlights,
    crossProjectList,
    query: String(reverieData?.query || ''),
    sessionList,
    selectedTitle,
    selectedDetail,
    recentSummary,
    recentList,
  }, maxBytes)
}

export function buildReverieView(caps, state = {}) {
  const isEn = isEnglishLocale(caps?.locale)
  const title = isEn ? 'REVERIE Memory' : 'REVERIE 记忆'
  const v2 = hasComponents(caps, REVERIE_V2_COMPONENTS)

  const hasOverviewText = Boolean(state.hasOverviewText)
  const hasHighlights = Boolean(state.hasHighlights)
  const hasCrossProject = Boolean(state.hasCrossProject)
  const hasAnySessions = state.hasAnySessions !== undefined
    ? Boolean(state.hasAnySessions)
    : Boolean(state.hasSessions)
  const hasRecent = state.hasRecent !== undefined ? Boolean(state.hasRecent) : state.recentEmpty === false

  if (state.unavailableReason === 'python-missing' || state.available === false) {
    if (!v2) {
      return {
        v: 1,
        type: 'stack',
        title,
        children: [
          {
            type: 'callout',
            tone: 'info',
            text: isEn
              ? 'Long-term memory is unavailable on this device right now while chat and Companion still work normally'
              : '当前设备暂未开启长期记忆，基础对话与伴生板仍可正常使用',
          },
        ],
      }
    }
    return {
      v: 2,
      accent: 'app',
      type: 'stack',
      title,
      style: { gap: 'M' },
      children: [
        {
          type: 'emptyState',
          icon: 'book',
          title: isEn ? 'Long-term memory unavailable' : '当前设备暂未开启长期记忆',
          message: isEn
            ? 'Chat and Companion board still work normally on this device'
            : '基础对话与伴生板仍可正常使用，安装运行环境后即可启用记忆整理',
        },
      ],
    }
  }

  if (!v2) {
    const v1Children = [
      {
        type: 'row',
        children: [
          { type: 'metric', label: isEn ? 'Memories' : '记忆条数', value: { $: 'data.itemCount' } },
          { type: 'metric', label: isEn ? 'Curated chats' : '已归纳对话', value: { $: 'data.rolloutCount' } },
        ],
      },
      { type: 'text', text: { $: 'data.summaryText' } },
    ]
    if (hasHighlights) v1Children.push({ type: 'keyValue', items: { $: 'data.overviewHighlights' } })
    if (hasAnySessions) {
      v1Children.push({ type: 'list', items: { $: 'data.sessionList' } })
      v1Children.push({ type: 'text', text: { $: 'data.selectedDetail' } })
      v1Children.push({
        type: 'confirm',
        id: 'confirm_delete',
        confirmLabel: isEn ? 'Delete chat' : '删除此条',
        cancelLabel: isEn ? 'Keep' : '保留',
      })
    }
    v1Children.push({
      type: 'actions',
      items: [
        { label: isEn ? 'Sync memories now' : '立即整理记忆', icon: 'refresh', action: 'consolidate' },
      ],
    })
    return { v: 1, type: 'stack', title, children: v1Children }
  }

  const overviewChildren = [
    {
      type: 'grid',
      columns: 2,
      children: [
        {
          type: 'metric',
          label: isEn ? 'Memories' : '记忆条数',
          value: { $: 'data.itemCount' },
          caption: { $: 'data.scopeCaption' },
        },
        {
          type: 'metric',
          label: isEn ? 'Curated chats' : '已归纳对话',
          value: { $: 'data.rolloutCount' },
          caption: { $: 'data.updatedCaption' },
        },
      ],
    },
  ]
  if (hasOverviewText) {
    overviewChildren.push({
      type: 'stack',
      style: { card: 'surface', padding: 'M', gap: 'S' },
      children: [
        {
          type: 'text',
          text: isEn ? 'Project summary' : '当前项目摘要',
          style: { size: 'subtitle', weight: 'semibold' },
        },
        { type: 'text', text: { $: 'data.summaryText' } },
      ],
    })
  }
  if (hasHighlights) overviewChildren.push({ type: 'keyValue', items: { $: 'data.overviewHighlights' } })
  if (hasCrossProject) overviewChildren.push({ type: 'list', items: { $: 'data.crossProjectList' } })
  if (!hasOverviewText && !hasHighlights && !hasCrossProject) {
    overviewChildren.push({
      type: 'emptyState',
      icon: 'book',
      title: isEn ? 'No summary yet' : '暂无项目摘要',
      message: isEn
        ? 'Key context and preferences will gather here after a few chats'
        : '正常聊几轮后，重要约定与偏好会自动整理到这里',
    })
  }
  overviewChildren.push({
    type: 'actions',
    items: [
      { label: isEn ? 'Sync memories now' : '立即整理记忆', icon: 'refresh', action: 'consolidate' },
    ],
  })

  const memoriesChildren = []
  if (hasAnySessions) {
    memoriesChildren.push({
      type: 'textField',
      label: isEn ? 'Filter memories' : '筛选记忆',
      bind: 'data.query',
      placeholder: isEn ? 'Type a keyword' : '输入关键词筛选',
      maxLength: 80,
      onChange: 'filter',
    })
    memoriesChildren.push({ type: 'list', items: { $: 'data.sessionList' } })
    memoriesChildren.push({
      type: 'stack',
      style: { card: 'outlined', padding: 'M', gap: 'S' },
      children: [
        { type: 'text', text: { $: 'data.selectedTitle' }, style: { weight: 'semibold' } },
        { type: 'text', text: { $: 'data.selectedDetail' }, tone: 'muted' },
        {
          type: 'confirm',
          id: 'confirm_delete',
          confirmLabel: isEn ? 'Delete chat' : '删除此条',
          cancelLabel: isEn ? 'Keep' : '保留',
        },
      ],
    })
  } else {
    memoriesChildren.push({
      type: 'emptyState',
      icon: 'book',
      title: isEn ? 'No saved chat memories yet' : '暂无对话记忆条目',
      message: isEn
        ? 'Curated summaries from past chats in this project will appear here'
        : '当前项目里已整理的过往对话摘要会显示在这里',
    })
  }
  memoriesChildren.push({
    type: 'actions',
    items: [
      { label: isEn ? 'Sync memories now' : '立即整理记忆', icon: 'refresh', action: 'consolidate' },
    ],
  })

  const recentChildren = []
  if (state.pendingUpgradeConfirm) {
    recentChildren.push({
      type: 'callout',
      tone: 'info',
      text: isEn
        ? 'Recent chat recall is enabled after upgrade so new chats remember recent project context'
        : '升级后已为你开启近期对话回忆，新对话可以自然衔接最近的项目上下文',
    })
    recentChildren.push({
      type: 'actions',
      items: [
        {
          label: isEn ? 'Keep on' : '保持开启',
          icon: 'check',
          action: { id: 'upgrade_consent', args: { enabled: true } },
        },
        {
          label: isEn ? 'Turn off' : '暂不开启',
          icon: 'remove',
          action: { id: 'upgrade_consent', args: { enabled: false } },
        },
      ],
    })
  }
  recentChildren.push({ type: 'keyValue', items: { $: 'data.recentSummary' } })
  if (hasRecent) {
    recentChildren.push({ type: 'list', items: { $: 'data.recentList' } })
  } else {
    recentChildren.push({
      type: 'emptyState',
      icon: 'history',
      title: isEn ? 'No recent notes yet' : '暂无近期对话要点',
      message: isEn
        ? 'Key points from recent messages in this project will appear here'
        : '最近在该项目中提到的要点会自动沉淀到这里',
    })
  }

  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    title,
    style: { gap: 'M' },
    children: [
      {
        type: 'tabs',
        items: [
          {
            label: isEn ? 'Overview' : '概览',
            children: [{ type: 'stack', style: { gap: 'M' }, children: overviewChildren }],
          },
          {
            label: isEn ? 'Memories' : '记忆条目',
            children: [{ type: 'stack', style: { gap: 'M' }, children: memoriesChildren }],
          },
          {
            label: isEn ? 'Recent' : '近期对话',
            children: [{ type: 'stack', style: { gap: 'M' }, children: recentChildren }],
          },
        ],
      },
    ],
  }
}

/* --------------------------------------------------------- settings panel */

export function buildSettingsPanelData(formInfo, locale, { maxBytes = MAX_DATA_BYTES } = {}) {
  const isEn = isEnglishLocale(locale)
  const form = formInfo?.form || {}
  const densityLabel = form.uiDensity === 'rich'
    ? (isEn ? 'Rich' : '丰富')
    : form.uiDensity === 'minimal'
      ? (isEn ? 'Minimal' : '精简')
      : (isEn ? 'Balanced' : '均衡')
  const scopeLabel = form.defaultScope === 'project'
    ? (isEn ? 'Project' : '项目共用')
    : form.defaultScope === 'global'
      ? (isEn ? 'Memory' : 'REVERIE 记忆')
      : (isEn ? 'This chat' : '仅本对话')
  const memScopeLabel = form.memoryScopeMode === 'session'
    ? (isEn ? 'Per chat' : '仅当前对话')
    : (isEn ? 'Per project' : '按项目共享')
  const boolText = (val) => (val ? (isEn ? 'On' : '已开启') : (isEn ? 'Off' : '已关闭'))

  const summaryItems = [
    { label: isEn ? 'Card display' : '卡片呈现密度', value: densityLabel },
    { label: isEn ? 'Proactive cards' : '主动整理卡片', value: boolText(form.proactiveAssist) },
    { label: isEn ? 'Live task sync' : '同步任务进度', value: boolText(form.autoSyncNativeTasks) },
    { label: isEn ? 'Default board' : '默认伴生范围', value: scopeLabel },
    { label: isEn ? 'REVERIE memory' : 'REVERIE 记忆', value: boolText(form.memoryBoardEnabled) },
    { label: isEn ? 'Recent recall' : '近期对话回忆', value: boolText(form.memoryRecentEnabled) },
    { label: isEn ? 'Cross-project profile' : '跨项目档案', value: boolText(form.memoryGlobalProfileEnabled) },
    { label: isEn ? 'Memory scope' : '记忆隔离范围', value: memScopeLabel },
    { label: isEn ? 'Retention days' : '记忆保留天数', value: String(form.memoryRetentionDays ?? 30) },
  ]

  return fitDataBudget({
    ...form,
    summaryItems,
  }, maxBytes)
}

export function buildSettingsView(caps, formInfo) {
  const isEn = isEnglishLocale(caps?.locale)
  const title = isEn ? 'Preferences' : '偏好设置'

  if (!hasComponents(caps, SETTINGS_V2_COMPONENTS)) {
    return {
      v: 1,
      type: 'stack',
      title,
      children: [
        {
          type: 'callout',
          tone: 'info',
          text: isEn
            ? 'Showing current preferences in read-only mode on this app version'
            : '当前版本以只读方式展示偏好设置，更新应用或在桌面端可修改全部选项',
        },
        { type: 'keyValue', items: { $: 'data.summaryItems' } },
      ],
    }
  }

  const extractOptions = Array.isArray(formInfo?.extractModelOptions) && formInfo.extractModelOptions.length > 0
    ? formInfo.extractModelOptions.slice(0, 24)
    : [{ value: '__follow__', label: isEn ? 'Follow active chat model' : '跟随当前对话模型' }]
  const consolidateOptions = Array.isArray(formInfo?.consolidateModelOptions) && formInfo.consolidateModelOptions.length > 0
    ? formInfo.consolidateModelOptions.slice(0, 24)
    : [{ value: '__follow__', label: isEn ? 'Follow active chat model' : '跟随当前对话模型' }]

  const children = []
  if (formInfo?.customModelActive) {
    children.push({
      type: 'callout',
      tone: 'info',
      text: isEn
        ? 'Your custom model setup from desktop is kept safe when you save here'
        : '已保留你在桌面端设置的自定义模型配置，在此保存不会覆盖它',
    })
  }

  children.push({
    type: 'form',
    submit: 'save_settings',
    submitLabel: isEn ? 'Save preferences' : '保存设置',
    children: [
      {
        type: 'segmented',
        label: isEn ? 'Card display density' : '卡片呈现密度',
        bind: 'data.uiDensity',
        options: [
          { value: 'minimal', label: isEn ? 'Minimal' : '精简' },
          { value: 'balanced', label: isEn ? 'Balanced' : '均衡' },
          { value: 'rich', label: isEn ? 'Rich' : '丰富' },
        ],
      },
      {
        type: 'toggle',
        label: isEn ? 'Proactive cards and board updates' : '主动呈现卡片与伴生进度',
        bind: 'data.proactiveAssist',
      },
      {
        type: 'toggle',
        label: isEn ? 'Sync live task progress' : '自动同步实时任务进度',
        bind: 'data.autoSyncNativeTasks',
      },
      {
        type: 'segmented',
        label: isEn ? 'Default companion board' : '默认伴生范围',
        bind: 'data.defaultScope',
        options: [
          { value: 'session', label: isEn ? 'This chat' : '仅本对话' },
          { value: 'project', label: isEn ? 'Project' : '项目共用' },
          { value: 'global', label: isEn ? 'Memory' : '记忆板' },
        ],
      },
      { type: 'divider', size: 'S' },
      {
        type: 'toggle',
        label: isEn ? 'Enable REVERIE memory' : '开启 REVERIE 长期记忆',
        bind: 'data.memoryBoardEnabled',
      },
      {
        type: 'toggle',
        label: isEn ? 'Recall recent chat notes' : '记住近期对话要点',
        bind: 'data.memoryRecentEnabled',
      },
      {
        type: 'toggle',
        label: isEn ? 'Cross-project personal profile' : '启用跨项目个人档案',
        bind: 'data.memoryGlobalProfileEnabled',
      },
      {
        type: 'toggle',
        label: isEn ? 'Allow memory lookup during chat' : '允许对话中主动查阅记忆',
        bind: 'data.memoryToolsEnabled',
      },
      {
        type: 'segmented',
        label: isEn ? 'Memory sharing scope' : '记忆隔离范围',
        bind: 'data.memoryScopeMode',
        options: [
          { value: 'project', label: isEn ? 'Per project' : '按项目共享' },
          { value: 'session', label: isEn ? 'Per chat' : '仅当前对话' },
        ],
      },
      {
        type: 'stepper',
        label: isEn ? 'Long-term memory capacity' : '长期记忆容量',
        bind: 'data.memoryBudgetTokens',
        min: 500,
        max: 8000,
        step: 250,
      },
      {
        type: 'stepper',
        label: isEn ? 'Recent notes capacity' : '近期回忆容量',
        bind: 'data.memoryRecentBudgetTokens',
        min: 256,
        max: 1536,
        step: 128,
      },
      {
        type: 'stepper',
        label: isEn ? 'Memory retention days' : '记忆保留天数',
        bind: 'data.memoryRetentionDays',
        min: 7,
        max: 365,
        step: 7,
      },
      {
        type: 'select',
        label: isEn ? 'Summary model' : '摘录模型',
        bind: 'data.memoryExtractChoice',
        options: extractOptions,
        ...(formInfo?.customModelActive ? { readOnly: true } : {}),
      },
      {
        type: 'select',
        label: isEn ? 'Consolidation model' : '汇总模型',
        bind: 'data.memoryConsolidateChoice',
        options: consolidateOptions,
        ...(formInfo?.customModelActive ? { readOnly: true } : {}),
      },
    ],
  })

  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    title,
    style: { gap: 'M' },
    children,
  }
}
