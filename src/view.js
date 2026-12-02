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
  neutral: { hex: '#4C6EF5', token: 'info' },
  info: { hex: '#4C6EF5', token: 'info' },
  emerald: { hex: '#0F8A5F', token: 'success' },
  success: { hex: '#0F8A5F', token: 'success' },
  amber: { hex: '#C27803', token: 'warning' },
  warning: { hex: '#C27803', token: 'warning' },
  pink: { hex: '#C83E82', token: 'pink' },
  purple: { hex: '#6F52D9', token: 'purple' },
  danger: { hex: '#D93832', token: 'danger' },
}

function resolveTone(name, fallback = 'info', isLight = false) {
  const palette = isLight ? ACCENT_TONES_LIGHT : ACCENT_TONES
  if (typeof name === 'string' && palette[name]) return palette[name]
  return palette[fallback] || palette.info
}

function recordColor(fieldName, index, isLight = false) {
  if (/通过|胜|完成|已|win|pass|done/i.test(fieldName)) return isLight ? '#0F8A5F' : '#5BCF9C'
  if (/失败|负|阻塞|错|loss|fail|error|block/i.test(fieldName)) return isLight ? '#D93832' : '#FF7D74'
  if (/卡壳|失误|跳过|待|平|skip|draw|pending/i.test(fieldName)) return index === 0 ? (isLight ? '#C27803' : '#F0B84F') : '#64748B'
  const palette = isLight
    ? ['#4C6EF5', '#0F8A5F', '#C27803', '#64748B']
    : ['#7C9DFF', '#5BCF9C', '#F0B84F', '#64748B']
  return palette[index % palette.length]
}

function buildRingSvg(pct, textLabel, colorHex, trackStroke = '#252A34', textFill = '#EEF1F8') {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)))
  const shapes = ['Circle(20, 20, 16, null, ' + q(trackStroke) + ', 3)']
  if (clamped >= 100) {
    shapes.push('Circle(20, 20, 16, null, ' + q(colorHex) + ', 3)')
  } else if (clamped > 0) {
    const theta = -Math.PI / 2 + (clamped / 100) * Math.PI * 2
    const x = (20 + 16 * Math.cos(theta)).toFixed(1)
    const y = (20 + 16 * Math.sin(theta)).toFixed(1)
    const largeArc = clamped > 50 ? 1 : 0
    shapes.push('Path("M 20 4 A 16 16 0 ' + largeArc + ' 1 ' + x + ' ' + y + '", null, ' + q(colorHex) + ', 3)')
  }
  shapes.push('SvgText(' + q(textLabel) + ', 20, 24, 10, ' + q(textFill) + ', "middle", "semibold")')
  return 'Svg([' + shapes.join(', ') + '], "0 0 40 40", 40)'
}

