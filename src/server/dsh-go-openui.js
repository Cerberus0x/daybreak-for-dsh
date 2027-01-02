/**
 * OpenUI Lang -> dsh-Go read-only tool card (`dsh-go/view`) transpiler,
 * dynamic AST evaluator, interactive action extractor, and bounded per-session
 * card action hub.
 *
 * Pure Node ESM (zero React/DOM dependencies) so both `lib/index.js` and
 * direct `src/server/*` unit tests run cleanly without bundling React.
 */
import { readFileSync } from 'node:fs'
import { createParser, createStore, evaluate, evaluateRoot, isElementNode } from '@openuidev/lang-core'
import { createCardRegistry } from '../companion/board-engine.js'
import { normalizeOpenuiProgram } from '../lint.ts'

// ── Budget & protocol constants (aligned with dsh-Go plugin-kit) ──────────

export const VIEW_KEY = 'dsh-go/view'
export const CARD_MAX_BYTES = 8 * 1024
const TARGET_MAX_BYTES = 7600
const TARGET_MAX_NODES = 38
const TARGET_MAX_DEPTH = 6
const TARGET_MAX_CHILDREN = 16

const MAX_TITLE_CHARS = 80
const MAX_TEXT_CHARS = 1800
const MAX_CODE_CHARS = 1200
const MAX_LABEL_CHARS = 200
const MAX_ACTION_LABEL_CHARS = 40
const MAX_TABLE_COLS = 8
const MAX_TABLE_ROWS = 50
const MAX_LIST_ITEMS = 50
const MAX_KV_ITEMS = 24
const MAX_CHART_POINTS = 60
const MAX_CHART_SERIES = 6
const MAX_SECTIONS = 8
const MAX_IMAGE_DATA_BYTES = 4096
const MAX_IMAGE_SIDE = 4096
const MAX_IMAGE_PIXELS = 4_000_000

const DEFAULT_MAX_SESSIONS = 64
const DEFAULT_MAX_ACTIONS_PER_SESSION = 8
const DEFAULT_MAX_ACTION_TEXT_CHARS = 1500
const DEFAULT_MAX_ACTION_URL_CHARS = 2048

const DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i
const CJK_RE = /[\u4e00-\u9fff]/

const ACTION_HINT_ZH = '需要点选操作时，打开下方「伴生板 → 卡片操作」'
const ACTION_HINT_EN = 'Open Companion → Card Actions to tap buttons'
const TRUNCATION_NOTE_ZH = '部分内容已精简，完整内容可在桌面端查看'
const TRUNCATION_NOTE_EN = 'Content summarized for compact view'

// ── Schema & default parser loading ───────────────────────────────────────

let cachedSchemaDoc = null
let cachedDefaultParser = null

function readAssetFile(filename) {
  const candidates = [
    new URL(`./${filename}`, import.meta.url),
    new URL(`../src/server/${filename}`, import.meta.url),
  ]
  for (const url of candidates) {
    try {
      return readFileSync(url, 'utf8')
    } catch {
      // try next path
    }
  }
  return null
}

function getDefaultSchemaDoc() {
  if (cachedSchemaDoc === null) {
    const raw = readAssetFile('openui-schema.json')
    cachedSchemaDoc = raw ? JSON.parse(raw) : { root: 'Col', schema: {} }
  }
  return cachedSchemaDoc
}

function getDefaultParser() {
  if (cachedDefaultParser === null) {
    const doc = getDefaultSchemaDoc()
    cachedDefaultParser = createParser(doc.schema, doc.root)
  }
  return cachedDefaultParser
}

// ── Lossless JSON & UTF-8 sizing (mirrors dsh-Go plugin-kit card.js) ──────

export function toLosslessJson(value) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    return undefined
  }
  return text === undefined ? undefined : JSON.parse(text)
}

export function jsonBytes(value) {
  const text = JSON.stringify(value)
  return text === undefined ? 0 : Buffer.byteLength(text, 'utf8')
}

function dshUiStringBytes(s) {
  let n = 2
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 0x22 || c === 0x5c) n += 2
    else if (c < 0x20) n += 6
    else if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdfff) n += 2
    else n += 3
  }
  return n
}

/**
 * Mirrors dsh-Go `measureDshUiJson` (`plugin-kit/lib/view-check.js`), which charges
 * 6 bytes for every control char (`< 0x20`, including `\n`, `\t`, `\r`).
 */
export function measureDshUiBytes(value, maxDepth = 64) {
  let bytes = 0
  const walk = (v, depth) => {
    if (depth > maxDepth) return false
    if (v === null || v === undefined) {
      bytes += 4
      return true
    }
    if (typeof v === 'boolean') {
      bytes += v ? 4 : 5
      return true
    }
    if (typeof v === 'number') {
      bytes += Number.isFinite(v) ? String(v).length : 4
      return true
    }
    if (typeof v === 'string') {
      bytes += dshUiStringBytes(v)
      return true
    }
    if (Array.isArray(v)) {
      bytes += 2 + (v.length === 0 ? 0 : v.length - 1)
      for (const item of v) {
        if (!walk(item, depth + 1)) return false
      }
      return true
    }
    if (typeof v === 'object') {
      const entries = Object.entries(v)
      bytes += 2 + (entries.length === 0 ? 0 : entries.length - 1)
      for (const [k, x] of entries) {
        bytes += dshUiStringBytes(k) + 1
        if (!walk(x, depth + 1)) return false
      }
      return true
    }
    bytes += 4
    return true
  }
  return walk(value, 1) ? bytes : Number.POSITIVE_INFINITY
}

function effectiveViewBytes(value) {
  return Math.max(jsonBytes(value), measureDshUiBytes(value))
}

export function toolCard(build, options = {}) {
  const maxBytes = options.maxBytes ?? CARD_MAX_BYTES
  return (args, value) => {
    let extra = {}
    try {
      if (options.meta) extra = toLosslessJson(options.meta(args, value)) ?? {}
      if (typeof extra !== 'object' || extra === null || Array.isArray(extra)) extra = {}
    } catch (error) {
      options.onError?.(error)
      extra = {}
    }
    try {
      const view = toLosslessJson(build(args, value))
      if (view === undefined || view === null || typeof view !== 'object' || Array.isArray(view)) return extra
      const size = effectiveViewBytes(view)
      if (size > maxBytes) {
        options.onError?.(new RangeError(`tool card is ${size} bytes, over ${maxBytes}`))
        return extra
      }
      return { ...extra, [VIEW_KEY]: view }
    } catch (error) {
      options.onError?.(error)
      return extra
    }
  }
}

// ── React-free OpenUI @Function implementations (59 functions) ────────────

const MAX_FN_ITEMS = 10000
const DAY_MS = 86_400_000
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const HEX_RE = /^#?([\da-f]{3}|[\da-f]{6})$/i

function fnRead(item, field) {
  if (!field) return item
  let cur = item
  for (const key of field.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = cur[key]
  }
  return cur
}

function fnSame(a, b) {
  if (a === b) return true
  const mixed = (typeof a === 'number' && typeof b === 'string') || (typeof a === 'string' && typeof b === 'number')
  if (mixed) return String(a) === String(b)
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => fnSame(x, b[i]))
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && fnSame(a[k], b[k]))
}

function fnFinite(value) {
  if (!Number.isFinite(value)) throw new Error('result is not a finite number')
  return value
}

function fnToNum(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function fnAggregate(rows, field, how) {
  if (how === 'count') return rows.length
  const values = rows.map((r) => fnToNum(fnRead(r, field ?? ''))).filter((v) => v !== null)
  if (!values.length) return 0
  switch (how) {
    case 'sum': return values.reduce((a, b) => a + b, 0)
    case 'avg': return values.reduce((a, b) => a + b, 0) / values.length
    case 'min': return Math.min(...values)
    case 'max': return Math.max(...values)
    default: return 0
  }
}

function fnGroups(rows, key) {
  const out = new Map()
  for (const row of rows) {
    const raw = fnRead(row, key)
    const k = typeof raw === 'number' ? raw : raw == null || raw === '' ? 'Unknown' : String(raw)
    const bucket = out.get(k)
    if (bucket) bucket.push(row)
    else out.set(k, [row])
  }
  return out
}

function fnParseDate(value) {
  if (typeof value === 'string') {
    const m = DATE_ONLY_RE.exec(value.trim())
    if (m) {
      const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
      const utc = Date.UTC(y, mo - 1, d)
      const check = new Date(utc)
      if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) throw new Error(`invalid date "${value}"`)
      return { day: utc / DAY_MS, instant: null }
    }
  }
  const instant = new Date(value)
  if (Number.isNaN(instant.getTime())) throw new Error(`invalid date "${value}"`)
  return { day: Date.UTC(instant.getFullYear(), instant.getMonth(), instant.getDate()) / DAY_MS, instant }
}

function fnIsoDay(day) {
  return new Date(day * DAY_MS).toISOString().slice(0, 10)
}

function fnYmd(day) {
  const d = new Date(day * DAY_MS)
  return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]
}

