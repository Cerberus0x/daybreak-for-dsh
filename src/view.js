/**
 * Ledger -> openui-lang. Pure function, runs in the browser.
 *
 * It lives on the client on purpose: the layout is what changes when the panel
 * is being tuned, and a client module can be picked up with a page refresh
 * instead of restarting the host. The service keeps only the data.
 */
/**
 * Universal data-shape companion renderer (openui-lang only, zero fallback):
 *   - `_tone`: controlled accent palette (default neutral/info `#7C9DFF`)
 *   - `_cover`: optional L1 built-in SVG preset (`preset:night`, `preset:grid`, `preset:dusk`, `preset:aurora`)
 *               (L2 http/local image covers are handled silently by panel shell with zero-dependency fallback)
 *   - `_badge` / `_title` / `_subtitle` / `_setStyle` / `_action`: optional metadata slots
 *   - `set`: defaults to universal checklist Badges; switches to tile gallery only for explicit gallery / collectible sets
 *   - `detail`: auto-enables `SegmentedControl` tabs only when dense (`> 5` visible assets across `>= 2` sections)
 */

import { formatShortTime, getLocale, localizeMemoryLabel, normalizeLocale, t } from './i18n.ts'

/** Escape a value as an openui-lang string literal. */
function q(value) {
  const text = String(value === null || value === undefined ? '' : value)
  return '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '') + '"'
}

const ACCENT_TONES = {
  neutral: { hex: '#7C9DFF', token: 'info' },
  info: { hex: '#7C9DFF', token: 'info' },
  emerald: { hex: '#5BCF9C', token: 'success' },
  success: { hex: '#5BCF9C', token: 'success' },
  amber: { hex: '#F0B84F', token: 'warning' },
  warning: { hex: '#F0B84F', token: 'warning' },
  pink: { hex: '#F28CC0', token: 'pink' },
  purple: { hex: '#B49CFF', token: 'purple' },
  danger: { hex: '#FF7D74', token: 'danger' },
}

const ACCENT_TONES_LIGHT = {
  neutral: { hex: '#3E63DD', token: 'info' },
  info: { hex: '#3E63DD', token: 'info' },
  emerald: { hex: '#12805C', token: 'success' },
  success: { hex: '#12805C', token: 'success' },
  amber: { hex: '#AD6800', token: 'warning' },
  warning: { hex: '#AD6800', token: 'warning' },
  pink: { hex: '#C23B7D', token: 'pink' },
  purple: { hex: '#6E56CF', token: 'purple' },
  danger: { hex: '#CD2B31', token: 'danger' },
}

function resolveTone(name, fallback = 'info', isLight = false) {
  const palette = isLight ? ACCENT_TONES_LIGHT : ACCENT_TONES
  if (typeof name === 'string' && palette[name]) return palette[name]
  return palette[fallback] || palette.info
}

function recordColor(fieldName, index, isLight = false) {
  if (/通过|胜|完成|已|win|pass|done/i.test(fieldName)) return isLight ? '#12805C' : '#5BCF9C'
  if (/失败|负|阻塞|错|loss|fail|error|block/i.test(fieldName)) return isLight ? '#CD2B31' : '#FF7D74'
  if (/卡壳|失误|跳过|待|平|skip|draw|pending/i.test(fieldName)) return index === 0 ? (isLight ? '#AD6800' : '#F0B84F') : '#64748B'
  const palette = isLight
    ? ['#3E63DD', '#12805C', '#AD6800', '#64748B']
    : ['#7C9DFF', '#5BCF9C', '#F0B84F', '#64748B']
  return palette[index % palette.length]
}

function buildRingSvg(pct, textLabel, colorHex, trackStroke = '#252A34', textFill = '#EEF1F8') {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)))
  const shapes = ['Circle(20, 20, 16.5, null, ' + q(trackStroke) + ', 2.6)']
  if (clamped >= 100) {
    shapes.push('Circle(20, 20, 16.5, null, ' + q(colorHex) + ', 2.6)')
  } else if (clamped > 0) {
    const theta = -Math.PI / 2 + (clamped / 100) * Math.PI * 2
    const x = (20 + 16.5 * Math.cos(theta)).toFixed(1)
    const y = (20 + 16.5 * Math.sin(theta)).toFixed(1)
    const largeArc = clamped > 50 ? 1 : 0
    shapes.push('Path("M 20 3.5 A 16.5 16.5 0 ' + largeArc + ' 1 ' + x + ' ' + y + '", null, ' + q(colorHex) + ', 2.6)')
  }
  const fontSize = String(textLabel).length >= 4 ? 9 : 10
  shapes.push('SvgText(' + q(textLabel) + ', 20, 23.3, ' + fontSize + ', ' + q(textFill) + ', "middle", "semibold")')
  return 'Svg([' + shapes.join(', ') + '], "0 0 40 40", 40)'
}

function buildProgressBarSvg(pct, fillHex, trackFill = '#232833') {
  const clamped = Math.max(0, Math.min(100, pct))
  const shapes = ['Rect(0, 0, 320, 4, ' + q(trackFill) + ', null, null, null, 2)']
  if (clamped > 0) {
    const w = Math.max(4, (clamped / 100) * 320)
    shapes.push('Rect(0, 0, ' + w.toFixed(1) + ', 4, ' + q(fillHex) + ', null, null, null, 2)')
  }
  return 'Svg([' + shapes.join(', ') + '], "0 0 320 4", "100%")'
}

function buildCoverSvg(presetRaw, accentHex, isLight = false) {
  const key = String(presetRaw || '').replace(/^preset:/i, '').trim().toLowerCase()
  if (key === 'night') {
    return isLight
      ? 'Svg([Rect(0, 0, 360, 72, "#E8EEFA"), Circle(306, 22, 18, ' + q(accentHex) + ', null, null, 0.14), Circle(306, 22, 8, "#F5B841"), Rect(0, 56, 360, 16, "#DCE4F5"), Rect(24, 44, 24, 14, "#C8D5EE"), Rect(60, 48, 18, 10, "#C8D5EE"), Rect(250, 46, 22, 12, "#C8D5EE")], "0 0 360 72", "100%")'
      : 'Svg([Rect(0, 0, 360, 72, "#0B1024"), Circle(306, 22, 18, ' + q(accentHex) + ', null, null, 0.16), Circle(306, 22, 8, "#F5E6C8"), Circle(48, 18, 1, "#FFFFFF", null, null, 0.65), Circle(132, 14, 0.9, "#FFFFFF", null, null, 0.45), Circle(210, 24, 1.2, "#FFFFFF", null, null, 0.5), Rect(0, 56, 360, 16, "#080B16"), Rect(24, 44, 24, 14, "#101730"), Rect(60, 48, 18, 10, "#101730"), Rect(250, 46, 22, 12, "#101730")], "0 0 360 72", "100%")'
  }
  if (key === 'grid') {
    const bg = isLight ? '#F2F5FC' : '#0C1018'
    const ln = isLight ? '#DCE3F0' : '#1C2333'
    return 'Svg([Rect(0, 0, 360, 72, ' + q(bg) + '), Line(0, 24, 360, 24, ' + q(ln) + ', 0.8), Line(0, 48, 360, 48, ' + q(ln) + ', 0.8), Line(72, 0, 72, 72, ' + q(ln) + ', 0.8), Line(144, 0, 144, 72, ' + q(ln) + ', 0.8), Line(216, 0, 216, 72, ' + q(ln) + ', 0.8), Line(288, 0, 288, 72, ' + q(ln) + ', 0.8), Circle(292, 34, 28, null, ' + q(accentHex) + ', 1, 0.28), Circle(292, 34, 16, null, ' + q(accentHex) + ', 1, 0.45), Circle(292, 34, 3, ' + q(accentHex) + ', null, null, 0.9)], "0 0 360 72", "100%")'
  }
  if (key === 'dusk') {
    return isLight
      ? 'Svg([Rect(0, 0, 360, 72, "#F6EFFA"), Circle(286, 46, 26, ' + q(accentHex) + ', null, null, 0.18), Rect(0, 46, 360, 26, "#ECE4F5"), Line(0, 46, 360, 46, ' + q(accentHex) + ', 1.2, 0.5)], "0 0 360 72", "100%")'
      : 'Svg([Rect(0, 0, 360, 72, "#131020"), Circle(286, 46, 26, ' + q(accentHex) + ', null, null, 0.22), Rect(0, 46, 360, 26, "#0B0D16"), Line(0, 46, 360, 46, ' + q(accentHex) + ', 1.2, 0.5)], "0 0 360 72", "100%")'
  }
  if (key === 'aurora') {
    return isLight
      ? 'Svg([Rect(0, 0, 360, 72, "#ECF7F4"), Polyline("0,48 90,26 190,40 280,18 360,30", "#0F8A5F", 2.2, null, 0.5), Polyline("0,56 110,36 220,48 360,24", ' + q(accentHex) + ', 1.8, null, 0.65)], "0 0 360 72", "100%")'
      : 'Svg([Rect(0, 0, 360, 72, "#09111B"), Polyline("0,48 90,26 190,40 280,18 360,30", "#5BCF9C", 2.2, null, 0.55), Polyline("0,56 110,36 220,48 360,24", ' + q(accentHex) + ', 1.8, null, 0.65), Circle(54, 16, 1, "#FFFFFF", null, null, 0.55), Circle(168, 12, 1, "#FFFFFF", null, null, 0.45)], "0 0 360 72", "100%")'
  }
  return null
}