function buildProgressBarSvg(pct, fillHex, trackFill = '#232833') {
  const w = Math.max(0, Math.min(100, pct))
  const shapes = ['Rect(0, 0, 100, 4, ' + q(trackFill) + ', null, null, null, 2)']
  if (w > 0) {
    shapes.push('Rect(0, 0, ' + w.toFixed(1) + ', 4, ' + q(fillHex) + ', null, null, null, 2)')
  }
  return 'Svg([' + shapes.join(', ') + '], "0 0 100 4", "100%")'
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

function locText(str, locale) {
  return locale === 'en' ? localizeMemoryLabel(String(str || ''), 'en') : String(str || '')
}

export function buildProgram(snapshot, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const locale = normalizeLocale(opts.locale || getLocale())
  const tr = (key, vars) => t(key, vars, locale)
  const labelOf = (a) => locText(a && a.label ? a.label : '', locale)
  const readOnly = Boolean(opts.readOnly)
  const isLight = opts.theme === 'light'
  const trackStroke = isLight ? '#E2E6EF' : '#252A34'
  const barTrackFill = isLight ? '#E6EAF2' : '#232833'
  const ringTextFill = isLight ? '#1E2430' : '#EEF1F8'
  const baselineStroke = isLight ? '#D8DEE9' : '#252A34'
  const all = snapshot.assets || {}
  const visible = Object.keys(all)
    .filter((key) => key.charAt(0) !== '_')
    .map((key) => all[key])

  const heading = inferHeading(all, visible, locale)
  const panelTone = resolveTone(all._tone && typeof all._tone.value === 'string' ? all._tone.value : heading.tone, 'info', isLight)

  const withMax = visible.filter((a) => a.type === 'number' && a.max !== undefined)
  const meters = visible.filter((a) => a.type === 'progress')
  const plain = visible.filter((a) => a.type === 'number' && a.max === undefined)
  const texts = visible.filter((a) => a.type === 'text')
  const sets = visible.filter((a) => a.type === 'set')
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

  // ---- Headline KPI tiles ----
  const headline = []
  for (const asset of meters) {
    const p = asset.value || {}
    const cur = Number(p.current) || 0
    const tot = Number(p.total) > 0 ? Number(p.total) : 1
    const pct = Math.round((cur / tot) * 100)
    const tTone = resolveTone(asset.tone, panelTone.token, isLight)
    const showCorrect = isExamProgress(asset.label) || (Number(p.correct) > 0 && Number(p.correct) < cur)
    headline.push(
      'Box([Col([Caption(' +
        q(labelOf(asset)) +
        '), Row([Text(' +
        q(String(cur) + ' / ' + String(tot)) +
        ', "lg", ' +
        q(tTone.token) +
        ', "semibold", false, false, true), Caption(' +
        q(showCorrect ? tr('view.progress.correct', { count: p.correct || 0 }) : pct + '%') +
        ')], 2, "end"), ' +
        buildProgressBarSvg(pct, tTone.hex, barTrackFill) +
        '], 1)], null, null, 2, "surface", "md", true)',
    )
  }
  for (const asset of withMax) {
    const cur = Number(asset.value) || 0
    const max = Number(asset.max) > 0 ? Number(asset.max) : 1
    const pct = Math.round((cur / max) * 100)
    const tTone = resolveTone(asset.tone, panelTone.token, isLight)
    headline.push(
      'Box([Col([Caption(' +
        q(labelOf(asset)) +
        '), Text(' +
        q(String(asset.value) + ' / ' + String(asset.max)) +
        ', "lg", ' +
        q(tTone.token) +
        ', "semibold", false, false, true), ' +
        buildProgressBarSvg(pct, tTone.hex, barTrackFill) +
        '], 1)], null, null, 2, "surface", "md", true)',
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

  const explicitSetStyle = all._setStyle && typeof all._setStyle.value === 'string' ? all._setStyle.value.trim().toLowerCase() : ''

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

  for (const asset of texts) {
    overviewRows.push('Quote(' + q(locText(String(asset.value), locale)) + ', ' + q(labelOf(asset)) + ')')
  }

  for (const asset of records) {
    const record = asset.value || {}
    const entries = Object.entries(record)
    const summary = entries.map(([field, count]) => locText(field, locale) + ' ' + count).join(' · ')
    const total = entries.reduce((sum, [, count]) => sum + Math.max(0, Number(count) || 0), 0)
    const labelRow = 'Row([Text(' + q(labelOf(asset)) + ', "sm", "muted"), Text(' + q(summary) + ', "sm", ' + q(asset.tone || 'ink') + ', "medium", false, false, true)], 2, "center", "between")'
    if (total > 0 && entries.length > 0) {
      let cursor = 0
      const segs = []
      entries.forEach(([field, count], idx) => {
        const w = (Math.max(0, Number(count) || 0) / total) * 100
        if (w <= 0) return
        segs.push('Rect(' + cursor.toFixed(1) + ', 0, ' + w.toFixed(1) + ', 4, ' + q(recordColor(field, idx, isLight)) + ')')
        cursor += w
      })
      overviewRows.push(
        'Col([' + labelRow + ', Svg([' + (segs.length > 0 ? segs.join(', ') : 'Rect(0, 0, 100, 4, ' + q(barTrackFill) + ')') + '], "0 0 100 4", "100%")], 1)',
      )
    } else {
      overviewRows.push(labelRow)
    }
  }

  let setTabLabel = tr('view.set.tabDefault')
  sets.forEach((asset, setIndex) => {
    const values = Array.isArray(asset.value) ? asset.value : []
    const assetLabel = labelOf(asset)
    const countText = values.length + (asset.max ? ' / ' + asset.max : '')
    const compactCount = values.length + (asset.max ? '/' + asset.max : '')
    const counter = tr('view.set.counterItems', { count: countText })
    const isCollectible =
      explicitSetStyle === 'gallery' ||
      (explicitSetStyle !== 'checklist' && /成就|记忆|图鉴|收藏|徽章|纪念|achievement|badge|memory|collect/i.test(asset.label || '') && values.length <= 6)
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
  })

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
        'Col([Row([Text(' +
          label +
          ', "sm", "muted"), Text(' +
          q(tr('view.deadline.expired')) +
          ', "sm", "danger", "medium")], 2, "center", "between"), Button(' +
          q(tr('view.deadline.settleBtn', { label: rawLabel })) +
          ', @ToAssistant(' +
          q(settleMsg) +
          '), "solid", "danger", "sm")], 2)',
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
  const headBadge = explicitBadge.length > 0 ? explicitBadge : heading.badge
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
      ? 'head = Col([Box([' + coverPreset + '], null, null, 0, null, "md", true), ' + headRow + '], 2)'
      : 'head = ' + headRow,
  )

  if (headline.length > 1) {
    const cols = Math.min(headline.length, 3)
    parts.push('primary = Grid([' + headline.join(', ') + '], ' + cols + ', null, 2)')
  } else if (headline.length === 1) {
    parts.push('primary = Row([' + headline[0] + '], 2, "center", "start")')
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

  const extraVars = []
  const detailItems = [...urgentRows]

  if (visible.length > 5 && buckets.length >= 2) {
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
  const labelOf = (a) => locText(a && a.label ? a.label : '', locale)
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
      return showCorrect ? tr('view.infer.progressCorrectSub', { label: pLabel, count: v.correct || 0 }) : pLabel + ' · ' + cur + '/' + (v.total || 0)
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