const DATE_STYLES = {
  date: { month: 'short', day: 'numeric', year: 'numeric' },
  short: { month: 'short', day: 'numeric' },
  long: { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' },
  weekday: { weekday: 'short' },
  month: { month: 'short', year: 'numeric' },
  time: { hour: 'numeric', minute: '2-digit' },
  datetime: { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
}

const UNITS = {
  mm: ['length', 0.001], cm: ['length', 0.01], m: ['length', 1], km: ['length', 1000],
  in: ['length', 0.0254], ft: ['length', 0.3048], yd: ['length', 0.9144], mi: ['length', 1609.344],
  mg: ['mass', 1e-6], g: ['mass', 0.001], kg: ['mass', 1], oz: ['mass', 0.028349523125], lb: ['mass', 0.45359237], st: ['mass', 6.35029318],
  ml: ['volume', 0.001], l: ['volume', 1], tsp: ['volume', 0.00492892159375], tbsp: ['volume', 0.0147867647812], floz: ['volume', 0.0295735295625],
  cup: ['volume', 0.2365882365], pt: ['volume', 0.473176473], qt: ['volume', 0.946352946], gal: ['volume', 3.785411784],
  'm/s': ['speed', 1], 'km/h': ['speed', 1 / 3.6], mph: ['speed', 0.44704], kn: ['speed', 0.514444],
  m2: ['area', 1], km2: ['area', 1e6], ft2: ['area', 0.09290304], ha: ['area', 10000], acre: ['area', 4046.8564224],
}
const TEMPS = ['c', 'f', 'k']

function fnCurrencyCode(code) {
  const upper = (code ?? 'USD').toUpperCase()
  return /^[A-Z]{3}$/.test(upper) ? upper : 'USD'
}

function fnFormatIntl(value, options) {
  try {
    return value.toLocaleString('en-US', options)
  } catch {
    return value.toLocaleString('en-US', { ...options, currency: 'USD' })
  }
}

function fnPeriodStart(day, unit) {
  if (unit === 'day') return day
  if (unit === 'week') return day - ((new Date(day * DAY_MS).getUTCDay() + 6) % 7)
  const d = new Date(day * DAY_MS)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / DAY_MS
}

function fnNextPeriod(start, unit) {
  if (unit === 'day') return start + 1
  if (unit === 'week') return start + 7
  const d = new Date(start * DAY_MS)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / DAY_MS
}

function fnCompare(a, b) {
  const x = fnToNum(a)
  const y = fnToNum(b)
  if (x !== null && y !== null) return x - y
  const s = String(a)
  const t = String(b)
  return s < t ? -1 : s > t ? 1 : 0
}

function fnMapField(rows, field, values) {
  return rows.map((row, i) => (field ? { ...row, [field]: values[i] } : values[i]))
}

const RUNTIME_FUNCTION_IMPLS = {
  // Lists
  Append: ({ list, item }) => [...list, item],
  Prepend: ({ list, item }) => [item, ...list],
  Concat: ({ list, more }) => {
    if (list.length + more.length > MAX_FN_ITEMS) throw new Error('too many items')
    return [...list, ...more]
  },
  Remove: ({ list, field, value }) => list.filter((item) => !fnSame(fnRead(item, field), value)),
  RemoveAt: ({ list, index }) => {
    const at = Math.trunc(index)
    const i = at < 0 ? list.length + at : at
    return list.filter((_, j) => j !== i)
  },
  Update: ({ list, field, value, setField, setValue }) =>
    list.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item) && fnSame(fnRead(item, field), value)
        ? { ...item, [setField]: setValue }
        : item,
    ),
  Toggle: ({ list, item }) => (list.some((x) => fnSame(x, item)) ? list.filter((x) => !fnSame(x, item)) : [...list, item]),
  Includes: ({ list, item }) =>
    typeof list === 'string' ? item != null && list.includes(String(item)) : list.some((x) => fnSame(x, item)),
  Find: ({ list, field, value }) => list.find((item) => fnSame(fnRead(item, field), value)) ?? null,
  IndexOf: ({ list, item }) => list.findIndex((x) => fnSame(x, item)),
  Take: ({ list, n }) => {
    const k = Math.trunc(n)
    return k >= 0 ? list.slice(0, k) : list.slice(k)
  },
  Slice: ({ list, start, end }) => {
    const to = end === undefined ? undefined : Math.trunc(end)
    return list.slice(Math.trunc(start), to)
  },
  Unique: ({ list }) => {
    const seen = new Set()
    return list.filter((item) => {
      const key = item !== null && typeof item === 'object' ? `o:${JSON.stringify(item)}` : `p:${String(item)}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  },
  Reverse: ({ list }) => [...list].reverse(),
  Range: ({ start, end, step = 1 }) => {
    if (step === 0 || !Number.isFinite(step)) throw new Error('invalid step')
    const count = Math.max(0, Math.ceil((end - start) / step))
    if (count > MAX_FN_ITEMS) throw new Error('too many items')
    const whole = Number.isInteger(start) && Number.isInteger(step)
    return Array.from({ length: count }, (_, i) => (whole ? start + i * step : Number((start + i * step).toPrecision(12))))
  },
  Pick: ({ list }) => (list.length ? list[0] : null),
  Shuffle: ({ list }) => [...list],
  Flatten: ({ list }) => {
    const out = list.flatMap((item) => (Array.isArray(item) ? item : [item]))
    if (out.length > MAX_FN_ITEMS) throw new Error('too many items')
    return out
  },
  Chunk: ({ list, size }) => {
    const n = Math.trunc(size)
    if (n < 1) throw new Error('invalid size')
    const out = []
    for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n))
    return out
  },
  // Numbers
  Pow: ({ base, exponent }) => fnFinite(Math.pow(base, exponent)),
  Sqrt: ({ number }) => fnFinite(Math.sqrt(number)),
  Random: ({ min, max, integer }) => {
    const lo = Math.min(min, max)
    const hi = Math.max(min, max)
    if (!integer) return (lo + hi) / 2
    const a = Math.ceil(lo)
    const b = Math.floor(hi)
    if (a > b) throw new Error('no whole number')
    return a
  },
  Clamp: ({ number, min, max }) => Math.min(Math.max(number, Math.min(min, max)), Math.max(min, max)),
  Percent: ({ part, total }) => (total === 0 ? 0 : fnFinite((part / total) * 100)),
  Lerp: ({ a, b, t }) => fnFinite(a + (b - a) * t),
  Allocate: ({ total, weights, decimals }) => {
    const sum = weights.reduce((a, b) => a + b, 0)
    if (!weights.length || weights.some((w) => !Number.isFinite(w) || w < 0)) throw new Error('invalid weights')
    if (sum === 0) return weights.map(() => 0)
    const scale = 10 ** Math.min(6, Math.max(0, Math.round(decimals ?? 2)))
    const units = Math.round(Math.abs(total) * scale)
    const exact = weights.map((w) => (units * w) / sum)
    const parts = exact.map(Math.floor)
    let left = units - parts.reduce((a, b) => a + b, 0)
    const order = exact.map((x, i) => ({ i, rest: x - Math.floor(x) })).sort((a, b) => b.rest - a.rest || a.i - b.i)
    for (const { i } of order) {
      if (left <= 0) break
      parts[i] += 1
      left -= 1
    }
    return parts.map((p) => (total < 0 ? -p : p) / scale)
  },
  Payment: ({ principal, rate, periods }) => {
    if (!(periods > 0)) throw new Error('invalid periods')
    const r = rate / 100
    return fnFinite(r === 0 ? principal / periods : (principal * r) / (1 - Math.pow(1 + r, -periods)))
  },
  Convert: ({ value, from, to }) => {
    const a = from.trim().toLowerCase()
    const b = to.trim().toLowerCase()
    if (TEMPS.includes(a) && TEMPS.includes(b)) {
      const c = a === 'f' ? ((value - 32) * 5) / 9 : a === 'k' ? value - 273.15 : value
      const res = b === 'f' ? (c * 9) / 5 + 32 : b === 'k' ? c + 273.15 : c
      return fnFinite(res)
    }
    const ua = UNITS[a]
    const ub = UNITS[b]
    if (!ua || !ub || ua[0] !== ub[0]) throw new Error('cannot convert')
    return fnFinite((value * ua[1]) / ub[1])
  },
  // Text
  Format: ({ value, kind = 'number', decimals, currency }) => {
    if (!Number.isFinite(value)) throw new Error('not finite')
    const d = decimals === undefined ? undefined : Math.min(Math.max(Math.trunc(decimals), 0), 10)
    const digits = (fallbackMax, fallbackMin = 0) =>
      d === undefined
        ? { minimumFractionDigits: fallbackMin, maximumFractionDigits: fallbackMax }
        : { minimumFractionDigits: fallbackMin && d, maximumFractionDigits: d }
    switch (kind) {
      case 'currency': return fnFormatIntl(value, { style: 'currency', currency: fnCurrencyCode(currency), ...digits(2, 2) })
      case 'percent': return `${fnFormatIntl(value, digits(1))}%`
      case 'compact': return fnFormatIntl(value, { notation: 'compact', ...digits(1), ...(currency ? { style: 'currency', currency: fnCurrencyCode(currency) } : {}) })
      default: return fnFormatIntl(value, digits(2))
    }
  },
  Join: ({ list, sep = ', ', field = '' }) =>
    list
      .map((item) => fnRead(item, field))
      .filter((v) => v != null)
      .map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v)))
      .join(sep),
  Plural: ({ n, word, plural }) =>
    `${fnFormatIntl(n, { maximumFractionDigits: 2 })} ${Math.abs(n) === 1 ? word : (plural ?? `${word}s`)}`,
  Pad: ({ value, length, char = '0' }) => String(value).padStart(Math.min(Math.trunc(length), 1000), char || '0'),
  Upper: ({ text }) => text.toUpperCase(),
  Lower: ({ text }) => text.toLowerCase(),
  Trim: ({ text }) => text.trim(),
  Capitalize: ({ text }) => text.replace(/(^|[\s\-(/"])(\p{L})/gu, (_, before, letter) => before + letter.toUpperCase()),
  Split: ({ text, sep = ',' }) => {
    const parts = text.split(sep === '' ? '' : sep).map((p) => p.trim()).filter((p) => p !== '')
    if (parts.length > MAX_FN_ITEMS) throw new Error('too many items')
    return parts
  },
  Replace: ({ text, find, replacement }) => (find === '' ? text : text.split(find).join(replacement)),
  Duration: ({ seconds, style = 'short' }) => {
    if (!Number.isFinite(seconds)) throw new Error('not finite')
    const sign = seconds < 0 ? '-' : ''
    const total = Math.round(Math.abs(seconds))
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = total % 60
    const two = (n) => String(n).padStart(2, '0')
    if (style === 'clock') return sign + (h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`)
    if (h) return `${sign}${h}h${m ? ` ${m}m` : ''}`
    if (m) return `${sign}${m}m${s ? ` ${two(s)}s` : ''}`
    return `${sign}${s}s`
  },
  Default: ({ value, fallback }) =>
    value == null || value === '' || (typeof value === 'number' && Number.isNaN(value)) ? fallback : value,
  // Color
  MixColor: ({ from, to, t }) => {
    const parseHex = (color) => {
      const m = HEX_RE.exec(color.trim())
      if (!m) throw new Error('not hex')
      const hex = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1]
      return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))
    }
    const a = parseHex(from)
    const b = parseHex(to)
    const k = Math.min(1, Math.max(0, t))
    return `#${a.map((v, i) => Math.round(v + (b[i] - v) * k).toString(16).padStart(2, '0')).join('')}`
  },
  // Dates
  Now: () => new Date().toISOString(),
  Today: () => fnIsoDay(fnParseDate(Date.now()).day),
  FormatDate: ({ date, style = 'date' }) => {
    const { day, instant } = fnParseDate(date)
    if (style === 'iso') return fnIsoDay(day)
    const at = instant ?? new Date(day * DAY_MS)
    return at.toLocaleString('en-US', { ...DATE_STYLES[style], ...(instant ? {} : { timeZone: 'UTC' }) })
  },
  AddDays: ({ date, days }) => fnIsoDay(fnParseDate(date).day + Math.trunc(days)),
  AddMonths: ({ date, months }) => {
    const [y, m, d] = fnYmd(fnParseDate(date).day)
    const target = m + Math.trunc(months)
    const last = new Date(Date.UTC(y, target + 1, 0)).getUTCDate()
    return fnIsoDay(Date.UTC(y, target, Math.min(d, last)) / DAY_MS)
  },
  DaysBetween: ({ from, to }) => fnParseDate(to).day - fnParseDate(from).day,
  MonthsBetween: ({ from, to }) => {
    const [y1, m1, d1] = fnYmd(fnParseDate(from).day)
    const [y2, m2, d2] = fnYmd(fnParseDate(to).day)
    let months = (y2 - y1) * 12 + (m2 - m1)
    if (months > 0 && d2 < d1) months -= 1
    if (months < 0 && d2 > d1) months += 1
    return months
  },
  StartOf: ({ date, unit }) => {
    const day = fnParseDate(date).day
    const [y, m] = fnYmd(day)
    if (unit === 'week') return fnIsoDay(day - ((new Date(day * DAY_MS).getUTCDay() + 6) % 7))
    return fnIsoDay(Date.UTC(y, unit === 'month' ? m : 0, 1) / DAY_MS)
  },
  // Data
  GroupBy: ({ rows, key, field, agg: how }) =>
    [...fnGroups(rows, key)].map(([k, members]) => ({ key: k, value: fnAggregate(members, field, how ?? (field ? 'sum' : 'count')) })),
  Pivot: ({ rows, rowKey, colKey, field, agg: how }) => {
    const cols = [...fnGroups(rows, colKey).keys()].map(String)
    return [...fnGroups(rows, rowKey)].map(([k, members]) => {
      const out = { key: k }
      for (const col of cols) out[col] = 0
      for (const [c, cell] of fnGroups(members, colKey)) out[String(c)] = fnAggregate(cell, field, how ?? (field ? 'sum' : 'count'))
      return out
    })
  },
  Top: ({ rows, field, n, direction = 'desc' }) => {
    const sign = direction === 'asc' ? 1 : -1
    return rows
      .map((row, i) => ({ row, i, v: fnToNum(fnRead(row, field)) }))
      .sort((a, b) => {
        if (a.v === null || b.v === null) return a.v === b.v ? a.i - b.i : a.v === null ? 1 : -1
        return (a.v - b.v) * sign || a.i - b.i
      })
      .slice(0, Math.max(0, Math.trunc(n)))
      .map((r) => r.row)
  },
  Between: ({ rows, field, min, max }) =>
    rows.filter((row) => {
      const v = fnRead(row, field)
      if (v == null) return false
      return (min == null || fnCompare(v, min) >= 0) && (max == null || fnCompare(v, max) <= 0)
    }),
  Bucket: ({ rows, dateField, unit, field, agg: how }) => {
    const byPeriod = new Map()
    for (const row of rows) {
      const raw = fnRead(row, dateField)
      if (typeof raw !== 'string' && typeof raw !== 'number') continue
      let day
      try {
        day = fnParseDate(raw).day
      } catch {
        continue
      }
      const start = fnPeriodStart(day, unit)
      const bucket = byPeriod.get(start)
      if (bucket) bucket.push(row)
      else byPeriod.set(start, [row])
    }
    if (!byPeriod.size) return []
    const mode = how ?? (field ? 'sum' : 'count')
    const fill = mode === 'sum' || mode === 'count'
    const label = (start) => (unit === 'month' ? fnIsoDay(start).slice(0, 7) : fnIsoDay(start))
    const starts = [...byPeriod.keys()].sort((a, b) => a - b)
    const out = []
    for (let s = starts[0]; s <= starts[starts.length - 1]; s = fnNextPeriod(s, unit)) {
      const members = byPeriod.get(s)
      if (members) out.push({ key: label(s), value: fnAggregate(members, field, mode) })
      else if (fill) out.push({ key: label(s), value: 0 })
      if (out.length > MAX_FN_ITEMS) throw new Error('too many periods')
    }
    return out
  },
  Cumulative: ({ rows, field }) => {
    let total = 0
    return fnMapField(rows, field, rows.map((row) => (total += fnToNum(fnRead(row, field)) ?? 0)))
  },
  MovingAvg: ({ rows, field, window }) => {
    const w = Math.trunc(window)
    if (w < 1) throw new Error('invalid window')
    const values = rows.map((row) => fnToNum(fnRead(row, field)) ?? 0)
    const averages = values.map((_, i) => {
      const span = values.slice(Math.max(0, i - w + 1), i + 1)
      return span.reduce((a, b) => a + b, 0) / span.length
    })
    return fnMapField(rows, field, averages)
  },
  Change: ({ current, previous }) => (previous === 0 ? null : fnFinite(((current - previous) / Math.abs(previous)) * 100)),
  Histogram: ({ values: raw, bins, min, max }) => {
    const values = raw.filter((v) => typeof v === 'number' && Number.isFinite(v))
    const n = Math.trunc(bins)
    if (n < 1 || n > 500) throw new Error('invalid bins')
    const lo = min ?? (values.length ? Math.min(...values) : 0)
    let hi = max ?? (values.length ? Math.max(...values) : 1)
    if (hi <= lo) hi = lo + 1
    const width = (hi - lo) / n
    const decimals = Math.max(0, 1 - Math.floor(Math.log10(width)))
    const counts = new Array(n).fill(0)
    for (const v of values) {
      if (v < lo || v > hi) continue
      counts[Math.min(n - 1, Math.floor((v - lo) / width))] += 1
    }
    return counts.map((value, i) => {
      const start = lo + i * width
      return { key: String(Number(start.toFixed(decimals))), value, start, end: start + width }
    })
  },
  Stats: ({ values: raw }) => {
    const values = raw.filter((v) => typeof v === 'number' && Number.isFinite(v))
    const count = values.length
    if (!count) return { count: 0, min: 0, max: 0, mean: 0, median: 0, stdev: 0 }
    const sorted = [...values].sort((a, b) => a - b)
    const mean = values.reduce((a, b) => a + b, 0) / count
    const mid = Math.floor(count / 2)
    const median = count % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
    const stdev = Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / count)
    return { count, min: sorted[0], max: sorted[count - 1], mean, median, stdev }
  },
}