function isExamProgress(label) {
  return /考试|备考|测验|考核|刷题|答题|题|练习|exam|quiz|test|study/i.test(String(label || ''))
}

function isRatioRecord(asset, entries) {
  if (/战绩|胜负|分布|占比|比例|scoreboard|ratio|breakdown/i.test(String((asset && asset.label) || ''))) {
    return true
  }
  return entries.some(([field]) =>
    /胜|负|平|通过|失败|阻塞|完成|待|跳过|win|loss|draw|pass|fail|done|pending|error|skip/i.test(String(field)),
  )
}

const SLUG_ACRONYMS = {
  apk: 'APK',
  ui: 'UI',
  api: 'API',
  ai: 'AI',
  dsh: 'DSH',
  sdk: 'SDK',
  cli: 'CLI',
  css: 'CSS',
  html: 'HTML',
  sql: 'SQL',
  ci: 'CI',
  pr: 'PR',
  ios: 'iOS',
  chatgpt: 'ChatGPT',
  deepseek: 'DeepSeek',
  openui: 'OpenUI',
  reverie: 'REVERIE',
  mcp: 'MCP',
  llm: 'LLM',
}

const SLUG_SUFFIX_MAP = [
  { tokens: ['current', 'focus'], zh: '当前焦点', en: 'Focus' },
  { tokens: ['focus'], zh: '当前焦点', en: 'Focus' },
  { tokens: ['progress'], zh: '项目进度', en: 'Progress' },
  { tokens: ['milestone'], zh: '项目进度', en: 'Progress' },
  { tokens: ['milestones'], zh: '项目进度', en: 'Progress' },
  { tokens: ['todo'], zh: '待办事项', en: 'Todos' },
  { tokens: ['todos'], zh: '待办事项', en: 'Todos' },
  { tokens: ['task'], zh: '待办事项', en: 'Todos' },
  { tokens: ['tasks'], zh: '待办事项', en: 'Todos' },
  { tokens: ['checklist'], zh: '待办事项', en: 'Todos' },
  { tokens: ['done'], zh: '已完成', en: 'Done' },
  { tokens: ['completed'], zh: '已完成', en: 'Done' },
  { tokens: ['blocker'], zh: '当前阻塞', en: 'Blockers' },
  { tokens: ['blockers'], zh: '当前阻塞', en: 'Blockers' },
  { tokens: ['note'], zh: '备注', en: 'Notes' },
  { tokens: ['notes'], zh: '备注', en: 'Notes' },
  { tokens: ['summary'], zh: '备注', en: 'Notes' },
  { tokens: ['stats'], zh: '统计', en: 'Stats' },
  { tokens: ['metrics'], zh: '统计', en: 'Stats' },
]

function formatSlugToken(tok) {
  if (SLUG_ACRONYMS[tok]) return SLUG_ACRONYMS[tok]
  return tok.charAt(0).toUpperCase() + tok.slice(1)
}

function humanizeSlugLabel(raw, locale) {
  const trimmed = String(raw || '').trim()
  if (!/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(trimmed)) return raw
  const tokens = trimmed.split(/[-_]+/)
  const isEn = normalizeLocale(locale) === 'en'
  for (const entry of SLUG_SUFFIX_MAP) {
    const len = entry.tokens.length
    if (tokens.length < len) continue
    const tail = tokens.slice(tokens.length - len)
    if (entry.tokens.every((tTok, i) => tail[i] === tTok)) {
      const suffix = isEn ? entry.en : entry.zh
      const prefixTokens = tokens.slice(0, tokens.length - len)
      if (prefixTokens.length === 0) return suffix
      return prefixTokens.map(formatSlugToken).join(' ') + ' · ' + suffix
    }
  }
  return tokens.map(formatSlugToken).join(' ')
}

function cleanMemoryDisplayText(raw) {
  let s = String(raw || '').replace(/\s*(?:[;；]\s*|\(\s*)thread_id\s*=\s*[^\s)）]+[)）]?/gi, '').trim()
  const dated = /^rollout_summaries\/(\d{4})-(\d{2})-(\d{2})[^\s]*\.md\s*(?:—|–|-)\s*(.+)$/i.exec(s)
  if (dated) return Number(dated[2]) + '/' + Number(dated[3]) + ' · ' + dated[4].trim()
  const undated = /^rollout_summaries\/[^\s]+\.md\s*(?:—|–|-)\s*(.+)$/i.exec(s)
  if (undated) return undated[1].trim()
  return s
}