const runtimeFunctionsCache = new WeakMap()

function buildRuntimeFunctions(schema) {
  const fnSchemas = (schema && schema.functions) || getDefaultSchemaDoc().schema?.functions || {}
  if (runtimeFunctionsCache.has(fnSchemas)) return runtimeFunctionsCache.get(fnSchemas)
  const out = {}
  for (const [name, fnDef] of Object.entries(fnSchemas)) {
    const impl = RUNTIME_FUNCTION_IMPLS[name]
    if (impl) {
      out[name] = { ...fnDef, fn: impl }
    }
  }
  runtimeFunctionsCache.set(fnSchemas, out)
  return out
}

// ── Dynamic AST evaluation (P0-4) ─────────────────────────────────────────

function isAstLike(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && typeof v.k === 'string'
}

/**
 * Fallback literal extractor when dynamic evaluation fails for any reason:
 * strips unevaluated AST nodes to safe literal values where possible.
 */
function fallbackLiteral(value, depth = 0) {
  if (depth > 32 || value == null) return value
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => fallbackLiteral(v, depth + 1))
  if (isElementNode(value)) {
    const props = {}
    for (const [k, v] of Object.entries(value.props || {})) {
      props[k] = fallbackLiteral(v, depth + 1)
    }
    return { ...value, props }
  }
  if (isAstLike(value)) {
    if (value.k === 'Str' || value.k === 'Num' || value.k === 'Bool') return value.v
    if (value.k === 'Null') return null
    if (value.k === 'Arr' && Array.isArray(value.els)) return value.els.map((e) => fallbackLiteral(e, depth + 1))
    if (value.k === 'Obj' && Array.isArray(value.entries)) {
      return Object.fromEntries(value.entries.map(([k, v]) => [k, fallbackLiteral(v, depth + 1)]))
    }
    return null
  }
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] = fallbackLiteral(v, depth + 1)
  }
  return out
}

function evaluateParsedProgram(parsed, opts = {}) {
  if (!parsed || typeof parsed !== 'object') return null
  if (isElementNode(parsed)) return parsed
  const schema = opts.schema || getDefaultSchemaDoc().schema || {}
  const store = createStore()
  try {
    const defaults = (parsed.stateDeclarations && typeof parsed.stateDeclarations === 'object')
      ? parsed.stateDeclarations
      : {}
    store.initialize(defaults, {})
    const evalContext = {
      getState: (name) => store.get(name),
      resolveRef: () => null,
      functions: buildRuntimeFunctions(schema),
      actions: schema.actions || getDefaultSchemaDoc().schema?.actions || {},
    }
    const evalCtx = {
      ctx: evalContext,
      library: { components: {} },
      store,
      errors: [],
    }
    const evaluated = evaluateRoot(parsed, evalCtx)
    if (evaluated) return evaluated
    if (parsed.rootExpression) {
      const res = evaluate(parsed.rootExpression, evalContext, { library: { components: {} } })
      if (isElementNode(res)) return res
    }
    return parsed.root ? fallbackLiteral(parsed.root) : null
  } catch {
    return parsed.root ? fallbackLiteral(parsed.root) : null
  } finally {
    try {
      store.dispose()
    } catch {
      // ignore dispose error
    }
  }
}

function parseAndEvaluate(input, opts = {}) {
  if (!input) return null
  if (isElementNode(input)) return input
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) return null
    const fixed = normalizeOpenuiProgram(trimmed)
    const parser = opts.parser || getDefaultParser()
    let parsed
    try {
      parsed = parser.parse(fixed)
    } catch {
      return null
    }
    return evaluateParsedProgram(parsed, opts)
  }
  if (typeof input === 'object' && ('root' in input || 'rootExpression' in input)) {
    return evaluateParsedProgram(input, opts)
  }
  return null
}

// ── Text, URL, Image & formatting helpers ─────────────────────────────────

function clip(str, max) {
  if (typeof str !== 'string') return ''
  const limit = Math.floor(Number(max))
  if (!Number.isFinite(limit) || limit <= 0) return ''
  if (str.length <= limit) return str
  let end = limit <= 1 ? limit : limit - 1
  while (end > 0) {
    const last = str.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end -= 1
    else break
  }
  return limit <= 1 ? str.slice(0, end) : `${str.slice(0, end)}…`
}

function cleanWhitespace(str) {
  return String(str ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function parseSafeHttpsUrl(raw, maxLen = DEFAULT_MAX_ACTION_URL_CHARS) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > maxLen || !/^https:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username !== '' || parsed.password !== '') return null
    if (!parsed.hostname) return null
    return parsed.href.length <= maxLen ? parsed.href : null
  } catch {
    return null
  }
}

function extractHostname(rawUrl) {
  if (typeof rawUrl !== 'string') return ''
  try {
    const u = new URL(rawUrl.trim())
    return u.hostname.replace(/^www\./i, '')
  } catch {
    return ''
  }
}

function formatLinkText(label, url) {
  const cleanLabel = cleanWhitespace(stripHtmlKeepInlineMd(label || ''))
  const host = extractHostname(url)
  if (cleanLabel && host && !cleanLabel.toLowerCase().includes(host.toLowerCase())) {
    return `${cleanLabel} (${host})`
  }
  return cleanLabel || host || ''
}

function stripHtmlKeepInlineMd(raw) {
  if (raw == null) return ''
  let s = String(raw)
  // Convert markdown links `[label](url)` into plain `label (host)` with no raw clickable URL.
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gi, (_, lbl, href) => formatLinkText(lbl, href))
  // Strip <script> / <style> blocks completely.
  s = s.replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
  // Replace <br> and block endings with spaces/newlines.
  s = s.replace(/<\s*br\s*\/?>/gi, '\n')
  s = s.replace(/<\/\s*(p|div|li|h[1-6]|tr)\s*>/gi, '\n')
  // Strip HTML comments and remaining HTML tags.
  s = s.replace(/<!--[\s\S]*?-->/g, '')
  s = s.replace(/<\/?[a-zA-Z][^>]*>/g, '')
  // Decode minimal common HTML entities.
  s = s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
  return cleanWhitespace(s)
}

function sanitizeText(raw, maxLen = MAX_TEXT_CHARS) {
  return clip(stripHtmlKeepInlineMd(raw), maxLen)
}

function formatScalar(val) {
  if (val == null) return ''
  if (typeof val === 'string') return stripHtmlKeepInlineMd(val)
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : ''
  if (typeof val === 'boolean') return val ? 'true' : 'false'
  return ''
}

function formatTimerSeconds(sec) {
  const n = typeof sec === 'number' && Number.isFinite(sec) ? Math.max(0, Math.round(sec)) : 0
  const h = Math.floor(n / 3600)
  const m = Math.floor((n % 3600) / 60)
  const s = n % 60
  const two = (x) => String(x).padStart(2, '0')
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`
}

/** PNG / GIF / JPEG / WebP dimensions (matches dsh-Go plugin-kit view-check.js imageSize). */
function parseImageHeaderSize(b) {
  if (!Buffer.isBuffer(b) || b.length < 10) return null
  const u16be = (i) => (b[i] << 8) | b[i + 1]
  const u16le = (i) => b[i] | (b[i + 1] << 8)
  const u24le = (i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)
  const u32be = (i) => ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3])
  const at = (i, sig) => {
    const bytes = typeof sig === 'string' ? [...sig].map((c) => c.charCodeAt(0)) : sig
    if (i + bytes.length > b.length) return false
    return bytes.every((v, k) => b[i + k] === v)
  }
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    if (b.length < 24 || !at(12, 'IHDR')) return null
    return [u32be(16) | 0, u32be(20) | 0]
  }
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) {
    return [u16le(6), u16le(8)]
  }
  if (at(0, [0xff, 0xd8])) {
    let i = 2
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null
      const marker = b[i + 1]
      if (marker === 0xff) { i++; continue }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue }
      const length = u16be(i + 2)
      const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (sof) return [u16be(i + 7), u16be(i + 5)]
      if (length < 2) return null
      i += 2 + length
    }
    return null
  }
  if (at(0, 'RIFF') && at(8, 'WEBP') && b.length >= 30) {
    if (at(12, 'VP8 ')) {
      if (!at(23, [0x9d, 0x01, 0x2a])) return null
      return [u16le(26) & 0x3fff, u16le(28) & 0x3fff]
    }
    if (at(12, 'VP8L')) {
      if (b[20] !== 0x2f) return null
      const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
    }
    if (at(12, 'VP8X')) return [u24le(24) + 1, u24le(27) + 1]
  }
  return null
}

function isValidInlineDataImage(src) {
  if (typeof src !== 'string' || src.length > MAX_IMAGE_DATA_BYTES || !DATA_IMAGE_RE.test(src)) return false
  const body = src.slice(src.indexOf(',') + 1).replace(/\s/g, '')
  if (!body || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(body) || body.length % 4 === 1) return false
  try {
    const size = parseImageHeaderSize(Buffer.from(body, 'base64'))
    if (!size) return false
    const [w, h] = size
    return w > 0 && h > 0 && w <= MAX_IMAGE_SIDE && h <= MAX_IMAGE_SIDE && w * h <= MAX_IMAGE_PIXELS
  } catch {
    return false
  }
}

/** Flatten any OpenUI node / string / array into plain inline text. */
function flattenInlineText(value, depth = 0) {
  if (depth > 16 || value == null) return ''
  if (typeof value === 'string') return stripHtmlKeepInlineMd(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) {
    return value
      .map((item) => flattenInlineText(item, depth + 1))
      .filter((s) => s.length > 0)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
  }
  if (isElementNode(value)) {
    const p = value.props || {}
    switch (value.typeName) {
      case 'Title':
      case 'Text':
      case 'Caption':
      case 'Label':
      case 'Badge':
      case 'Markdown':
      case 'Quote':
      case 'SvgText':
        return flattenInlineText(p.text, depth + 1)
      case 'Link':
        return formatLinkText(p.text, p.url)
      case 'Math':
        return typeof p.tex === 'string' ? p.tex.trim() : ''
      case 'Code':
        return typeof p.code === 'string' ? clip(p.code.trim(), 120) : ''
      case 'Button':
      case 'IconButton':
        return stripHtmlKeepInlineMd(p.label || '')
      case 'ListItem':
        return [flattenInlineText(p.title, depth + 1), flattenInlineText(p.description, depth + 1)]
          .filter(Boolean)
          .join(' · ')
      case 'Image':
        return stripHtmlKeepInlineMd(p.alt || '')
      case 'Timer':
        return [stripHtmlKeepInlineMd(p.label || ''), formatTimerSeconds(p.seconds)].filter(Boolean).join(': ')
      case 'Popover':
        return flattenInlineText(p.trigger, depth + 1)
      case 'Icon':
      case 'Divider':
      case 'Spacer':
      case 'Circle':
      case 'Ellipse':
      case 'Rect':
      case 'Line':
      case 'Path':
      case 'Polyline':
      case 'Polygon':
      case 'G':
        return ''
      default:
        if (Array.isArray(p.children)) return flattenInlineText(p.children, depth + 1)
        if (p.text != null) return flattenInlineText(p.text, depth + 1)
        if (p.title != null) return flattenInlineText(p.title, depth + 1)
        if (p.label != null) return flattenInlineText(p.label, depth + 1)
        return ''
    }
  }
  return ''
}

function detectLang(rootNode, explicitLang) {
  if (explicitLang === 'zh' || explicitLang === 'en') return explicitLang
  const sample = flattenInlineText(rootNode)
  return CJK_RE.test(sample) ? 'zh' : 'en'
}

function resolveOptionLabel(value, options) {
  const strVal = formatScalar(value)
  if (!Array.isArray(options)) return strVal
  for (const opt of options) {
    if (typeof opt === 'string') {
      if (opt === strVal) return opt
    } else if (opt && typeof opt === 'object') {
      if (String(opt.value) === strVal) return stripHtmlKeepInlineMd(opt.label) || stripHtmlKeepInlineMd(opt.value)
    }
  }
  return strVal
}

// ── Action extraction (P0-4: evaluates dynamic AST before walking) ────────

function collectStepsFromActionProp(actionProp, depth = 0) {
  if (depth > 16 || !actionProp || typeof actionProp !== 'object') return []
  if (Array.isArray(actionProp)) return actionProp.flatMap((item) => collectStepsFromActionProp(item, depth + 1))
  if (Array.isArray(actionProp.steps)) return actionProp.steps.flatMap((step) => collectStepsFromActionProp(step, depth + 1))
  if (typeof actionProp.type === 'string') return [actionProp]
  return []
}

function normalizeActionEntry(entry, maxTextChars, maxUrlChars) {
  if (!entry || typeof entry !== 'object') return null
  const kind = entry.kind
  if (kind === 'insert' || kind === 'copy') {
    const text = clip(String(entry.text ?? '').trim(), maxTextChars)
    if (!text) return null
    const label = clip(String(entry.label ?? text).trim() || text, MAX_ACTION_LABEL_CHARS)
    return { kind, label, text }
  }
  if (kind === 'link') {
    const url = parseSafeHttpsUrl(entry.url, maxUrlChars)
    if (!url) return null
    const host = extractHostname(url)
    const label = clip(String(entry.label ?? host).trim() || host || 'Open link', MAX_ACTION_LABEL_CHARS)
    return { kind: 'link', label, url }
  }
  return null
}

/**
 * Extract interactive card actions from an OpenUI program string, ParseResult,
 * or evaluated ElementNode. Always evaluates dynamic expressions first when
 * given raw source or ParseResult.
 */
export function extractCardActions(parsedOrProgram, opts = {}) {
  const maxActions = Number.isInteger(opts.maxActions) && opts.maxActions > 0
    ? opts.maxActions
    : DEFAULT_MAX_ACTIONS_PER_SESSION
  const maxTextChars = Number.isInteger(opts.maxTextChars) && opts.maxTextChars > 0
    ? opts.maxTextChars
    : DEFAULT_MAX_ACTION_TEXT_CHARS
  const maxUrlChars = Number.isInteger(opts.maxUrlChars) && opts.maxUrlChars > 0
    ? opts.maxUrlChars
    : DEFAULT_MAX_ACTION_URL_CHARS

  const evaluatedRoot = parseAndEvaluate(parsedOrProgram, opts)
  if (!evaluatedRoot) return []

  const results = []
  const seen = new Set()

  const pushAction = (candidate) => {
    if (results.length >= maxActions) return
    const clean = normalizeActionEntry(candidate, maxTextChars, maxUrlChars)
    if (!clean) return
    const dedupKey = `${clean.kind}\0${clean.kind === 'link' ? clean.url : clean.text}`
    if (seen.has(dedupKey)) return
    seen.add(dedupKey)
    results.push({ id: `act_${results.length + 1}`, ...clean })
  }

  const walk = (node, depth) => {
    if (depth > 40 || node == null || results.length >= maxActions) return
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1)
      return
    }
    if (!isElementNode(node)) return
    const p = node.props || {}
    const typeName = node.typeName

    if (typeName === 'Link') {
      pushAction({
        kind: 'link',
        label: stripHtmlKeepInlineMd(p.text || '') || extractHostname(p.url),
        url: p.url,
      })
      return
    }

    if (typeName === 'Button' || typeName === 'IconButton' || typeName === 'Pressable') {
      if (p.disabled === true) return
      const baseLabel = typeName === 'Pressable'
        ? flattenInlineText(p.children)
        : stripHtmlKeepInlineMd(p.label || '')
      if (typeName === 'Button' && p.action == null) {
        if (baseLabel) {
          pushAction({ kind: 'insert', label: baseLabel, text: baseLabel })
        }
      } else {
        const steps = collectStepsFromActionProp(p.action)
        for (const step of steps) {
          if (!step || typeof step !== 'object') continue
          if (step.type === 'continue_conversation') {
            const text = String(step.message ?? step.context ?? '').trim()
            const label = baseLabel || String(step.context ?? '').trim() || text
            pushAction({ kind: 'insert', label, text })
          } else if (step.type === 'open_url') {
            const url = step.url
            pushAction({ kind: 'link', label: baseLabel || extractHostname(url), url })
          } else if (
            (step.type === 'custom_action' && step.name === 'CopyToClipboard') ||
            step.type === 'CopyToClipboard'
          ) {
            const text = String(step.params?.text ?? '').trim()
            pushAction({ kind: 'copy', label: baseLabel || 'Copy', text })
          }
        }
      }
      if (Array.isArray(p.children)) walk(p.children, depth + 1)
      return
    }

    // Recurse into any structural children/slots (Col, Row, Card, Form, Popover, Table cells, Text arrays, Flashcard, List, etc.)
    if (Array.isArray(p.children)) walk(p.children, depth + 1)
    if (Array.isArray(p.items)) walk(p.items, depth + 1)
    if (Array.isArray(p.text)) walk(p.text, depth + 1)
    if (Array.isArray(p.rows)) walk(p.rows, depth + 1)
    if (p.front != null && typeof p.front === 'object') walk(p.front, depth + 1)
    if (p.back != null && typeof p.back === 'object') walk(p.back, depth + 1)
    if (p.trigger != null && typeof p.trigger === 'object') walk(p.trigger, depth + 1)
    if (p.content != null && typeof p.content === 'object') walk(p.content, depth + 1)
  }

  walk(evaluatedRoot, 0)
  return results
}

function stripInlineMarkdown(text) {
  return String(text || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Extract a concise human-readable card title from an OpenUI program string,
 * ParseResult, or evaluated ElementNode.
 */
export function extractCardTitle(parsedOrProgram, opts = {}) {
  try {
    const evaluatedRoot = parseAndEvaluate(parsedOrProgram, opts)
    if (!evaluatedRoot) return ''
    const MAX_DEPTH = 24
    const childContainers = (node) => {
      const p = node.props || {}
      const out = []
      if (p.children != null) out.push(p.children)
      if (p.items != null) out.push(p.items)
      if (p.content != null) out.push(p.content)
      if (p.front != null) out.push(p.front)
      return out
    }
    const findExplicitHeading = (node, depth = 0) => {
      if (depth > MAX_DEPTH || !node) return ''
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findExplicitHeading(item, depth)
          if (hit) return hit
        }
        return ''
      }
      if (!isElementNode(node)) return ''
      if (node.typeName === 'Title' || node.typeName === 'CardHeader' || node.typeName === 'Heading') {
        const text = stripInlineMarkdown(
          flattenInlineText(node.props?.title ?? node.props?.text ?? node.props?.children),
        )
        if (text) return clip(text, MAX_TITLE_CHARS)
      }
      for (const next of childContainers(node)) {
        const hit = findExplicitHeading(next, depth + 1)
        if (hit) return hit
      }
      return ''
    }
    const explicit = findExplicitHeading(evaluatedRoot)
    if (explicit) return explicit
    const findFallbackTitleProp = (node, depth = 0) => {
      if (depth > MAX_DEPTH || !node) return ''
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findFallbackTitleProp(item, depth)
          if (hit) return hit
        }
        return ''
      }
      if (!isElementNode(node)) return ''
      if (node.typeName !== 'ListItem' && node.typeName !== 'Table' && node.props?.title) {
        const text = stripInlineMarkdown(flattenInlineText(node.props.title))
        if (text) return clip(text, MAX_TITLE_CHARS)
      }
      for (const next of childContainers(node)) {
        const hit = findFallbackTitleProp(next, depth + 1)
        if (hit) return hit
      }
      return ''
    }
    return findFallbackTitleProp(evaluatedRoot)
  } catch {
    return ''
  }
}

// ── Bounded per-session card action hub (Seam 2 registry wrapper) ─────────

export function createCardActionHub(opts = {}) {
  return createCardRegistry({
    maxSessions: Number.isInteger(opts.maxSessions) && opts.maxSessions > 0 ? opts.maxSessions : DEFAULT_MAX_SESSIONS,
    maxCardsPerSession: Number.isInteger(opts.maxCardsPerSession) && opts.maxCardsPerSession > 0
      ? opts.maxCardsPerSession
      : 8,
    maxActionsPerSession: Number.isInteger(opts.maxActionsPerSession) && opts.maxActionsPerSession > 0
      ? opts.maxActionsPerSession
      : DEFAULT_MAX_ACTIONS_PER_SESSION,
    maxTextChars: Number.isInteger(opts.maxTextChars) && opts.maxTextChars > 0
      ? opts.maxTextChars
      : DEFAULT_MAX_ACTION_TEXT_CHARS,
    maxUrlChars: Number.isInteger(opts.maxUrlChars) && opts.maxUrlChars > 0
      ? opts.maxUrlChars
      : DEFAULT_MAX_ACTION_URL_CHARS,
    normalizeAction: normalizeActionEntry,
  })
}

// ── OpenUI -> dsh-Go v2 node transpilation (all 52 schema components) ─────

const INPUT_COMPONENT_TYPES = new Set([
  'Input', 'TextArea', 'Select', 'SegmentedControl', 'Slider', 'Checkbox', 'RadioGroup', 'DatePicker',
])

const SKIPPED_DECORATIVE_TYPES = new Set([
  'Circle', 'Ellipse', 'Rect', 'Line', 'Path', 'Polyline', 'Polygon', 'G', 'SvgText', 'Icon',
])

function normalizeSlotNodes(slot) {
  if (slot == null) return []
  return Array.isArray(slot) ? slot : [slot]
}

function mapBadgeTone(color) {
  switch (color) {
    case 'success': return 'good'
    case 'warning': return 'warn'
    case 'danger': return 'bad'
    case 'info': return 'info'
    default: return 'muted'
  }
}

function mapSpacingToken(px) {
  if (typeof px !== 'number' || !Number.isFinite(px)) return undefined
  if (px <= 1) return 'S'
  if (px <= 3) return 'M'
  return 'L'
}

function extractInputSummaryPair(el, isZh) {
  const p = el.props || {}
  switch (el.typeName) {
    case 'Input':
    case 'TextArea': {
      const label = clip(
        stripHtmlKeepInlineMd(p.label) || stripHtmlKeepInlineMd(p.placeholder) || (isZh ? '输入项' : 'Field'),
        MAX_LABEL_CHARS,
      )
      const val = clip(formatScalar(p.value) || stripHtmlKeepInlineMd(p.placeholder || '') || '—', MAX_LABEL_CHARS)
      return [label, val]
    }
    case 'Select':
    case 'SegmentedControl':
    case 'RadioGroup': {
      const label = clip(stripHtmlKeepInlineMd(p.label) || (isZh ? '选项' : 'Selection'), MAX_LABEL_CHARS)
      const val = clip(resolveOptionLabel(p.value, p.options) || stripHtmlKeepInlineMd(p.placeholder || '') || '—', MAX_LABEL_CHARS)
      return [label, val]
    }
    case 'Slider': {
      const label = clip(stripHtmlKeepInlineMd(p.label) || (isZh ? '数值' : 'Value'), MAX_LABEL_CHARS)
      const num = typeof p.value === 'number' && Number.isFinite(p.value) ? String(p.value) : formatScalar(p.value)
      const unit = typeof p.unit === 'string' ? p.unit.trim() : ''
      return [label, clip(num ? `${num}${unit}` : '—', MAX_LABEL_CHARS)]
    }
    case 'Checkbox': {
      const label = clip(stripHtmlKeepInlineMd(p.label) || (isZh ? '选项' : 'Item'), MAX_LABEL_CHARS)
      const checked = Boolean(p.checked)
      return [label, checked ? (isZh ? '已选' : 'Checked') : (isZh ? '未选' : 'Unchecked')]
    }
    case 'DatePicker': {
      const label = clip(stripHtmlKeepInlineMd(p.label) || (isZh ? '日期' : 'Date'), MAX_LABEL_CHARS)
      const val = clip(formatScalar(p.value) || '—', MAX_LABEL_CHARS)
      return [label, val]
    }
    default:
      return null
  }
}

function transpileListItem(rawItem) {
  if (typeof rawItem === 'string') {
    const title = clip(stripHtmlKeepInlineMd(rawItem), MAX_LABEL_CHARS)
    return title ? { title } : null
  }
  if (isElementNode(rawItem) && rawItem.typeName === 'ListItem') {
    const p = rawItem.props || {}
    const title = clip(stripHtmlKeepInlineMd(p.title || ''), MAX_LABEL_CHARS)
    if (!title) return null
    const subParts = []
    if (p.description) subParts.push(stripHtmlKeepInlineMd(p.description))
    if (Array.isArray(p.children) && p.children.length > 0) {
      const childText = flattenInlineText(p.children)
      if (childText) subParts.push(childText)
    }
    const subtitle = clip(subParts.filter(Boolean).join(' · '), MAX_LABEL_CHARS)
    const marker = typeof p.marker === 'string' ? clip(stripHtmlKeepInlineMd(p.marker), 32) : ''
    const out = { title }
    if (subtitle) out.subtitle = subtitle
    if (marker) out.trailing = marker
    return out
  }
  if (rawItem && typeof rawItem === 'object') {
    const title = clip(stripHtmlKeepInlineMd(rawItem.title) || stripHtmlKeepInlineMd(rawItem.label), MAX_LABEL_CHARS)
    if (!title) return null
    const out = { title }
    if (rawItem.description) {
      const subtitle = clip(stripHtmlKeepInlineMd(rawItem.description), MAX_LABEL_CHARS)
      if (subtitle) out.subtitle = subtitle
    }
    return out
  }
  return null
}

function transpileTable(props) {
  const rawCols = Array.isArray(props.columns) ? props.columns : []
  const rawRows = Array.isArray(props.rows) ? props.rows : []
  if (rawCols.length === 0 || rawRows.length === 0) return null

  const colCount = Math.min(rawCols.length, MAX_TABLE_COLS)
  const columns = []
  for (let i = 0; i < colCount; i++) {
    const label = clip(flattenInlineText(rawCols[i]) || `Col ${i + 1}`, MAX_LABEL_CHARS)
    columns.push(label)
  }

  const rows = []
  for (let r = 0; r < rawRows.length && rows.length < MAX_TABLE_ROWS; r++) {
    const row = rawRows[r]
    if (!Array.isArray(row)) continue
    const cells = []
    for (let c = 0; c < colCount; c++) {
      const cell = row[c]
      if (cell == null) cells.push(null)
      else if (typeof cell === 'number') cells.push(Number.isFinite(cell) ? cell : null)
      else if (typeof cell === 'boolean') cells.push(cell)
      else cells.push(clip(flattenInlineText(cell), MAX_LABEL_CHARS))
    }
    rows.push(cells)
  }

  if (rows.length === 0) return null
  return { type: 'table', columns, rows }
}

function transpileChart(props) {
  const rawData = Array.isArray(props.data) ? props.data : []
  if (rawData.length === 0) return null
  const validRows = rawData.filter((r) => r && typeof r === 'object' && !Array.isArray(r)).slice(0, MAX_CHART_POINTS)
  if (validRows.length === 0) return null

  const rawType = String(props.type || 'bar').toLowerCase()
  const kind = rawType === 'pie' || rawType === 'donut'
    ? 'donut'
    : rawType === 'line' || rawType === 'area' || rawType === 'scatter'
      ? 'line'
      : rawType === 'hbar'
        ? 'hbar'
        : 'bar'

  const sampleKeys = Object.keys(validRows[0])
  if (sampleKeys.length === 0) return null

  let xKey = typeof props.x === 'string' && props.x ? props.x : null
  if (!xKey) {
    xKey = sampleKeys.find((k) => typeof validRows[0][k] === 'string') || sampleKeys[0]
  }

  const maxSeries = kind === 'donut' ? 1 : MAX_CHART_SERIES
  let seriesKeys = Array.isArray(props.series)
    ? props.series.filter((k) => typeof k === 'string' && k.length > 0)
    : sampleKeys.filter((k) => k !== xKey && validRows.some((row) => fnToNum(row[k]) !== null))
  if (seriesKeys.length === 0) {
    seriesKeys = sampleKeys.filter((k) => k !== xKey)
  }
  seriesKeys = seriesKeys.slice(0, maxSeries)
  if (seriesKeys.length === 0) return null

  const categories = validRows.map((row, idx) => {
    const v = row[xKey]
    const s = v == null ? '' : String(v).trim()
    return clip(s || `#${idx + 1}`, MAX_LABEL_CHARS)
  })

  const series = []
  let hasAnyFinite = false
  for (const key of seriesKeys) {
    const values = validRows.map((row) => {
      const n = fnToNum(row[key])
      if (n !== null && Number.isFinite(n)) {
        hasAnyFinite = true
        return n
      }
      return null
    })
    series.push({ name: clip(key, MAX_LABEL_CHARS), values })
  }

  if (!hasAnyFinite) return null

  const out = { type: 'chart', kind, categories, series }
  if (props.format === 'percent') out.unit = '%'
  else if (props.format === 'currency') out.unit = typeof props.currency === 'string' && props.currency.trim() ? clip(props.currency.trim(), 12) : 'USD'
  return out
}