function formatMemoryBullet(raw, maxLen = 140) {
  let s = cleanMemoryDisplayText(raw).replace(/`([^`]+)`/g, '$1').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  if (s.length > maxLen) {
    s = s.slice(0, maxLen - 1).replace(/[，、；：,:;\s]+$/g, '') + '…'
  }
  const dateLead = /^(\d{1,2}\/\d{1,2})\s*·\s*(.+)$/.exec(s)
  if (dateLead) return '**' + dateLead[1] + '** · ' + dateLead[2]
  const labelLead = /^([^\s:：/\\()（）【】*]{2,10})([:：])\s*(.+)$/.exec(s)
  if (labelLead && !/(?:https?|file|ftp|localhost)$/i.test(labelLead[1])) {
    return '**' + labelLead[1] + '**' + (labelLead[2] === '：' ? '：' : ': ') + labelLead[3]
  }
  return s
}

function looksLikeStructuredMemorySummary(raw, locale) {
  const s = locText(String(raw || ''), locale).trim()
  if (!s) return false
  if (s.includes(' | ')) return true
  return /^(?:个人画像|使用偏好|通用提示|记忆索引|User Profile|User [Pp]references|General Tips|What's in Memory)\s*[:：]/.test(s)
}

const TASK_DONE_PREFIX = /^(?:\[[xX✓✔]\]|[✓✔✅☑]|(?:已完成|完成|已搞定|done)\s*[:：])\s*/i
const TASK_DONE_SUFFIX = /\s*(?:（|\()\s*(?:已完成|完成|done)\s*(?:）|\))\s*$/i
const TASK_ACTIVE_PREFIX = /^(?:\[[~>\-]\]|[🔄⏳▸▶]|(?:进行中|处理中|当前|wip|doing|in\s+progress)\s*[:：])\s*/i
const TASK_ACTIVE_SUFFIX = /\s*(?:（|\()\s*(?:进行中|处理中|doing|wip|in\s+progress)\s*(?:）|\))\s*$/i
const TASK_ACTIVE_NATURAL = /^(?:正在|in\s+progress\b)/i
const TASK_TODO_PREFIX = /^(?:\[\s?\]|[☐○◯]|(?:待办|待处理|未完成|未开始|下一步|计划|todo|next|pending)\s*[:：])\s*/i
const TASK_TODO_SUFFIX = /\s*(?:（|\()\s*(?:待办|未完成|todo|pending)\s*(?:）|\))\s*$/i

function parseTaskStatusItem(raw) {
  const text = String(raw || '').trim()
  if (!text) return { text: '', explicit: null }
  if (TASK_DONE_PREFIX.test(text)) {
    const clean = text.replace(TASK_DONE_PREFIX, '').replace(TASK_DONE_SUFFIX, '').trim()
    return { text: clean || text, explicit: 'done' }
  }
  if (TASK_DONE_SUFFIX.test(text)) {
    const clean = text.replace(TASK_DONE_SUFFIX, '').trim()
    return { text: clean || text, explicit: 'done' }
  }
  if (TASK_ACTIVE_PREFIX.test(text)) {
    const clean = text.replace(TASK_ACTIVE_PREFIX, '').replace(TASK_ACTIVE_SUFFIX, '').trim()
    return { text: clean || text, explicit: 'active' }
  }
  if (TASK_ACTIVE_SUFFIX.test(text)) {
    const clean = text.replace(TASK_ACTIVE_SUFFIX, '').trim()
    return { text: clean || text, explicit: 'active' }
  }
  if (TASK_ACTIVE_NATURAL.test(text)) {
    return { text, explicit: 'active' }
  }
  if (TASK_TODO_PREFIX.test(text)) {
    const clean = text.replace(TASK_TODO_PREFIX, '').replace(TASK_TODO_SUFFIX, '').trim()
    return { text: clean || text, explicit: 'todo' }
  }
  if (TASK_TODO_SUFFIX.test(text)) {
    const clean = text.replace(TASK_TODO_SUFFIX, '').trim()
    return { text: clean || text, explicit: 'todo' }
  }
  return { text, explicit: null }
}

function findCompanionProgress(asset, meters) {
  if (!Array.isArray(meters) || meters.length === 0) return null
  if (meters.length === 1) return meters[0]
  const key = String((asset && asset._key) || '')
  const prefix = key.replace(/[-_](?:todos?|tasks?|checklist|done|completed|milestones?|steps?)$/i, '')
  if (prefix && prefix !== key) {
    const matched = meters.find((m) => String(m._key || '').startsWith(prefix))
    if (matched) return matched
  }
  return meters[0]
}

function classifyTaskSet(asset, values, meters, sets, explicitSetStyle) {
  const rawLabel = String((asset && asset.label) || '')
  const rawKey = String((asset && asset._key) || '')
  const parsed = values.slice(0, 12).map(parseTaskStatusItem).filter((item) => item.text.length > 0)
  const hasExplicit = parsed.some((item) => item.explicit !== null)
  const isLongList = values.some((item) => String(item).length > 16)
  const isTaskLabel =
    explicitSetStyle === 'checklist' ||
    /待办|任务|清单|里程碑|步骤|计划|完成|达成|进度|模块|todo|task|checklist|milestone|step|plan|done|completed|module/i.test(
      rawLabel + ' ' + rawKey,
    )
  const meter = findCompanionProgress(asset, meters)
  const meterVal = meter && meter.value ? meter.value : null
  const meterCur = meterVal ? Math.max(0, Number(meterVal.current) || 0) : 0
  const meterTot = meterVal ? Math.max(0, Number(meterVal.total) || 0) : 0
  const hasSiblingDoneSet =
    Array.isArray(sets) &&
    sets.some((s) => s !== asset && /已完成|已解锁|done|completed|finished/i.test(String(s.label || '') + ' ' + String(s._key || '')))
  const matchesFullProgress = meterTot >= 2 && parsed.length === meterTot && !hasSiblingDoneSet
  if (!hasExplicit && !(matchesFullProgress && isTaskLabel) && !(isLongList && (isTaskLabel || (Array.isArray(meters) && meters.length > 0)))) {
    return null
  }

  const isDoneList = /已完成|已解锁|达成|通过|done|completed|finished|shipped/i.test(rawLabel + ' ' + rawKey)
  const isBlockerList = /阻塞|问题|风险|blocker|issue|risk/i.test(rawLabel + ' ' + rawKey)
  const isPendingList = /待办|todo|计划|下一步|next|pending/i.test(rawLabel + ' ' + rawKey)
  const firstOpenExplicit = parsed.findIndex((item) => item.explicit === 'todo' || item.explicit === 'active')
  const hasExplicitDone = parsed.some((item) => item.explicit === 'done')

  const items = parsed.map((item, idx) => {
    if (item.explicit) return { text: item.text, status: item.explicit }
    if (isDoneList) return { text: item.text, status: 'done' }
    if (isBlockerList) return { text: item.text, status: 'todo' }
    if (firstOpenExplicit > 0) {
      return { text: item.text, status: idx < firstOpenExplicit ? 'done' : 'todo' }
    }
    if (hasExplicitDone) {
      return { text: item.text, status: 'todo' }
    }
    if (matchesFullProgress && meterCur > 0) {
      if (meterCur >= meterTot) return { text: item.text, status: 'done' }
      return { text: item.text, status: idx < meterCur ? 'done' : 'todo' }
    }
    if (isPendingList) return { text: item.text, status: 'todo' }
    return { text: item.text, status: 'todo' }
  })

  const hasActive = items.some((item) => item.status === 'active')
  const doneCount = items.filter((item) => item.status === 'done').length
  if (!hasActive && doneCount > 0) {
    const firstTodo = items.find((item) => item.status === 'todo')
    if (firstTodo) firstTodo.status = 'active'
  }
  return { items, doneCount }
}

function locText(str, locale) {
  return localizeMemoryLabel(String(str || ''), locale)
}

function isCompletedMeter(asset) {
  const p = (asset && asset.value) || {}
  const cur = Number(p.current) || 0
  const tot = Number(p.total) || 0
  return tot > 0 && cur >= tot
}

function assetTimeMs(asset) {
  const raw = asset && asset.updated
  const ts = typeof raw === 'string' ? Date.parse(raw) : NaN
  return Number.isFinite(ts) ? ts : 0
}

function normalizeTaskFingerprint(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/^(?:\[[xX✓✔~>\-\s]?\]|[✓✔✅☑🔄⏳▸▶☐○◯])\s*/, '')
    .replace(/^(?:已完成|完成|已搞定|进行中|处理中|当前|待办|待处理|未完成|未开始|下一步|计划|done|wip|doing|todo|next|pending|in\s+progress)\s*[:：]\s*/i, '')
    .replace(/[\s·•:：,，;；。.!！?？()（）【】\[\]{}<>"'`~_\\/\-|]+/g, '')
}

function extractTaskTag(raw) {
  const m = /\b(m\d+|p\d+|task[-_ ]?\d+|phase[-_ ]?\d+)\b/i.exec(String(raw || ''))
  return m ? m[1].toLowerCase().replace(/[\s_-]+/g, '') : null
}

function hasHighTaskOverlap(manualItems, liveItems) {
  if (!Array.isArray(manualItems) || manualItems.length === 0) return false
  if (!Array.isArray(liveItems) || liveItems.length === 0) return false
  const liveEntries = liveItems
    .map((item) => ({ fp: normalizeTaskFingerprint(item), tag: extractTaskTag(item) }))
    .filter((e) => e.fp.length > 0)
  if (liveEntries.length === 0) return false
  let matches = 0
  let counted = 0
  for (const raw of manualItems) {
    const fp = normalizeTaskFingerprint(raw)
    if (!fp) continue
    counted += 1
    const tag = extractTaskTag(raw)
    const matched = liveEntries.some((le) => {
      if (tag && le.tag && tag === le.tag) return true
      if (fp.length >= 4 && le.fp.length >= 4) {
        if (fp.includes(le.fp) || le.fp.includes(fp)) return true
        const prefixLen = Math.min(4, fp.length, le.fp.length)
        if (fp.slice(0, prefixLen) === le.fp.slice(0, prefixLen)) return true
      }
      return false
    })
    if (matched) matches += 1
  }
  return counted > 0 && matches / counted >= 0.5
}

function isFocusLikeText(asset) {
  const hay = String((asset && asset._key) || '') + ' ' + String((asset && asset.label) || '')
  return /focus|焦点|current|goal|目标/i.test(hay)
}

function isCollectibleLikeSet(asset, explicitSetStyle) {
  const isMemorySet = String((asset && asset._key) || '').startsWith('mem_')
  if (isMemorySet) return false
  const values = Array.isArray(asset && asset.value) ? asset.value : []
  return (
    explicitSetStyle === 'gallery' ||
    (explicitSetStyle !== 'checklist' &&
      /成就|记忆|图鉴|收藏|徽章|纪念|achievement|badge|memory|collect/i.test((asset && asset.label) || '') &&
      values.length <= 6)
  )
}