function buildFlashcardSection(el, idx, isZh) {
  const p = el.props || {}
  const front = clip(flattenInlineText(p.front) || (isZh ? `卡片 ${idx + 1}` : `Card ${idx + 1}`), MAX_LABEL_CHARS)
  const backParts = []
  const backText = flattenInlineText(p.back)
  if (backText) backParts.push(backText)
  const hintText = p.hint ? stripHtmlKeepInlineMd(p.hint) : ''
  if (hintText) backParts.push(`${isZh ? '提示' : 'Hint'}: ${hintText}`)
  const body = clip(backParts.join('\n') || '—', MAX_TEXT_CHARS)
  return { label: front, children: [{ type: 'text', text: body }] }
}

/**
 * Transpile a list of child OpenUI elements, grouping adjacent read-only inputs
 * into a single `keyValue` node and adjacent `Flashcard`s into a single `accordion`.
 */
function transpileChildList(rawChildren, state, depth) {
  if (!Array.isArray(rawChildren)) return []
  const out = []
  let pendingKv = []
  let pendingFlashcards = []

  const flushKv = () => {
    if (pendingKv.length === 0) return
    out.push({ type: 'keyValue', items: pendingKv.slice(0, MAX_KV_ITEMS) })
    pendingKv = []
  }

  const flushFlashcards = () => {
    if (pendingFlashcards.length === 0) return
    const items = pendingFlashcards.slice(0, MAX_SECTIONS)
    if (depth + 2 <= TARGET_MAX_DEPTH) {
      out.push({ type: 'accordion', items })
    } else {
      // Depth guard: flatten flashcards to compact keyValue when deep.
      out.push({
        type: 'keyValue',
        items: items.map((s) => [s.label, s.children[0]?.text || '—']),
      })
    }
    pendingFlashcards = []
  }

  for (const child of rawChildren) {
    if (child == null) continue
    if (typeof child === 'string' || typeof child === 'number') {
      flushKv()
      flushFlashcards()
      const t = sanitizeText(String(child))
      if (t) out.push({ type: 'text', text: t })
      continue
    }
    if (Array.isArray(child)) {
      const nested = transpileChildList(child, state, depth)
      if (nested.length > 0) {
        flushKv()
        flushFlashcards()
        out.push(...nested)
      }
      continue
    }
    if (!isElementNode(child)) continue

    if (INPUT_COMPONENT_TYPES.has(child.typeName)) {
      flushFlashcards()
      const pair = extractInputSummaryPair(child, state.isZh)
      if (pair) pendingKv.push(pair)
      continue
    }

    if (child.typeName === 'Flashcard') {
      flushKv()
      pendingFlashcards.push(buildFlashcardSection(child, pendingFlashcards.length, state.isZh))
      continue
    }

    if (child.typeName === 'Form' || child.typeName === 'Pressable') {
      const unwrapped = transpileChildList(child.props?.children, state, depth)
      if (unwrapped.length > 0) {
        flushKv()
        flushFlashcards()
        out.push(...unwrapped)
      }
      continue
    }

    if (child.typeName === 'Popover') {
      const unwrapped = transpileChildList(normalizeSlotNodes(child.props?.trigger), state, depth)
      if (unwrapped.length > 0) {
        flushKv()
        flushFlashcards()
        out.push(...unwrapped)
      }
      continue
    }

    flushKv()
    flushFlashcards()
    const mapped = transpileElement(child, state, depth)
    if (Array.isArray(mapped)) out.push(...mapped)
    else if (mapped) out.push(mapped)
  }

  flushKv()
  flushFlashcards()
  return out
}

function transpileElement(el, state, depth) {
  if (!isElementNode(el)) return null
  const p = el.props || {}
  const isZh = state.isZh

  if (SKIPPED_DECORATIVE_TYPES.has(el.typeName)) return null

  switch (el.typeName) {
    // ── Containers ───────────────────────────────────────────────────────
    case 'Col': {
      const children = transpileChildList(p.children, state, depth + 1)
      if (children.length === 0) return null
      if (depth >= TARGET_MAX_DEPTH - 1) return children
      const style = {}
      const gap = mapSpacingToken(p.gap)
      if (gap) style.gap = gap
      if (p.align === 'start' || p.align === 'center' || p.align === 'end') style.align = p.align
      return Object.keys(style).length > 0 ? { type: 'stack', style, children } : { type: 'stack', children }
    }

    case 'Row': {
      const children = transpileChildList(p.children, state, depth + 1)
      if (children.length === 0) return null
      if (depth >= TARGET_MAX_DEPTH - 1) return children
      const style = {}
      const gap = mapSpacingToken(p.gap)
      if (gap) style.gap = gap
      if (p.align === 'start' || p.align === 'center' || p.align === 'end') style.align = p.align
      return Object.keys(style).length > 0 ? { type: 'row', style, children } : { type: 'row', children }
    }

    case 'Grid': {
      const children = transpileChildList(p.children, state, depth + 1)
      if (children.length === 0) return null
      if (depth >= TARGET_MAX_DEPTH - 1) return children
      const cols = typeof p.columns === 'number' && Number.isFinite(p.columns)
        ? Math.max(1, Math.min(4, Math.round(p.columns)))
        : 2
      return { type: 'grid', columns: cols, children }
    }

    case 'Card': {
      const children = transpileChildList(p.children, state, depth + 1)
      if (children.length === 0) return null
      if (depth >= TARGET_MAX_DEPTH - 1) return children
      const cardStyle = p.variant === 'soft' ? 'surface' : 'outlined'
      return { type: 'stack', style: { card: cardStyle, padding: 'M' }, children }
    }

    case 'Box': {
      const children = transpileChildList(p.children, state, depth + 1)
      if (children.length === 0) return null
      if (depth >= TARGET_MAX_DEPTH - 1) return children
      const type = p.direction === 'row' ? 'row' : 'stack'
      const style = { card: 'outlined', padding: 'M' }
      const gap = mapSpacingToken(p.gap)
      if (gap) style.gap = gap
      return { type, style, children }
    }

    case 'Carousel': {
      const rawItems = Array.isArray(p.children) ? p.children.slice(0, MAX_SECTIONS) : []
      if (rawItems.length === 0) return null
      // Each carousel item counts as +1 node and +1 depth, so children sit at depth + 2.
      if (depth + 2 > TARGET_MAX_DEPTH) {
        return transpileChildList(rawItems, state, depth)
      }
      const items = []
      for (let i = 0; i < rawItems.length; i++) {
        const child = rawItems[i]
        const label = clip(flattenInlineText(child) || (isZh ? `第 ${i + 1} 项` : `Item ${i + 1}`), 40)
        const mapped = transpileChildList([child], state, depth + 2)
        if (mapped.length > 0) {
          items.push({ label, children: mapped.slice(0, TARGET_MAX_CHILDREN) })
        }
      }
      if (items.length === 0) return null
      return { type: 'carousel', items }
    }

    case 'Divider':
      return { type: 'divider' }

    case 'Spacer':
      return { type: 'spacer', size: 'M' }

    case 'Form':
    case 'Pressable':
      return transpileChildList(p.children, state, depth)

    case 'Popover':
      return transpileChildList(normalizeSlotNodes(p.trigger), state, depth)

    // ── Text & Editorial ─────────────────────────────────────────────────
    case 'Title': {
      const text = sanitizeText(p.text, MAX_TEXT_CHARS)
      if (!text) return null
      if (!state.title) state.title = clip(text, MAX_TITLE_CHARS)
      return { type: 'text', text, style: { size: 'title', weight: 'semibold' } }
    }

    case 'Text': {
      const rawText = Array.isArray(p.text) ? flattenInlineText(p.text) : p.text
      const text = sanitizeText(rawText, MAX_TEXT_CHARS)
      if (!text) return null
      const out = { type: 'text', text }
      if (p.color === 'muted' || p.color === 'faint') out.tone = 'muted'
      const style = {}
      if (p.weight === 'medium' || p.weight === 'semibold') style.weight = p.weight
      if (p.italic === true) style.italic = true
      if (p.lineThrough === true) style.strike = true
      if (typeof p.maxLines === 'number' && Number.isInteger(p.maxLines) && p.maxLines >= 1 && p.maxLines <= 20) {
        style.maxLines = p.maxLines
      }
      if (Object.keys(style).length > 0) out.style = style
      return out
    }

    case 'Markdown': {
      const text = sanitizeText(p.text, MAX_TEXT_CHARS)
      if (!text) return null
      return { type: 'text', text }
    }

    case 'Caption': {
      const text = sanitizeText(p.text, MAX_TEXT_CHARS)
      if (!text) return null
      return { type: 'text', text, tone: 'muted', style: { size: 'caption' } }
    }

    case 'Label': {
      const text = sanitizeText(p.text, MAX_TEXT_CHARS)
      if (!text) return null
      return { type: 'text', text, style: { size: 'caption', weight: 'medium' } }
    }

    case 'Badge': {
      const text = clip(stripHtmlKeepInlineMd(p.text || ''), MAX_LABEL_CHARS)
      if (!text) return null
      return { type: 'badge', text, tone: mapBadgeTone(p.color) }
    }

    case 'Link': {
      const text = clip(formatLinkText(p.text, p.url), MAX_TEXT_CHARS)
      if (!text) return null
      return { type: 'text', text, tone: 'muted' }
    }

    case 'Quote': {
      const body = stripHtmlKeepInlineMd(p.text || '')
      if (!body) return null
      const cite = p.cite ? stripHtmlKeepInlineMd(p.cite) : ''
      const text = clip(cite ? `${body} — ${cite}` : body, MAX_TEXT_CHARS)
      return { type: 'callout', text, tone: 'info' }
    }

    case 'Celebration': {
      if (p.when === false) return null
      return { type: 'callout', text: isZh ? '已完成目标' : 'Goal completed', tone: 'good' }
    }

    case 'Code': {
      if (typeof p.code !== 'string' || !p.code.trim()) return null
      const code = clip(p.code, MAX_CODE_CHARS)
      if (!code.trim()) return null
      const out = { type: 'codeBlock', code }
      if (typeof p.language === 'string' && p.language.trim()) {
        out.language = clip(p.language.trim(), 32)
      }
      return out
    }

    case 'Math': {
      const tex = typeof p.tex === 'string' ? clip(p.tex.trim(), MAX_CODE_CHARS) : ''
      if (!tex) return null
      if (p.inline === true) {
        return { type: 'text', text: tex, style: { size: 'mono' } }
      }
      return { type: 'codeBlock', code: tex, language: 'tex' }
    }

    // ── Data & Play ──────────────────────────────────────────────────────
    case 'List': {
      const rawItems = Array.isArray(p.items) ? p.items : []
      const items = []
      for (const rawItem of rawItems) {
        if (items.length >= MAX_LIST_ITEMS) break
        const mapped = transpileListItem(rawItem)
        if (mapped) items.push(mapped)
      }
      if (items.length === 0) return null
      return { type: 'list', items }
    }

    case 'ListItem': {
      const mapped = transpileListItem(el)
      return mapped ? { type: 'list', items: [mapped] } : null
    }

    case 'Table':
      return transpileTable(p)

    case 'Chart':
      return transpileChart(p)

    case 'Flashcard': {
      const section = buildFlashcardSection(el, 0, isZh)
      if (depth + 2 <= TARGET_MAX_DEPTH) {
        return { type: 'accordion', items: [section] }
      }
      return { type: 'keyValue', items: [[section.label, section.children[0]?.text || '—']] }
    }

    case 'Timer': {
      const label = clip(stripHtmlKeepInlineMd(p.label || '') || (isZh ? '计时' : 'Timer'), MAX_LABEL_CHARS)
      return { type: 'metric', label, value: formatTimerSeconds(p.seconds) }
    }

    // ── Read-only Inputs (standalone fallback) ───────────────────────────
    case 'Input':
    case 'TextArea':
    case 'Select':
    case 'SegmentedControl':
    case 'Slider':
    case 'Checkbox':
    case 'RadioGroup':
    case 'DatePicker': {
      const pair = extractInputSummaryPair(el, isZh)
      return pair ? { type: 'keyValue', items: [pair] } : null
    }

    // ── Buttons (NEVER emit actions in tool card) ────────────────────────
    case 'Button':
    case 'IconButton':
      return null

    // ── Media & Unsupported ──────────────────────────────────────────────
    case 'Image': {
      const src = typeof p.src === 'string' ? p.src.trim() : ''
      const alt = clip(stripHtmlKeepInlineMd(p.alt || ''), MAX_LABEL_CHARS)
      if (isValidInlineDataImage(src)) {
        const out = { type: 'image', src }
        if (alt) out.alt = alt
        if (typeof p.aspectRatio === 'number' && Number.isFinite(p.aspectRatio)) {
          out.aspect = Math.max(0.25, Math.min(4, p.aspectRatio))
        }
        return out
      }
      if (alt) return { type: 'text', text: alt, tone: 'muted' }
      return null
    }

    case 'Svg': {
      const labels = []
      const collectSvgText = (n, d) => {
        if (d > 10 || !n || labels.length >= 6) return
        if (Array.isArray(n)) { n.forEach((x) => collectSvgText(x, d + 1)); return }
        if (isElementNode(n)) {
          if (n.typeName === 'SvgText' && n.props?.text) {
            const t = stripHtmlKeepInlineMd(n.props.text)
            if (t) labels.push(t)
          }
          if (Array.isArray(n.props?.children)) collectSvgText(n.props.children, d + 1)
        }
      }
      collectSvgText(p.children, 0)
      const notice = isZh ? '图示内容可在桌面端查看' : 'Diagram content is available on desktop'
      const detail = labels.join(' · ')
      const text = clip(
        labels.length > 0
          ? (isZh ? `${notice}（${detail}）` : `${notice} (${detail})`)
          : notice,
        MAX_TEXT_CHARS,
      )
      return { type: 'callout', text, tone: 'info' }
    }

    case 'HtmlView': {
      const title = p.title ? stripHtmlKeepInlineMd(p.title) : ''
      const notice = isZh ? '互动内容可在桌面端查看' : 'Interactive view is available on desktop'
      const text = clip(title ? `${title} · ${notice}` : notice, MAX_TEXT_CHARS)
      return { type: 'callout', text, tone: 'info' }
    }

    case 'YouTube': {
      const title = p.title ? stripHtmlKeepInlineMd(p.title) : ''
      const text = clip(
        title ? `${isZh ? '视频' : 'Video'}: ${title}` : (isZh ? '视频内容可在桌面端查看' : 'Video content is available on desktop'),
        MAX_TEXT_CHARS,
      )
      return { type: 'text', text, tone: 'muted' }
    }

    default: {
      if (Array.isArray(p.children)) return transpileChildList(p.children, state, depth)
      const t = flattenInlineText(el)
      return t ? { type: 'text', text: clip(t, MAX_TEXT_CHARS) } : null
    }
  }
}