function partitionPhasesAndDedupe(visible, explicitSetStyle) {
  const metersRaw = visible.filter((a) => a.type === 'progress')
  const textsRaw = visible.filter((a) => a.type === 'text')
  const setsRaw = visible.filter((a) => a.type === 'set')

  let activeMeters = metersRaw.slice()
  const archivedMeters = []
  const archivedSets = []
  let archivedFocus = null

  if (metersRaw.length >= 2) {
    const newestMeter = metersRaw.reduce((best, m) => (assetTimeMs(m) >= assetTimeMs(best) ? m : best), metersRaw[0])
    const hasActiveWave = metersRaw.some((m) => !isCompletedMeter(m))
    const hasNewerAfterCompleted = metersRaw.some(
      (m) => isCompletedMeter(m) && (m._key !== newestMeter._key && assetTimeMs(newestMeter) > assetTimeMs(m)),
    )
    if (hasActiveWave || hasNewerAfterCompleted) {
      const kept = []
      for (const m of metersRaw) {
        const isLive = m._key === 'dsh_live_progress'
        const isOldCompleted = isCompletedMeter(m) && !isLive && (hasActiveWave || m._key !== newestMeter._key)
        if (isOldCompleted) archivedMeters.push(m)
        else kept.push(m)
      }
      if (kept.length > 0) {
        // Put live or incomplete/most-recently-updated meter first so primaryRing reflects active wave.
        kept.sort((a, b) => {
          const aDone = isCompletedMeter(a) ? 1 : 0
          const bDone = isCompletedMeter(b) ? 1 : 0
          if (aDone !== bDone) return aDone - bDone
          const aLive = a._key === 'dsh_live_progress' ? 1 : 0
          const bLive = b._key === 'dsh_live_progress' ? 1 : 0
          if (aLive !== bLive) return bLive - aLive
          return assetTimeMs(b) - assetTimeMs(a)
        })
        activeMeters = kept
      } else {
        archivedMeters.length = 0
      }
    }
  }

  let activeSets = setsRaw.slice()
  let activeTexts = textsRaw.slice()

  if (archivedMeters.length > 0) {
    const maxArchivedTime = Math.max(...archivedMeters.map(assetTimeMs))
    const activePhaseTime = Math.min(...activeMeters.map((m) => assetTimeMs(m) || Infinity))
    const hasValidTimes = maxArchivedTime > 0 && Number.isFinite(activePhaseTime) && activePhaseTime > maxArchivedTime

    activeSets = []
    for (const s of setsRaw) {
      const isMemorySet = String(s._key || '').startsWith('mem_')
      const isLiveSet = s._key === 'dsh_live_tasks'
      const isCollectible = isCollectibleLikeSet(s, explicitSetStyle)
      if (!isMemorySet && !isLiveSet && !isCollectible) {
        const st = assetTimeMs(s)
        const olderThanActive = hasValidTimes && st > 0 && st <= maxArchivedTime + 5000 && st < activePhaseTime
        const prefixMatchedArchived = archivedMeters.some((m) => {
          const p = String(m._key || '').replace(/[-_](?:progress|milestones?)$/i, '')
          return p && p !== m._key && String(s._key || '').startsWith(p)
        })
        if (olderThanActive || (!hasValidTimes && prefixMatchedArchived)) {
          archivedSets.push(s)
          continue
        }
      }
      activeSets.push(s)
    }

    const newerFocusCandidates = textsRaw.filter(
      (t) => t._key === 'dsh_live_goal' || (isFocusLikeText(t) && hasValidTimes && assetTimeMs(t) >= activePhaseTime),
    )
    activeTexts = []
    for (const t of textsRaw) {
      const isLiveGoal = t._key === 'dsh_live_goal'
      if (!isLiveGoal && isFocusLikeText(t)) {
        const tt = assetTimeMs(t)
        const olderThanActive = hasValidTimes && tt > 0 && tt <= maxArchivedTime + 5000 && tt < activePhaseTime
        const prefixMatchedArchived = archivedMeters.some((m) => {
          const p = String(m._key || '').replace(/[-_](?:progress|milestones?)$/i, '')
          return p && p !== m._key && String(t._key || '').startsWith(p)
        })
        if (olderThanActive || (prefixMatchedArchived && newerFocusCandidates.length > 0)) {
          if (!archivedFocus) archivedFocus = t
          continue
        }
      }
      activeTexts.push(t)
    }
  }

  // Layer 3A: suppress manual task sets that heavily overlap with active dsh_live_tasks.
  const liveTaskSet = activeSets.find((s) => s._key === 'dsh_live_tasks' && Array.isArray(s.value) && s.value.length > 0)
  if (liveTaskSet) {
    activeSets = activeSets.filter((s) => {
      if (s === liveTaskSet) return true
      if (String(s._key || '').startsWith('mem_')) return true
      if (isCollectibleLikeSet(s, explicitSetStyle)) return true
      return !hasHighTaskOverlap(s.value, liveTaskSet.value)
    })
  }

  // Layer 3B: deduplicate dsh_live_goal vs manual focus text (prefer newer; tie -> manual curated focus).
  const liveGoal = activeTexts.find((t) => t._key === 'dsh_live_goal')
  const manualFocus = activeTexts.find((t) => t._key !== 'dsh_live_goal' && isFocusLikeText(t))
  if (liveGoal && manualFocus) {
    const goalMs = assetTimeMs(liveGoal)
    const manualMs = assetTimeMs(manualFocus)
    if (goalMs > manualMs) {
      activeTexts = activeTexts.filter((t) => t !== manualFocus)
    } else {
      activeTexts = activeTexts.filter((t) => t !== liveGoal)
    }
  }

  return {
    activeMeters,
    activeTexts,
    activeSets,
    archivedMeters,
    archivedSets,
    archivedFocus,
  }
}