const LAYOUT_ONLY_TYPES = new Set(['spacer', 'divider'])

function dropLeadingLayoutOnly(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return []
  let idx = 0
  while (idx < nodes.length && LAYOUT_ONLY_TYPES.has(nodes[idx]?.type)) {
    idx += 1
  }
  return idx > 0 ? nodes.slice(idx) : nodes
}

function isTitleHeadingNode(node) {
  return (
    Boolean(node) &&
    node.type === 'text' &&
    node.style?.size === 'title' &&
    node.style?.weight === 'semibold'
  )
}

function isDuplicateTitleNode(node, title) {
  return isTitleHeadingNode(node) && node.text === title
}

function hasTitleHeading(node, depth = 0) {
  if (depth > 4 || !node || typeof node !== 'object') return false
  if (isTitleHeadingNode(node)) return true
  if (Array.isArray(node.children)) {
    return node.children.some((c) => hasTitleHeading(c, depth + 1))
  }
  return false
}

function startsWithTitleHeading(node, depth = 0) {
  if (depth > 4 || !node || typeof node !== 'object') return false
  if (isTitleHeadingNode(node)) return true
  if ((node.type === 'stack' || node.type === 'row') && Array.isArray(node.children)) {
    const first = node.children.find((c) => !LAYOUT_ONLY_TYPES.has(c?.type))
    return first ? startsWithTitleHeading(first, depth + 1) : false
  }
  return false
}

function isHeaderCompanionNode(node) {
  return (
    Boolean(node) &&
    (node.type === 'badge' ||
      (node.type === 'text' && (node.style?.size === 'caption' || node.tone === 'muted')))
  )
}

/**
 * Strip a leading inner `Title` heading that duplicates the outer tool card `view.title`.
 * Preserves peer headings inside multi-card stacks, peer titled section stacks/rows,
 * multi-column rows, grids, carousels, and other section containers so layouts never
 * become asymmetric.
 */
function stripLeadingDuplicateTitle(nodes, title) {
  if (!Array.isArray(nodes) || nodes.length === 0 || !title) {
    return { nodes: Array.isArray(nodes) ? nodes : [], removed: false }
  }
  let firstIdx = 0
  while (firstIdx < nodes.length && LAYOUT_ONLY_TYPES.has(nodes[firstIdx]?.type)) {
    firstIdx += 1
  }
  if (firstIdx >= nodes.length) {
    return { nodes, removed: false }
  }
  const prefix = firstIdx > 0 ? nodes.slice(0, firstIdx) : []
  const first = nodes[firstIdx]
  const rest = nodes.slice(firstIdx + 1)

  if (isDuplicateTitleNode(first, title)) {
    return { nodes: dropLeadingLayoutOnly(rest), removed: true }
  }
  if (first && first.type === 'stack' && Array.isArray(first.children)) {
    const isCardContainer = Boolean(first.style?.card)
    const hasTitledSiblingCard =
      isCardContainer && rest.some((sib) => Boolean(sib?.style?.card) && hasTitleHeading(sib))
    const hasPeerTitledStack =
      !isCardContainer &&
      rest.some((sib) => sib?.type === 'stack' && !sib.style?.card && startsWithTitleHeading(sib))
    if (!hasTitledSiblingCard && !hasPeerTitledStack) {
      const inner = stripLeadingDuplicateTitle(first.children, title)
      if (inner.removed) {
        const cleanedInner = dropLeadingLayoutOnly(inner.nodes)
        const nextNodes = cleanedInner.length > 0
          ? [...prefix, { ...first, children: cleanedInner }, ...rest]
          : dropLeadingLayoutOnly(rest)
        return { nodes: nextNodes, removed: true }
      }
    }
  }
  if (first && first.type === 'row' && Array.isArray(first.children)) {
    const isCardContainer = Boolean(first.style?.card)
    const hasTitledSiblingCard =
      isCardContainer && rest.some((sib) => Boolean(sib?.style?.card) && hasTitleHeading(sib))
    const hasPeerTitledRow =
      !isCardContainer &&
      rest.some((sib) => sib?.type === 'row' && !sib.style?.card && startsWithTitleHeading(sib))
    const nonLayout = first.children.filter((c) => !LAYOUT_ONLY_TYPES.has(c?.type))
    const rowFirst = nonLayout[0]
    const rowSiblings = nonLayout.slice(1)
    const isMultiColumnRow =
      rowSiblings.length > 0 &&
      (Boolean(rowFirst?.style?.card) || !rowSiblings.every(isHeaderCompanionNode))
    if (!hasTitledSiblingCard && !hasPeerTitledRow && !isMultiColumnRow) {
      const inner = stripLeadingDuplicateTitle(first.children, title)
      if (inner.removed) {
        const cleanedInner = dropLeadingLayoutOnly(inner.nodes)
        const nextNodes = cleanedInner.length > 0
          ? [...prefix, { ...first, children: cleanedInner }, ...rest]
          : dropLeadingLayoutOnly(rest)
        return { nodes: nextNodes, removed: true }
      }
    }
  }
  return { nodes, removed: false }
}

/** Simplify redundant plain single-child stack wrappers and drop spacer/divider-only containers. */
function simplifyViewNode(node, isRoot = false) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node.children)) {
    const nextChildren = []
    for (const c of node.children) {
      const s = simplifyViewNode(c, false)
      if (!s) continue
      // Unwrap plain unstyled nested stacks into a parent stack.
      if (node.type === 'stack' && s.type === 'stack' && !s.style && Array.isArray(s.children)) {
        nextChildren.push(...s.children)
      } else {
        nextChildren.push(s)
      }
    }
    if (nextChildren.length === 0) return null
    if (
      (node.type === 'row' || node.type === 'stack') &&
      nextChildren.every((c) => LAYOUT_ONLY_TYPES.has(c.type))
    ) {
      return null
    }
    node = { ...node, children: nextChildren }
    if (!isRoot && node.type === 'stack' && !node.style && node.children.length === 1) {
      return node.children[0]
    }
  }
  if (['tabs', 'accordion', 'carousel', 'timeline'].includes(node.type) && Array.isArray(node.items)) {
    const nextItems = []
    for (const item of node.items) {
      if (!item || typeof item !== 'object' || typeof item.label !== 'string' || !item.label.trim()) continue
      const kids = Array.isArray(item.children)
        ? item.children.map((c) => simplifyViewNode(c, false)).filter(Boolean)
        : []
      if (kids.length > 0 && !kids.every((c) => LAYOUT_ONLY_TYPES.has(c.type))) {
        nextItems.push({ label: clip(item.label.trim(), MAX_LABEL_CHARS), children: kids })
      }
    }
    if (nextItems.length === 0) return null
    node = { ...node, items: nextItems }
  }
  return node
}

// ── Tree budget measurement & 3-pass progressive trimmer ──────────────────

const SECTION_TYPES = new Set(['tabs', 'accordion', 'carousel', 'timeline'])

function measureViewTree(view) {
  let nodes = 0
  let maxDepth = 0
  let maxChildren = 0

  const walk = (n, depth) => {
    if (!n || typeof n !== 'object') return
    nodes += 1
    if (depth > maxDepth) maxDepth = depth
    if (SECTION_TYPES.has(n.type) && Array.isArray(n.items)) {
      for (const item of n.items) {
        // Count every section header as +1 node and +1 depth (per controls-check.js:126 & brief).
        nodes += 1
        const sectionDepth = depth + 1
        if (sectionDepth > maxDepth) maxDepth = sectionDepth
        const kids = Array.isArray(item?.children) ? item.children : []
        if (kids.length > maxChildren) maxChildren = kids.length
        for (const child of kids) walk(child, sectionDepth + 1)
      }
      return
    }
    if (Array.isArray(n.children)) {
      if (n.children.length > maxChildren) maxChildren = n.children.length
      for (const child of n.children) walk(child, depth + 1)
    }
  }

  walk(view, 1)
  return { nodes, maxDepth, maxChildren, bytes: effectiveViewBytes(view) }
}

function withinToolCardTarget(view) {
  if (!view || typeof view !== 'object') return false
  const stats = measureViewTree(view)
  return (
    stats.nodes <= TARGET_MAX_NODES &&
    stats.maxDepth <= TARGET_MAX_DEPTH &&
    stats.maxChildren <= TARGET_MAX_CHILDREN &&
    stats.bytes <= TARGET_MAX_BYTES
  )
}

function enforceChildrenAndDepth(node, depth = 1) {
  if (!node || typeof node !== 'object') return null
  if (depth > TARGET_MAX_DEPTH) return null

  if (SECTION_TYPES.has(node.type) && Array.isArray(node.items)) {
    if (depth + 2 > TARGET_MAX_DEPTH) return null
    const items = []
    for (const item of node.items.slice(0, MAX_SECTIONS)) {
      if (!item || typeof item.label !== 'string' || !item.label.trim()) continue
      const kids = (Array.isArray(item.children) ? item.children : [])
        .map((c) => enforceChildrenAndDepth(c, depth + 2))
        .filter(Boolean)
        .slice(0, TARGET_MAX_CHILDREN)
      if (kids.length > 0) items.push({ label: item.label, children: kids })
    }
    if (items.length === 0) return null
    return { ...node, items }
  }

  if (Array.isArray(node.children)) {
    if (depth >= TARGET_MAX_DEPTH) {
      // Cannot nest deeper; cannot keep container here.
      return null
    }
    const kids = node.children
      .map((c) => enforceChildrenAndDepth(c, depth + 1))
      .filter(Boolean)
      .slice(0, TARGET_MAX_CHILDREN)
    if (kids.length === 0) return null
    return { ...node, children: kids }
  }

  return node
}

function shrinkNodePass(node, level) {
  if (!node || typeof node !== 'object') return null
  const textCap = level === 1 ? 800 : level === 2 ? 360 : 180
  const codeCap = level === 1 ? 600 : level === 2 ? 280 : 140
  const tableRowsCap = level === 1 ? 12 : level === 2 ? 6 : 3
  const tableColsCap = level === 1 ? 6 : level === 2 ? 5 : 4
  const listCap = level === 1 ? 12 : level === 2 ? 6 : 4
  const kvCap = level === 1 ? 12 : level === 2 ? 6 : 4
  const chartPtsCap = level === 1 ? 24 : level === 2 ? 12 : 8
  const sectionsCap = level === 1 ? 4 : 2

  switch (node.type) {
    case 'text':
      return { ...node, text: clip(node.text, textCap) }
    case 'callout':
      return { ...node, text: clip(node.text, textCap) }
    case 'codeBlock':
      return { ...node, code: clip(node.code, codeCap) }
    case 'table': {
      const cols = node.columns.slice(0, tableColsCap).map((c) => clip(String(c), 48))
      const rows = node.rows.slice(0, tableRowsCap).map((r) =>
        r.slice(0, cols.length).map((cell) => (typeof cell === 'string' ? clip(cell, 48) : cell)),
      )
      return cols.length > 0 && rows.length > 0 ? { ...node, columns: cols, rows } : null
    }
    case 'list': {
      const items = node.items.slice(0, listCap).map((it) => ({
        ...it,
        title: clip(it.title, 80),
        ...(it.subtitle ? { subtitle: clip(it.subtitle, 80) } : {}),
      }))
      return items.length > 0 ? { ...node, items } : null
    }
    case 'keyValue': {
      const items = node.items.slice(0, kvCap).map(([k, v]) => [clip(String(k), 48), clip(String(v ?? ''), 80)])
      return items.length > 0 ? { ...node, items } : null
    }
    case 'chart': {
      const categories = node.categories.slice(0, chartPtsCap).map((c) => clip(String(c), 24))
      const series = node.series.slice(0, level >= 2 ? 3 : MAX_CHART_SERIES).map((s) => ({
        ...s,
        ...(typeof s.name === 'string' ? { name: clip(s.name, 48) } : {}),
        values: s.values.slice(0, categories.length),
      }))
      const hasFinite = series.some((s) => s.values.some((v) => typeof v === 'number' && Number.isFinite(v)))
      return categories.length > 0 && hasFinite ? { ...node, categories, series } : null
    }
    case 'image':
      return level >= 2 ? (node.alt ? { type: 'text', text: clip(node.alt, 80), tone: 'muted' } : null) : node
    default: {
      if (SECTION_TYPES.has(node.type) && Array.isArray(node.items)) {
        const items = []
        for (const item of node.items.slice(0, sectionsCap)) {
          const kids = (item.children || []).map((c) => shrinkNodePass(c, level)).filter(Boolean).slice(0, 4)
          if (kids.length > 0) items.push({ label: clip(item.label, 40), children: kids })
        }
        return items.length > 0 ? { ...node, items } : null
      }
      if (Array.isArray(node.children)) {
        const kids = node.children.map((c) => shrinkNodePass(c, level)).filter(Boolean)
        return kids.length > 0 ? { ...node, children: kids } : null
      }
      return node
    }
  }
}

function buildMinimalV1Summary(evaluatedRoot, title, isZh, hasActions) {
  const parts = []
  const raw = flattenInlineText(evaluatedRoot)
  if (raw) parts.push(clip(raw, 600))
  else if (title) parts.push(title)
  else parts.push(isZh ? '卡片内容已生成' : 'Card content rendered')

  if (hasActions) {
    parts.push(isZh ? ACTION_HINT_ZH : ACTION_HINT_EN)
  }
  const text = clip(parts.join('\n'), 800)
  const v1 = {
    v: 1,
    type: 'stack',
    ...(title ? { title: clip(title, MAX_TITLE_CHARS) } : {}),
    children: [{ type: 'text', text }],
  }
  const clean = toLosslessJson(v1)
  if (!clean || effectiveViewBytes(clean) > TARGET_MAX_BYTES) return null
  return clean
}

function extractFallbackTitle(nodes) {
  const firstLine = (raw) =>
    String(raw ?? '')
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .find(Boolean) || ''

  const findText = (node, depth) => {
    if (depth > 16 || !node || typeof node !== 'object') return ''
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = findText(item, depth + 1)
        if (hit) return hit
      }
      return ''
    }
    if (node.type === 'text' && typeof node.text === 'string') {
      const line = firstLine(node.text)
      if (line) return line
    }
    if (Array.isArray(node.children)) {
      const hit = findText(node.children, depth + 1)
      if (hit) return hit
    }
    if (SECTION_TYPES.has(node.type) && Array.isArray(node.items)) {
      for (const item of node.items) {
        const hit = findText(item?.children, depth + 1)
        if (hit) return hit
      }
    }
    return ''
  }

  const findSecondary = (node, depth) => {
    if (depth > 16 || !node || typeof node !== 'object') return ''
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = findSecondary(item, depth + 1)
        if (hit) return hit
      }
      return ''
    }
    if ((node.type === 'callout' || node.type === 'badge') && typeof node.text === 'string') {
      const line = firstLine(node.text)
      if (line) return line
    }
    if (node.type === 'metric' && typeof node.label === 'string') {
      const line = firstLine(node.label)
      if (line) return line
    }
    if (node.type === 'list' && Array.isArray(node.items)) {
      for (const item of node.items) {
        const line = firstLine(item?.title)
        if (line) return line
      }
    }
    if (SECTION_TYPES.has(node.type) && Array.isArray(node.items)) {
      for (const item of node.items) {
        const line = firstLine(item?.label)
        if (line) return line
      }
    }
    if (Array.isArray(node.children)) {
      const hit = findSecondary(node.children, depth + 1)
      if (hit) return hit
    }
    return ''
  }

  const candidate = findText(nodes, 0) || findSecondary(nodes, 0)
  return candidate ? clip(candidate, MAX_TITLE_CHARS) : null
}

/**
 * Transpile an already-evaluated OpenUI root ElementNode into a strictly valid
 * read-only dsh-Go tool card view (3-pass budget trimmer).
 */
export function transpileOpenuiTree(evaluatedRoot, opts = {}) {
  if (!isElementNode(evaluatedRoot)) return null
  const isZh = detectLang(evaluatedRoot, opts.lang) === 'zh'
  const actions = Array.isArray(opts.actions) ? opts.actions : extractCardActions(evaluatedRoot, opts)
  const hasActions = actions.length > 0

  const state = { isZh, title: null }
  let rootChildren = []
  if (evaluatedRoot.typeName === 'Col' || evaluatedRoot.typeName === 'Form' || evaluatedRoot.typeName === 'Pressable') {
    rootChildren = transpileChildList(evaluatedRoot.props?.children, state, 2)
  } else {
    const mapped = transpileElement(evaluatedRoot, state, 2)
    if (Array.isArray(mapped)) rootChildren = mapped
    else if (mapped) rootChildren = [mapped]
  }

  // Simplify first so empty/spacer-only wrappers are collapsed before title extraction & dedup.
  const preSimplified = simplifyViewNode({ type: 'stack', children: rootChildren }, true)
  const simplifiedChildren = Array.isArray(preSimplified?.children) ? preSimplified.children : []

  // Fallback title from first non-empty text if no Title component was present.
  const title = state.title || extractFallbackTitle(simplifiedChildren) || extractFallbackTitle(rootChildren)

  const actionHintNode = hasActions
    ? { type: 'text', text: isZh ? ACTION_HINT_ZH : ACTION_HINT_EN, tone: 'muted', style: { size: 'caption' } }
    : null

  // The dsh-Go host already renders `view.title` prominently as the tool card's header,
  // so strip a leading inner `Title` heading when it matches `state.title` and remaining
  // content exists (avoiding double-title cards while keeping Title-only cards valid).
  const deduped = state.title
    ? stripLeadingDuplicateTitle(simplifiedChildren, state.title)
    : { nodes: simplifiedChildren, removed: false }
  const rawRootChildren =
    deduped.removed && (deduped.nodes.length > 0 || actionHintNode !== null)
      ? deduped.nodes
      : simplifiedChildren

  if (rawRootChildren.length === 0 && !actionHintNode) {
    return buildMinimalV1Summary(evaluatedRoot, title, isZh, hasActions)
  }

  let view = simplifyViewNode({
    v: 2,
    type: 'stack',
    ...(title ? { title } : {}),
    children: actionHintNode ? [...rawRootChildren, actionHintNode] : rawRootChildren,
  }, true)

  if (!view || !Array.isArray(view.children) || view.children.length === 0) {
    return buildMinimalV1Summary(evaluatedRoot, title, isZh, hasActions)
  }

  // Pass 1: full v2 within strict targets (only when root children weren't clipped).
  const rootExceededChildren = view.children.length > TARGET_MAX_CHILDREN
  if (!rootExceededChildren) {
    const pass1 = enforceChildrenAndDepth(view, 1)
    if (pass1) {
      const lossless = toLosslessJson(pass1)
      if (lossless && withinToolCardTarget(lossless)) {
        return lossless
      }
    }
  }

  // Pass 2: progressive v2 trimming (shrink tables/lists/code/charts, then drop trailing children)
  // while ALWAYS preserving truncationNote + actionHintNode at the end.
  const truncationNote = {
    type: 'text',
    text: isZh ? TRUNCATION_NOTE_ZH : TRUNCATION_NOTE_EN,
    tone: 'muted',
    style: { size: 'caption' },
  }

  const suffix = actionHintNode ? [truncationNote, actionHintNode] : [truncationNote]
  const maxBodyChildren = Math.max(1, TARGET_MAX_CHILDREN - suffix.length)
  const rawBody = view.children.filter((c) => c !== actionHintNode)

  const maxKeep = Math.min(rawBody.length, maxBodyChildren)
  const shrunkByLevel = [0, 1, 2, 3].map((level) =>
    rawBody
      .slice(0, maxKeep)
      .map((c) => (level === 0 ? c : shrinkNodePass(c, level)))
      .map((c) => enforceChildrenAndDepth(c, 2)),
  )

  for (let keep = maxKeep; keep >= 1; keep--) {
    for (let li = 0; li < shrunkByLevel.length; li++) {
      const shrunkBody = shrunkByLevel[li].slice(0, keep).filter(Boolean)
      if (shrunkBody.length === 0) continue

      const candidate = toLosslessJson({
        v: 2,
        type: 'stack',
        ...(title ? { title } : {}),
        children: [...shrunkBody, ...suffix],
      })
      if (candidate && withinToolCardTarget(candidate)) {
        return candidate
      }
    }
  }

  // Pass 3: minimal v1 stack summary -> null if still invalid.
  return buildMinimalV1Summary(evaluatedRoot, title, isZh, hasActions)
}

/**
 * Full pipeline: normalize raw OpenUI program -> parse -> evaluate dynamic AST
 * (`$state`, `@Each`, expressions, `@Functions`) -> extract actions -> transpile
 * into a budget-verified read-only `dsh-go/view` tool card (or `null`).
 */
export function buildDshGoToolCard(program, opts = {}) {
  try {
    const evaluatedRoot = parseAndEvaluate(program, opts)
    if (!evaluatedRoot) return null
    const actions = extractCardActions(evaluatedRoot, opts)
    return transpileOpenuiTree(evaluatedRoot, { ...opts, actions })
  } catch {
    return null
  }
}