export function buildProgram(snapshot, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const locale = normalizeLocale(opts.locale || getLocale())
  const tr = (key, vars) => t(key, vars, locale)
  const labelOf = (a) => {
    if (a && a._key === 'dsh_live_progress') return tr('view.live.progressLabel')
    if (a && a._key === 'dsh_live_tasks') return tr('view.live.tasksLabel')
    if (a && a._key === 'dsh_live_goal') return tr('view.live.goalLabel')
    return humanizeSlugLabel(locText(a && a.label ? a.label : '', locale), locale)
  }
  const readOnly = Boolean(opts.readOnly)
  const isLight = opts.theme === 'light'
  const trackStroke = isLight ? '#E2E6EF' : '#252A34'
  const barTrackFill = isLight ? '#E6EAF2' : '#232833'
  const ringTextFill = isLight ? '#1E2430' : '#EEF1F8'
  const baselineStroke = isLight ? '#D8DEE9' : '#252A34'
  const all = snapshot.assets || {}
  const visible = Object.keys(all)
    .filter((key) => key.charAt(0) !== '_')
    .map((key) => ({ ...all[key], _key: key }))

  const explicitSetStyle = all._setStyle && typeof all._setStyle.value === 'string' ? all._setStyle.value.trim().toLowerCase() : ''
  const partitioned = partitionPhasesAndDedupe(visible, explicitSetStyle)
  const meters = partitioned.activeMeters
  const texts = partitioned.activeTexts
  const sets = partitioned.activeSets
  const archivedMeters = partitioned.archivedMeters
  const archivedSets = partitioned.archivedSets
  const archivedFocus = partitioned.archivedFocus

  const activeVisible = visible.filter(
    (a) =>
      !archivedMeters.includes(a) &&
      !archivedSets.includes(a) &&
      a !== archivedFocus &&
      !(a.type === 'set' && !sets.includes(a)) &&
      !(a.type === 'text' && !texts.includes(a)),
  )

  const heading = inferHeading(all, activeVisible.length > 0 ? activeVisible : visible, locale)
  const panelTone = resolveTone(all._tone && typeof all._tone.value === 'string' ? all._tone.value : heading.tone, 'info', isLight)

  const withMax = visible.filter((a) => a.type === 'number' && a.max !== undefined)
  const plain = visible.filter((a) => a.type === 'number' && a.max === undefined)
  const records = visible.filter((a) => a.type === 'record')
  const series = visible.filter((a) => a.type === 'series')
  const deadlines = visible.filter((a) => a.type === 'deadline')

  const ratioColour = (tone) => resolveTone(tone, panelTone.token, isLight).hex

  // ---- Primary ratio for compact header ring ----
  let primaryRing = null
  if (meters.length > 0) {
    const p = meters[0].value || {}
    const total = Number(p.total) > 0 ? Number(p.total) : 1
    const pct = Math.round(((Number(p.current) || 0) / total) * 100)
    primaryRing = buildRingSvg(pct, pct + '%', panelTone.hex, trackStroke, ringTextFill)
  } else if (withMax.length > 0) {
    const n = withMax[0]
    const max = Number(n.max) > 0 ? Number(n.max) : 1
    const pct = Math.round(((Number(n.value) || 0) / max) * 100)
    const label = max === 100 ? String(n.value) : pct + '%'
    primaryRing = buildRingSvg(pct, label, resolveTone(n.tone, panelTone.token, isLight).hex, trackStroke, ringTextFill)
  }

  // ---- Headline KPI metrics (frameless gallery: full _tone color & slim 4px track, zero grey box) ----
  const explicitTitleRaw = all._title && typeof all._title.value === 'string' ? all._title.value.trim() : ''
  const explicitSubRaw = all._subtitle && typeof all._subtitle.value === 'string' ? all._subtitle.value.trim() : ''
  const omitSingleProgressLabel =
    meters.length === 1 && withMax.length === 0 && explicitTitleRaw.length === 0 && explicitSubRaw.length === 0
  const headline = []
  for (const asset of meters) {
    const p = asset.value || {}
    const cur = Number(p.current) || 0
    const tot = Number(p.total) > 0 ? Number(p.total) : 1
    const pct = Math.round((cur / tot) * 100)
    const tTone = resolveTone(asset.tone, panelTone.token, isLight)
    const showCorrect = isExamProgress(asset.label) || (Number(p.correct) > 0 && Number(p.correct) < cur)
    const rightMeta = 'Caption(' + q(showCorrect ? tr('view.progress.correct', { count: p.correct || 0 }) : pct + '%') + ')'
    const figure =
      'Text(' +
      q(String(cur) + ' / ' + String(tot)) +
      ', "lg", ' +
      q(tTone.token) +
      ', "semibold", false, false, true)'
    const headerRow = omitSingleProgressLabel
      ? 'Row([' + figure + ', ' + rightMeta + '], 2, "center", "between")'
      : 'Row([Row([Caption(' + q(labelOf(asset)) + '), ' + figure + '], 2, "center"), ' + rightMeta + '], 2, "center", "between")'
    headline.push('Col([' + headerRow + ', ' + buildProgressBarSvg(pct, tTone.hex, barTrackFill) + '], 2)')
  }
  for (const asset of withMax) {
    const cur = Number(asset.value) || 0
    const max = Number(asset.max) > 0 ? Number(asset.max) : 1
    const pct = Math.round((cur / max) * 100)
    const tTone = resolveTone(asset.tone, panelTone.token, isLight)
    headline.push(
      'Col([Row([Caption(' +
        q(labelOf(asset)) +
        '), Text(' +
        q(String(asset.value) + ' / ' + String(asset.max)) +
        ', "lg", ' +
        q(tTone.token) +
        ', "semibold", false, false, true)], 2, "center", "between"), ' +
        buildProgressBarSvg(pct, tTone.hex, barTrackFill) +
        '], 2)',
    )
  }

  // ---- Optional gallery tiles (only when explicitly requested or collectible set) ----
  const TILE = {
    rooftop: 'Svg([Rect(0, 0, 100, 60, "#070D1F"), Circle(76, 14, 6, "#F5E6C8"), Circle(76, 14, 11, null, "#F5E6C8", 0.8, 0.22), Circle(20, 10, 0.8, "#DCE6FF"), Circle(38, 18, 0.6, "#DCE6FF"), Circle(58, 8, 0.7, "#DCE6FF"), Rect(8, 32, 10, 12, "#0E1730"), Rect(22, 28, 8, 16, "#0E1730"), Rect(34, 36, 6, 8, "#0E1730"), Rect(0, 44, 100, 16, "#050912"), Line(0, 45, 100, 45, "#1E2A44", 1), Line(16, 45, 16, 54, "#1E2A44", 1), Line(40, 45, 40, 54, "#1E2A44", 1), Line(64, 45, 64, 54, "#1E2A44", 1), Line(88, 45, 88, 54, "#1E2A44", 1), Circle(48, 41, 3, "#E8B089"), Circle(56, 41, 3, "#E8B089")], "0 0 100 60", "100%")',
    rain: 'Svg([Rect(0, 0, 100, 60, "#0A1018"), Rect(20, 10, 60, 5, "#26313E"), Rect(20, 14, 60, 34, "#141C26"), Rect(26, 20, 28, 22, "#FFD79A"), Rect(58, 20, 16, 22, "#FFD79A"), Rect(46, 20, 4, 22, "#141C26"), Rect(0, 48, 100, 12, "#0D141C"), Rect(26, 50, 28, 6, "#FFD79A", null, null, 0.16), Rect(58, 50, 16, 6, "#FFD79A", null, null, 0.16), Line(8, 0, 4, 48, "#7FA8C4", 0.6, 0.45), Line(30, 0, 26, 48, "#7FA8C4", 0.6, 0.32), Line(52, 0, 48, 48, "#7FA8C4", 0.6, 0.45), Line(74, 0, 70, 48, "#7FA8C4", 0.6, 0.32), Line(94, 0, 90, 48, "#7FA8C4", 0.6, 0.45)], "0 0 100 60", "100%")',
    train: 'Svg([Rect(0, 0, 100, 60, "#06090F"), Rect(0, 0, 100, 10, "#0C1220"), Rect(0, 14, 100, 30, "#0E1626"), Rect(6, 18, 26, 22, "#121C2E"), Rect(37, 18, 26, 22, "#121C2E"), Rect(68, 18, 26, 22, "#121C2E"), Line(8, 38, 30, 20, "#7FB2FF", 1, 0.85), Line(39, 38, 61, 20, "#7FB2FF", 1, 0.6), Line(70, 38, 92, 20, "#7FB2FF", 1, 0.4), Rect(0, 46, 100, 14, "#050810"), Line(20, 0, 20, 10, "#1A2436", 1), Circle(20, 13, 3, null, "#2E3E56", 1), Line(70, 0, 70, 10, "#1A2436", 1), Circle(70, 13, 3, null, "#2E3E56", 1)], "0 0 100 60", "100%")',
    deep: 'Svg([Rect(0, 0, 100, 60, "#061019"), Rect(10, 12, 80, 36, "#0A1A2A"), Circle(50, 30, 8, null, "#5FB0FF", 1, 0.6), Circle(50, 30, 3, "#5FB0FF")], "0 0 100 60", "100%")',
    room: 'Svg([Rect(0, 0, 100, 60, "#0D1016"), Rect(16, 20, 68, 24, "#161C26"), Rect(24, 26, 18, 12, "#7C9DFF", null, null, 0.6), Rect(48, 26, 28, 3, "#2A3340"), Rect(48, 32, 20, 3, "#2A3340")], "0 0 100 60", "100%")',
    lock: 'Svg([Rect(0, 0, 100, 60, "#12141A"), Rect(42, 26, 16, 14, "#1C2029", "#333A47", 1), Line(46, 26, 46, 20, "#333A47", 1.5), Line(54, 26, 54, 20, "#333A47", 1.5), Line(46, 20, 54, 20, "#333A47", 1.5)], "0 0 100 60", "100%")',
  }

  const tileFor = (name) => {
    if (/天台|夜|星|月/.test(name)) return 'rooftop'
    if (/便利店|雨|店/.test(name)) return 'rain'
    if (/末班车|车|站/.test(name)) return 'train'
    if (/深潜|海|水下|潜/.test(name)) return 'deep'
    if (/控制室|终端|房间|实验室/.test(name)) return 'room'
    return 'lock'
  }

  const urgentRows = []
  const overviewRows = []
  const setRows = []
  const seriesRows = []
  const deadlineVars = []
  const tileDecls = []

  for (const asset of plain) {
    overviewRows.push(
      'Row([Text(' + q(labelOf(asset)) + ', "sm", "muted"), Text(' + q(String(asset.value)) + ', "sm", ' + q(asset.tone || 'ink') + ', "medium", false, false, true)], 2, "center", "between")',
    )
  }

  const memorySets = sets.filter((a) => String(a._key || '').startsWith('mem_') && Array.isArray(a.value) && a.value.length > 0)
  const hasStructuredMemorySummary = texts.some((asset) => {
    const isMemorySummary =
      asset._key === 'memory_summary' ||
      asset.label === '记忆摘要' ||
      asset.label === 'Memory Summary'
    return isMemorySummary && looksLikeStructuredMemorySummary(asset.value, locale)
  })
  const shouldUseMemoryTabs = memorySets.length >= 2 && hasStructuredMemorySummary
  for (const asset of texts) {
    const isMemorySummary =
      asset._key === 'memory_summary' ||
      asset.label === '记忆摘要' ||
      asset.label === 'Memory Summary'
    if (isMemorySummary && looksLikeStructuredMemorySummary(asset.value, locale)) {
      if (memorySets.length > 0) {
        if (shouldUseMemoryTabs || activeVisible.length > 5) {
          memorySets.slice(0, 2).forEach((sec, secIdx) => {
            const secHead =
              'Row([Caption(' +
              q(labelOf(sec)) +
              '), Caption(' +
              q(tr('view.set.counterItems', { count: sec.value.length })) +
              ')], 2, "center", "between")'
            const secItems = sec.value
              .slice(0, 2)
              .map((item) => q(formatMemoryBullet(item, 76)))
              .filter((item) => item !== '""')
            if (secItems.length > 0) {
              if (secIdx > 0) overviewRows.push('Divider()')
              overviewRows.push(
                'Col([' + secHead + ', List([' + secItems.join(', ') + '], "bullet")], 2)',
              )
            }
          })
        }
        continue
      }
      const localized = locText(String(asset.value), locale)
      const segments = localized.split(/\s*\|\s*/).map((seg) => seg.trim()).filter(Boolean)
      const sections = []
      segments.forEach((seg) => {
        const m = /^([^:：]{1,28})[:：]\s*(.+)$/.exec(seg)
        if (m) {
          sections.push(
            'Col([Caption(' +
              q(m[1].trim()) +
              '), Text(' +
              q(formatMemoryBullet(m[2].trim(), 140)) +
              ', "sm", "ink", "normal")], 1)',
          )
        } else {
          sections.push(
            'Col([Text(' +
              q(formatMemoryBullet(seg, 140)) +
              ', "sm", "ink", "normal")], 1)',
          )
        }
      })
      if (sections.length > 0) {
        sections.forEach((sec, idx) => {
          if (idx > 0) overviewRows.push('Divider()')
          overviewRows.push(sec)
        })
        continue
      }
    }
    overviewRows.push(
      'Col([Caption(' +
        q(labelOf(asset)) +
        '), Text(' +
        q(locText(String(asset.value), locale)) +
        ', "sm", ' +
        q(isMemorySummary ? 'muted' : 'ink') +
        ', ' +
        q(isMemorySummary ? 'normal' : 'medium') +
        ')], 1)',
    )
  }

  for (const asset of records) {
    const record = asset.value || {}
    const entries = Object.entries(record)
    const ratio = isRatioRecord(asset, entries)
    if (!ratio && entries.length > 0) {
      const isMemoryStats =
        asset._key === 'memory_stats' ||
        asset.label === '记忆概况' ||
        asset.label === 'Memory Overview'
      if (isMemoryStats) {
        const pairs = entries.map(
          ([field, count]) =>
            'Row([Caption(' +
            q(locText(field, locale)) +
            '), Text(' +
            q(String(count)) +
            ', "md", ' +
            q(asset.tone || 'ink') +
            ', "semibold", false, false, true)], 2, "center")',
        )
        overviewRows.push('Col([Divider(), Row([' + pairs.join(', ') + '], 2, "center", "between")], 2)')
        continue
      }
      const cols = Math.min(entries.length, 3)
      const tiles = entries.map(
        ([field, count]) =>
          'Col([Caption(' +
          q(locText(field, locale)) +
          '), Text(' +
          q(String(count)) +
          ', "md", ' +
          q(asset.tone || 'ink') +
          ', "semibold", false, false, true)], 1)',
      )
      overviewRows.push('Col([Caption(' + q(labelOf(asset)) + '), Grid([' + tiles.join(', ') + '], ' + cols + ', null, 2)], 1)')
      continue
    }
    const summary = entries.map(([field, count]) => locText(field, locale) + ' ' + count).join(' · ')
    const total = entries.reduce((sum, [, count]) => sum + Math.max(0, Number(count) || 0), 0)
    const labelRow = 'Row([Text(' + q(labelOf(asset)) + ', "sm", "muted"), Text(' + q(summary) + ', "sm", ' + q(asset.tone || 'ink') + ', "medium", false, false, true)], 2, "center", "between")'
    if (ratio && total > 0 && entries.length > 0) {
      const active = entries
        .map(([field, count], idx) => ({ field, count: Math.max(0, Number(count) || 0), idx }))
        .filter((item) => item.count > 0)
      const gap = active.length > 1 ? 1.5 : 0
      const avail = 320 - gap * Math.max(0, active.length - 1)
      let cursor = 0
      const segs = []
      active.forEach(({ field, count, idx }) => {
        const w = (count / total) * avail
        if (w <= 0) return
        segs.push(
          'Rect(' +
            cursor.toFixed(1) +
            ', 0, ' +
            w.toFixed(1) +
            ', 5, ' +
            q(recordColor(field, idx, isLight)) +
            ', null, null, null, 2.5)',
        )
        cursor += w + gap
      })
      overviewRows.push(
        'Col([' + labelRow + ', Svg([' + (segs.length > 0 ? segs.join(', ') : 'Rect(0, 0, 320, 5, ' + q(barTrackFill) + ', null, null, null, 2.5)') + '], "0 0 320 5", "100%")], 1)',
      )
    } else {
      overviewRows.push(labelRow)
    }
  }

  const totalSetItems = sets.reduce((sum, a) => sum + (Array.isArray(a.value) ? a.value.length : 0), 0)
  let setTabLabel = tr('view.set.tabDefault')
  sets.forEach((asset, setIndex) => {
    const values = Array.isArray(asset.value) ? asset.value : []
    const isMemorySet = String(asset._key || '').startsWith('mem_')
    const assetLabel = labelOf(asset)
    const countText = values.length + (asset.max ? ' / ' + asset.max : '')
    const compactCount =
      sets.length > 1 ? String(totalSetItems) : values.length + (asset.max ? '/' + asset.max : '')
    const counter = tr('view.set.counterItems', { count: countText })
    const isCollectible =
      !isMemorySet &&
      (explicitSetStyle === 'gallery' ||
        (explicitSetStyle !== 'checklist' && /成就|记忆|图鉴|收藏|徽章|纪念|achievement|badge|memory|collect/i.test(asset.label || '') && values.length <= 6))
    if (setIndex === 0) {
      setTabLabel = tr(isCollectible ? 'view.set.tabGallery' : 'view.set.tabChecklist', { count: compactCount })
    }
    if (values.length === 0) {
      setRows.push('Row([Text(' + q(assetLabel) + ', "sm", "muted"), Caption(' + q(tr('view.set.empty')) + ')], 2, "center", "between")')
      return
    }
    const headCount = isCollectible ? tr('view.set.counterPieces', { count: countText }) : counter
    const head = 'Row([Text(' + q(assetLabel) + ', "sm", "muted"), Caption(' + q(headCount) + ')], 2, "center", "between")'
    if (isCollectible) {
      values.forEach((name, index) => {
        const varId = setIndex === 0 ? 'tile' + index : 'tile' + setIndex + '_' + index
        tileDecls.push(
          varId + ' = Col([Box([' + TILE[tileFor(name)] + '], null, null, 0, null, "md", false, null, null, 1), Caption(' + q(name) + ')], 1)',
        )
      })
      setRows.push(
        'Col([' +
          head +
          ', Grid([' +
          values.map((_, index) => (setIndex === 0 ? 'tile' + index : 'tile' + setIndex + '_' + index)).join(', ') +
          '], 3, null, 2)], 2)',
      )
    } else {
      const taskPlan = !isMemorySet ? classifyTaskSet(asset, values, meters, sets, explicitSetStyle) : null
      const useBulletList = isMemorySet || values.some((item) => String(item).length > 22)
      if (isMemorySet) {
        const memHead =
          'Row([Caption(' + q(assetLabel) + '), Caption(' + q(headCount) + ')], 2, "center", "between")'
        if (setRows.length > 0) setRows.push('Divider()')
        setRows.push(
          'Col([' +
            memHead +
            ', List([' +
            values
              .slice(0, 12)
              .map((item) => q(formatMemoryBullet(item, 140)))
              .join(', ') +
            '], "bullet")], 2)',
        )
      } else if (taskPlan && taskPlan.items.length > 0) {
        const taskCountLabel =
          taskPlan.doneCount === taskPlan.items.length
            ? tr('view.set.counterAllDone', { total: taskPlan.items.length })
            : taskPlan.doneCount > 0
              ? tr('view.set.counterDone', { done: taskPlan.doneCount, total: taskPlan.items.length })
              : headCount
        const taskHead =
          'Row([Text(' + q(assetLabel) + ', "sm", "muted"), Caption(' + q(taskCountLabel) + ')], 2, "center", "between")'
        const listNodes = taskPlan.items.map(
          (item) => 'ListItem(' + q(item.text) + ', null, ' + q('status:' + item.status) + ')',
        )
        setRows.push('Col([' + taskHead + ', List([' + listNodes.join(', ') + '], "none")], 2)')
      } else if (useBulletList) {
        setRows.push(
          'Col([' +
            head +
            ', List([' +
            values.slice(0, 12).map((item) => q(item)).join(', ') +
            '], "bullet")], 2)',
        )
      } else {
        const isPendingList = /待办|todo|计划|下一步|阻塞|问题|风险|next|blocker|issue|risk/i.test(asset.label || '')
        setRows.push(
          'Col([' +
            head +
            ', Row([' +
            values
              .slice(0, 12)
              .map((item) => (isPendingList ? 'Badge(' + q(item) + ', "warning")' : 'Badge(' + q(item) + ', "neutral", "check")'))
              .join(', ') +
            '], 1, null, null, true)], 2)',
        )
      }
    }
  })

  const extraVars = []
  if (archivedMeters.length > 0 || archivedSets.length > 0) {
    const latestArchivedMeter = archivedMeters.reduce(
      (best, m) => (!best || assetTimeMs(m) >= assetTimeMs(best) ? m : best),
      null,
    )
    const archTitle = latestArchivedMeter
      ? labelOf(latestArchivedMeter)
      : labelOf(archivedSets[0])
    const ratioInner = latestArchivedMeter && latestArchivedMeter.value
      ? (Number(latestArchivedMeter.value.current) || 0) + ' / ' + (Number(latestArchivedMeter.value.total) || 0)
      : ''
    const archRatio = ratioInner
      ? (locale === 'en' ? ' (' + ratioInner + ')' : '（' + ratioInner + '）')
      : ''
    const summaryLabel = tr('view.prevPhase.summary', { title: archTitle, ratio: archRatio })
    const archItems = []
    for (const s of archivedSets) {
      if (Array.isArray(s.value)) {
        for (const item of s.value) {
          const parsedItem = parseTaskStatusItem(item)
          if (parsedItem.text) archItems.push(parsedItem.text)
        }
      }
    }
    const bodyChildren = []
    if (archivedFocus && typeof archivedFocus.value === 'string' && archivedFocus.value.trim()) {
      bodyChildren.push('Caption(' + q(archivedFocus.value.trim()) + ')')
    }
    if (archItems.length > 0) {
      const doneNodes = archItems
        .slice(0, 8)
        .map((txt) => 'ListItem(' + q(txt) + ', null, "status:done")')
      bodyChildren.push('List([' + doneNodes.join(', ') + '], "none")')
    } else if (latestArchivedMeter) {
      bodyChildren.push('Caption(' + q(tr('view.prevPhase.completedFallback', { ratio: archRatio || '' })) + ')')
    }
    extraVars.push('$prevPhaseOpen = false')
    const toggleHead =
      'Pressable([Row([Row([Icon("check-circle", "sm", "muted"), Caption(' +
      q(summaryLabel) +
      ')], 1, "center"), Caption($prevPhaseOpen ? ' +
      q(tr('view.prevPhase.collapse')) +
      ' : ' +
      q(tr('view.prevPhase.expand')) +
      ')], 2, "center", "between")], @Set($prevPhaseOpen, !$prevPhaseOpen), false, 0)'
    const archBody = 'Col([' + bodyChildren.join(', ') + '], 1)'
    setRows.push(
      'Col([Divider(), ' +
        toggleHead +
        ', $prevPhaseOpen ? ' +
        archBody +
        ' : Col([], 0)], 1)',
    )
  }

  deadlines.forEach((asset, index) => {
    const rawLabel = asset.label || ''
    const label = q(labelOf(asset))
    const at = Date.parse(asset.value)
    const left = Number.isFinite(at) ? Math.max(0, Math.round((at - Date.now()) / 1000)) : 0
    if (left <= 0) {
      if (readOnly) {
        urgentRows.push(
          'Col([Row([Text(' +
            label +
            ', "sm", "muted"), Text(' +
            q(tr('view.deadline.expiredReadOnly')) +
            ', "sm", "danger", "medium")], 2, "center", "between"), Caption(' +
            q(tr('view.deadline.expiredReadOnlyHint')) +
            ')], 1)',
        )
        return
      }
      const settleMsg = tr('view.deadline.settleMsg', { label: rawLabel })
      urgentRows.push(
        'Row([Row([Text(' +
          label +
          ', "sm", "muted"), Text(' +
          q(tr('view.deadline.expired')) +
          ', "sm", "danger", "semibold")], 2, "center"), Button(' +
          q(tr('view.deadline.settleBtn', { label: rawLabel })) +
          ', @ToAssistant(' +
          q(settleMsg) +
          '), "soft", "danger", "sm")], 2, "center", "between")',
      )
      return
    }
    const name = 'dl' + index
    deadlineVars.push('$' + name + ' = ' + left)
    const clock = formatShortTime(at, locale)
    overviewRows.push(
      'Col([Row([Text(' + label + ', "sm", "muted"), Caption(' + q(tr('view.deadline.until', { time: clock })) + ')], 2, "center", "between"), Timer($' + name + ')], 2)',
    )
  })

  const drawableSeries = []
  for (const asset of series) {
    const values = Array.isArray(asset.value) ? asset.value : []
    if (values.length < 2) {
      const emptyHint = values.length === 0 ? tr('view.series.empty') : tr('view.series.onePoint')
      seriesRows.push('Row([Text(' + q(labelOf(asset)) + ', "sm", "muted"), Caption(' + q(emptyHint) + ')], 2, "center", "between")')
      continue
    }
    drawableSeries.push(asset)
  }

  if (drawableSeries.length === 1) {
    const asset = drawableSeries[0]
    const values = asset.value
    const n = values.length
    const lo = Math.min.apply(null, values)
    const hi = Math.max.apply(null, values)
    const span = hi - lo || 1
    const points = values
      .map((v, i) => (i / (n - 1)) * 320 + ',' + (30 - ((v - lo) / span) * 26))
      .join(' ')
    seriesRows.push(
      'Col([Row([Text(' + q(labelOf(asset)) + ', "sm", "muted"), Text(' + q(String(values[n - 1])) + ', "sm", ' + q(asset.tone || 'ink') + ', "medium", false, false, true)], 2, "center", "between"), Svg([Polyline("' +
        points + '", ' + q(ratioColour(asset.tone)) + ', 1.8), Polyline("0,32 320,32", ' + q(baselineStroke) + ', 1)], "0 0 320 34", "100%")], 2)',
    )
  } else if (drawableSeries.length >= 2) {
    const allValues = drawableSeries.reduce((acc, asset) => acc.concat(asset.value), [])
    const lo = Math.min.apply(null, allValues)
    const hi = Math.max.apply(null, allValues)
    const span = hi - lo || 1
    const legendItems = drawableSeries.map((asset) => {
      const values = asset.value
      const latest = String(values[values.length - 1])
      return (
        'Row([Text(' + q(labelOf(asset)) + ', "xs", "muted"), Text(' + q(latest) + ', "xs", ' + q(asset.tone || 'ink') + ', "medium", false, false, true)], 1, "center")'
      )
    })
    const polylines = drawableSeries.map((asset) => {
      const values = asset.value
      const n = values.length
      const points = values
        .map((v, i) => (i / (n - 1)) * 320 + ',' + (30 - ((v - lo) / span) * 26))
        .join(' ')
      return 'Polyline("' + points + '", ' + q(ratioColour(asset.tone)) + ', 1.8)'
    })
    polylines.push('Polyline("0,32 320,32", ' + q(baselineStroke) + ', 1)')
    seriesRows.push(
      'Col([Row([' + legendItems.join(', ') + '], 3, "center", "between", true), Svg([' + polylines.join(', ') + '], "0 0 320 34", "100%")], 2)',
    )
  }

  // ---- Assemble Head (L0 compact or L1 built-in SVG cover) ----
  const parts = ['root = Col([head, primary, detail], 3)']
  const explicitBadge = all._badge && typeof all._badge.value === 'string' ? locText(all._badge.value.trim(), locale) : ''
  const headBadge = explicitBadge.length > 0 ? explicitBadge : (primaryRing !== null ? '' : heading.badge)
  const coverPreset = all._cover && typeof all._cover.value === 'string' ? buildCoverSvg(all._cover.value, panelTone.hex, isLight) : null

  const titleChildren = ['Title(' + q(heading.title) + ', "md")']
  if (heading.subtitle.length > 0) titleChildren.push('Caption(' + q(heading.subtitle) + ')')
  const titleCol = 'Col([' + titleChildren.join(', ') + '], 1)'

  const rightNodes = []
  if (headBadge.length > 0) rightNodes.push('Badge(' + q(headBadge) + ', ' + q(panelTone.token) + ')')
  if (primaryRing !== null) rightNodes.push(primaryRing)

  const headRow =
    rightNodes.length > 0
      ? 'Row([' + titleCol + ', Row([' + rightNodes.join(', ') + '], 2, "center")], 2, "center", "between")'
      : titleCol

  parts.push(
    coverPreset !== null
      ? 'head = Col([Box([' + coverPreset + '], null, null, 0, null, "md", false), ' + headRow + '], 2)'
      : 'head = ' + headRow,
  )

  if (headline.length > 1) {
    const cols = Math.min(headline.length, 3)
    parts.push('primary = Grid([' + headline.join(', ') + '], ' + cols + ', null, 2)')
  } else if (headline.length === 1) {
    parts.push('primary = ' + headline[0])
  } else {
    parts.push('primary = Col([], 1)')
  }

  // ---- Assemble Detail (smart auto-tabbing when dense) ----
  const actionLabel = all._action && typeof all._action.value === 'string' ? all._action.value.trim() : ''
  const actionRows = !readOnly && actionLabel.length > 0
    ? ['Button(' + q(actionLabel) + ', @ToAssistant(' + q(actionLabel) + '), "solid", "primary", "sm")']
    : []

  const buckets = []
  if (overviewRows.length > 0) buckets.push({ id: tr('view.tab.overview'), varName: 'tabOverview', rows: overviewRows })
  if (setRows.length > 0) buckets.push({ id: setTabLabel, varName: 'tabSet', rows: setRows })
  if (seriesRows.length > 0) buckets.push({ id: tr('view.tab.series'), varName: 'tabSeries', rows: seriesRows })

  const detailItems = [...urgentRows]

  if ((activeVisible.length > 5 || shouldUseMemoryTabs) && buckets.length >= 2) {
    extraVars.push('$tab = ' + q(buckets[0].id))
    for (const b of buckets) {
      extraVars.push(b.varName + ' = Col([' + b.rows.join(', ') + '], 2)')
    }
    let switcher = buckets[0].varName
    for (let i = buckets.length - 1; i >= 1; i--) {
      switcher = '$tab == ' + q(buckets[i].id) + ' ? ' + buckets[i].varName + ' : (' + switcher + ')'
    }
    detailItems.push('SegmentedControl($tab, [' + buckets.map((b) => q(b.id)).join(', ') + '], true)')
    detailItems.push(switcher)
  } else {
    detailItems.push(...overviewRows, ...setRows, ...seriesRows)
  }

  detailItems.push(...actionRows)

  if (detailItems.length === 0) {
    parts.push('detail = Col([], 1)')
  } else if (headline.length === 0) {
    parts.push('detail = Col([' + detailItems.join(', ') + '], 2)')
  } else {
    parts.push('detail = Col([Divider(), ' + detailItems.join(', ') + '], 2)')
  }

  if (visible.length === 0) {
    return 'root = Col([head], 1)\nhead = Col([Title(' + q(tr('view.empty.title')) + ', "md"), Caption(' + q(tr('view.empty.subtitle')) + ')], 1)'
  }

  // Variable declarations precede statements that read them (e.g. SegmentedControl($tab)).
  parts.splice(1, 0, ...extraVars)
  parts.push(...deadlineVars)
  parts.push(...tileDecls)
  return parts.join('\n')
}

/**
 * Pick a heading from what the ledger actually holds. Explicit `_title` /
 * `_subtitle` assets win, so a model can always override the guess.
 */
export function inferHeading(assets, visible, localeArg) {
  const locale = normalizeLocale(localeArg || getLocale())
  const tr = (key, vars) => t(key, vars, locale)
  const labelOf = (a) => {
    if (a && a._key === 'dsh_live_progress') return tr('view.live.progressLabel')
    if (a && a._key === 'dsh_live_tasks') return tr('view.live.tasksLabel')
    if (a && a._key === 'dsh_live_goal') return tr('view.live.goalLabel')
    return humanizeSlugLabel(locText(a && a.label ? a.label : '', locale), locale)
  }
  const labels = visible.map((a) => a.label || '').join(' ')
  const has = (type) => visible.some((a) => a.type === type)
  const bounded = visible.filter((a) => a.type === 'number' && a.max !== undefined)
  const trendAssets = visible.filter((a) => a.type === 'series')

  const explicitTitle = assets._title && typeof assets._title.value === 'string' ? locText(assets._title.value.trim(), locale) : ''
  const explicitSub = assets._subtitle && typeof assets._subtitle.value === 'string' ? locText(assets._subtitle.value.trim(), locale) : ''

  const first = (type) => visible.find((a) => a.type === type)

  if (explicitTitle.length > 0) {
    return {
      title: explicitTitle,
      subtitle: explicitSub.length > 0 ? explicitSub : guessSubtitle(),
      badge: explicitSub.length > 0 ? '' : guessBadge(),
      tone: 'info',
    }
  }

  function guessBadge() {
    if (has('progress')) {
      const p = first('progress').value || {}
      return p.total > 0 ? Math.round((p.current / p.total) * 100) + '%' : ''
    }
    if (has('record')) {
      return ''
    }
    if (has('set')) {
      const s = first('set')
      const values = Array.isArray(s.value) ? s.value : []
      return tr('view.set.counterPieces', { count: values.length + (s.max ? ' / ' + s.max : '') })
    }
    return ''
  }

  function guessSubtitle() {
    if (has('progress')) {
      const p = first('progress')
      const v = p.value || {}
      const cur = Number(v.current) || 0
      const showCorrect = isExamProgress(p.label) || (Number(v.correct) > 0 && Number(v.correct) < cur)
      const pLabel = labelOf(p)
      return showCorrect ? tr('view.infer.progressCorrectSub', { label: pLabel, count: v.correct || 0 }) : pLabel
    }
    if (has('record')) {
      const longest = trendAssets.reduce((most, item) => {
        const n = Array.isArray(item.value) ? item.value.length : 0
        return Math.max(most, n)
      }, 0)
      return longest > 0 ? tr('view.infer.recentMatches', { count: longest }) : tr('view.infer.matchRecord')
    }
    if (bounded.length > 0) return bounded.map((a) => labelOf(a)).join(' · ')
    if (has('set')) {
      const s = first('set')
      return tr('view.infer.setSub', { label: labelOf(s), count: Array.isArray(s.value) ? s.value.length : 0 })
    }
    return visible.length > 0 ? visible.slice(0, 3).map((a) => labelOf(a)).join(' · ') : tr('view.infer.subtitleFallback')
  }

  if (has('progress') && /考试|备考|测验|题|正确|章节|复习|考核|刷题|学习|练习|exam|quiz|test|study|review/i.test(labels)) {
    return { title: tr('view.infer.examTitle'), subtitle: guessSubtitle(), badge: guessBadge(), tone: 'info' }
  }
  if (has('record') && has('series')) {
    return { title: tr('view.infer.matchTitle'), subtitle: guessSubtitle(), badge: guessBadge(), tone: 'info' }
  }
  if (has('progress')) {
    return { title: tr('view.infer.progressTitle'), subtitle: guessSubtitle(), badge: guessBadge(), tone: 'info' }
  }
  if (bounded.length > 0 && has('set') && /好感|亲密|羁绊|信任|关系|心情|收藏|bond|trust|mood|affinity/i.test(labels)) {
    const who = visible.find((a) => a.type === 'text' && /角色|名字|称呼|name|character/i.test(a.label || ''))
    return {
      title: who && typeof who.value === 'string' ? tr('view.infer.bondSuffix', { name: who.value }) : tr('view.infer.relationTitle'),
      subtitle: guessSubtitle(),
      badge: guessBadge(),
      tone: 'pink',
    }
  }
  if (!has('record') && /成就|奖杯|图鉴|收集|解锁|achievement|trophy|badge|collect/i.test(labels)) {
    return { title: tr('view.infer.achievementTitle'), subtitle: guessSubtitle(), badge: guessBadge(), tone: 'success' }
  }
  if (/任务|待办|目标|清单|打卡|task|todo|goal|checklist/i.test(labels)) {
    return { title: tr('view.infer.taskTitle'), subtitle: guessSubtitle(), badge: guessBadge(), tone: 'warning' }
  }
  if (visible.length === 0) {
    return { title: tr('view.empty.title'), subtitle: tr('view.empty.inferSubtitle'), badge: '', tone: 'info' }
  }
  return { title: tr('view.infer.overviewTitle'), subtitle: explicitSub.length > 0 ? explicitSub : guessSubtitle(), badge: guessBadge(), tone: 'info' }
}
