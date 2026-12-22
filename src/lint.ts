/**
 * Static checks and deterministic pre-render auto-repair for OpenUI Lang programs.
 *
 * The parser only reports structural errors; every trap below produced a blank,
 * zeroed, unrendered, or clipped widget in real use while `parse()` was happy.
 */
export type Finding = { rule: string; hint: string; where?: string }

export const MAX_PROGRAM_CHARS = 200_000

const SKIP_FORMULA_CALLEES = new Set([
  'Math',
  'Svg',
  'HtmlView',
  'CodeBlock',
  '@ToAssistant',
  '@OpenUrl',
  '@CopyToClipboard',
])

const TWO_WAY_INPUT_CALLEES = new Set([
  'Input',
  'TextArea',
  'Select',
  'SegmentedControl',
  'Slider',
  'Checkbox',
  'RadioGroup',
  'DatePicker',
  'Timer',
])

const RESERVED_IDENTS = new Set(['root', 'true', 'false', 'null'])

const RULE_HINTS = {
  'state-default-expression': '$ 变量默认值只能是字面量；把 @ 调用写成不带 $ 的推导语句',
  'percentage-width-in-flex': 'Row 里用 flex 权重代替百分比 width',
  'text-token-as-background': '背景用 hex 或 info/success/warning/surface，faint/muted 只用于文字',
  'conic-gradient': 'HtmlView 里 conic-gradient 不生效，改用 Chart donut',
  'non-ascii-object-key': '对象 key 必须用 ASCII（month/name/value）；中文 key 会被解析成 "?"，Chart 和 Table 读不到列，结果是全 0 或空表',
} as const

const PLAIN_FORMULA_HINT = '公式要用 $…$ 或 Math()，纯文本公式不会渲染'
const TOO_LARGE_HINT = `OpenUI 程序长度超出上限（最多 ${MAX_PROGRAM_CHARS} 字符），请精简卡片内容`

const UNICODE_LETTER_RE = /\p{L}/u
const NON_ASCII_RE = /[^\x00-\x7F]/
const PCT_VALUE_RE = /^(\d+(?:\.\d+)?)%$/

type ScannedString = {
  /** Index of opening `"` in `program`. */
  start: number
  /** Index just after closing `"` in `program`. */
  end: number
  /** Raw source characters inside the quotes. */
  raw: string
  /** Innermost enclosing callee (e.g. `Math`, `Text`, `Table`), or `''`. */
  callee: string
}

type TextEdit = {
  start: number
  end: number
  text: string
}

type DelimFrame = {
  kind: '(' | '[' | '{'
  expectKey: boolean
  callee: string
  hasFlex: boolean
  pendingWidthEdits: TextEdit[]
}

type ScanResult = {
  strings: ScannedString[]
  bgEdits: TextEdit[]
  rowWidthEdits: TextEdit[]
  hasStateDefaultExpression: boolean
  hasPercentageWidthInFlex: boolean
  hasConicGradient: boolean
  hasNonAsciiObjectKey: boolean
}

function isHorizontalWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r'
}

function isWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
}

function isAsciiDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

function isWordChar(ch: string): boolean {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    (ch >= '0' && ch <= '9') ||
    ch === '_'
  )
}

function isKeyOrIdentStart(ch: string): boolean {
  if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') return true
  if (ch.charCodeAt(0) > 127) return UNICODE_LETTER_RE.test(ch)
  return false
}

function isKeyOrIdentPart(ch: string): boolean {
  return isKeyOrIdentStart(ch) || isAsciiDigit(ch)
}

function skipWsAndLineComments(program: string, idx: number): number {
  const n = program.length
  let i = idx
  while (i < n) {
    const ch = program[i]
    if (isWs(ch)) {
      i += 1
      continue
    }
    if (ch === '/' && i + 1 < n && program[i + 1] === '/') {
      i += 2
      while (i < n && program[i] !== '\n') i += 1
      continue
    }
    break
  }
  return i
}

function scanQuotedLiteral(
  program: string,
  start: number,
  quote: '"' | "'",
): { end: number; raw: string; closed: boolean } {
  const n = program.length
  let i = start + 1
  while (i < n) {
    const sc = program[i]
    if (sc === '\\') {
      if (i + 1 < n) {
        i += 2
        continue
      }
      return { end: n, raw: program.slice(start + 1), closed: false }
    }
    if (sc === quote) {
      return { end: i + 1, raw: program.slice(start + 1, i), closed: true }
    }
    i += 1
  }
  return { end: n, raw: program.slice(start + 1), closed: false }
}

function matchesPercentageAfterColon(program: string, valStart: number): boolean {
  const n = program.length
  let p = valStart
  if (p < n && (program[p] === '"' || program[p] === "'")) p += 1
  const digitStart = p
  while (p < n && isAsciiDigit(program[p])) p += 1
  if (p === digitStart) return false
  if (p < n && program[p] === '.' && p + 1 < n && isAsciiDigit(program[p + 1])) {
    p += 1
    while (p < n && isAsciiDigit(program[p])) p += 1
  }
  return p < n && program[p] === '%'
}

function parseQuotedPercentageAfterColon(
  program: string,
  valStart: number,
): { numText: string; end: number } | null {
  const n = program.length
  if (valStart >= n) return null
  const qch = program[valStart]
  if (qch !== '"' && qch !== "'") return null
  const q = scanQuotedLiteral(program, valStart, qch)
  if (!q.closed) return null
  const m = PCT_VALUE_RE.exec(q.raw.trim())
  if (!m) return null
  return { numText: m[1], end: q.end }
}

function isPropertyValueBoundary(program: string, idx: number): boolean {
  const next = skipWsAndLineComments(program, idx)
  if (next >= program.length) return true
  const ch = program[next]
  return ch === ',' || ch === '}' || ch === ')'
}

function isDirectRowChildContext(delims: DelimFrame[]): boolean {
  const len = delims.length
  // Case A: Row([ ChildCall(..., { width: "NN%" }) ])
  if (
    len >= 4 &&
    delims[len - 1].kind === '{' &&
    delims[len - 2].kind === '(' &&
    delims[len - 2].callee !== '' &&
    delims[len - 3].kind === '[' &&
    delims[len - 4].kind === '(' &&
    delims[len - 4].callee === 'Row'
  ) {
    return true
  }
  // Case B: Row([ ChildCall(..., width: "NN%") ])
  if (
    len >= 3 &&
    delims[len - 1].kind === '(' &&
    delims[len - 1].callee !== '' &&
    delims[len - 2].kind === '[' &&
    delims[len - 3].kind === '(' &&
    delims[len - 3].callee === 'Row'
  ) {
    return true
  }
  return false
}

function applyTextEdits(program: string, edits: TextEdit[]): string {
  if (edits.length === 0) return program
  edits.sort((a, b) => a.start - b.start || a.end - b.end)
  let out = ''
  let cursor = 0
  for (const e of edits) {
    if (e.start < cursor) continue
    out += program.slice(cursor, e.start) + e.text
    cursor = e.end
  }
  out += program.slice(cursor)
  return out
}

/**
 * Single-pass O(N) lexical scanner for OpenUI Lang programs.
 * Skips `//` single-line comments and unclosed trailing strings, tracks enclosing
 * callees and `{ key: value }` object property boundaries without quadratic re-scans.
 */
function scanProgram(program: string): ScanResult {
  const n = program.length
  const strings: ScannedString[] = []
  const bgEdits: TextEdit[] = []
  const rowWidthEdits: TextEdit[] = []
  const delims: DelimFrame[] = []
  const calleeStack: string[] = []

  let hasStateDefaultExpression = false
  let hasPercentageWidthInFlex = false
  let hasConicGradient = false
  let hasNonAsciiObjectKey = false
  let atLineStart = true
  let lastIdent = ''
  let i = 0

  const currentCallee = () => (calleeStack.length > 0 ? calleeStack[calleeStack.length - 1] : '')

  const inspectBackgroundValue = (afterColon: number): number => {
    const k = skipWsAndLineComments(program, afterColon)
    if (k >= n) return afterColon
    const vch = program[k]

    if (vch === '"' || vch === "'") {
      const q = scanQuotedLiteral(program, k, vch)
      if (!q.closed) return n
      if ((q.raw === 'faint' || q.raw === 'muted') && isPropertyValueBoundary(program, q.end)) {
        bgEdits.push({ start: k, end: q.end, text: '"surface"' })
        return q.end
      }
      const callee = currentCallee()
      if (q.raw.includes('conic-gradient') && callee !== 'Code' && callee !== 'CodeBlock') {
        hasConicGradient = true
      }
      if (vch === '"') {
        strings.push({ start: k, end: q.end, raw: q.raw, callee })
      }
      return q.end
    }

    if (isKeyOrIdentStart(vch)) {
      let valEnd = k + 1
      while (valEnd < n && (isKeyOrIdentPart(program[valEnd]) || program[valEnd] === '-')) {
        valEnd += 1
      }
      const valIdent = program.slice(k, valEnd)
      if ((valIdent === 'faint' || valIdent === 'muted') && isPropertyValueBoundary(program, valEnd)) {
        bgEdits.push({ start: k, end: valEnd, text: '"surface"' })
      }
      return valEnd
    }

    return afterColon
  }

  while (i < n) {
    const ch = program[i]

    if (isHorizontalWs(ch)) {
      i += 1
      continue
    }
    if (ch === '\n') {
      atLineStart = true
      lastIdent = ''
      i += 1
      continue
    }

    if (ch === '/' && i + 1 < n && program[i + 1] === '/') {
      i += 2
      while (i < n && program[i] !== '\n') i += 1
      lastIdent = ''
      continue
    }

    if (ch === '"' || ch === "'") {
      const q = scanQuotedLiteral(program, i, ch)
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      const wasKey = Boolean(top && top.kind === '{' && top.expectKey)
      if (top && top.kind === '{') top.expectKey = false
      atLineStart = false
      lastIdent = ''

      if (!q.closed) {
        i = n
        break
      }

      const callee = currentCallee()
      if (q.raw.includes('conic-gradient') && callee !== 'Code' && callee !== 'CodeBlock') {
        hasConicGradient = true
      }

      if (wasKey) {
        const afterKey = skipWsAndLineComments(program, q.end)
        if (afterKey < n && program[afterKey] === ':') {
          if (NON_ASCII_RE.test(q.raw)) {
            hasNonAsciiObjectKey = true
          }
          if (q.raw === 'flex' && top) {
            top.hasFlex = true
          }
          if (q.raw === 'width') {
            const valStart = skipWsAndLineComments(program, afterKey + 1)
            if (matchesPercentageAfterColon(program, valStart)) {
              hasPercentageWidthInFlex = true
              if (top && isDirectRowChildContext(delims)) {
                const parsedPct = parseQuotedPercentageAfterColon(program, valStart)
                if (parsedPct && isPropertyValueBoundary(program, parsedPct.end)) {
                  top.pendingWidthEdits.push({ start: i, end: parsedPct.end, text: `flex: ${parsedPct.numText}` })
                }
              }
            }
          }
          if (q.raw === 'background') {
            i = inspectBackgroundValue(afterKey + 1)
            continue
          }
        }
      }

      if (ch === '"') {
        strings.push({ start: i, end: q.end, raw: q.raw, callee })
      }
      i = q.end
      continue
    }

    if (ch === '(') {
      delims.push({ kind: '(', expectKey: false, callee: lastIdent, hasFlex: false, pendingWidthEdits: [] })
      calleeStack.push(lastIdent)
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === ')') {
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      if (top && top.kind === '(') {
        if (!top.hasFlex && top.pendingWidthEdits.length > 0) {
          rowWidthEdits.push(...top.pendingWidthEdits)
        }
        delims.pop()
        calleeStack.pop()
      }
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === '[') {
      delims.push({ kind: '[', expectKey: false, callee: '', hasFlex: false, pendingWidthEdits: [] })
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === ']') {
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      if (top && top.kind === '[') delims.pop()
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === '{') {
      delims.push({ kind: '{', expectKey: true, callee: '', hasFlex: false, pendingWidthEdits: [] })
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === '}') {
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      if (top && top.kind === '{') {
        if (!top.hasFlex && top.pendingWidthEdits.length > 0) {
          rowWidthEdits.push(...top.pendingWidthEdits)
        }
        delims.pop()
      }
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === ',') {
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      if (top && top.kind === '{') top.expectKey = true
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === ':') {
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      if (top && top.kind === '{') top.expectKey = false
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }

    if (ch === '$') {
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      if (top && top.kind === '{') top.expectKey = false
      let k = i + 1
      while (k < n && isWordChar(program[k])) k += 1
      if (atLineStart && k > i + 1) {
        let p = k
        while (p < n && (program[p] === ' ' || program[p] === '\t')) p += 1
        if (p < n && program[p] === '=') {
          p += 1
          while (p < n && (program[p] === ' ' || program[p] === '\t')) p += 1
          if (p < n && program[p] === '@') {
            hasStateDefaultExpression = true
          }
        }
      }
      atLineStart = false
      lastIdent = ''
      i = k > i + 1 ? k : i + 1
      continue
    }

    if (ch === '@') {
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      if (top && top.kind === '{') top.expectKey = false
      if (i + 1 < n && ((program[i + 1] >= 'a' && program[i + 1] <= 'z') || (program[i + 1] >= 'A' && program[i + 1] <= 'Z') || program[i + 1] === '_')) {
        let k = i + 2
        while (k < n && isWordChar(program[k])) k += 1
        lastIdent = program.slice(i, k)
        atLineStart = false
        i = k
        continue
      }
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }

    if (isKeyOrIdentStart(ch)) {
      let k = i + 1
      while (k < n && isKeyOrIdentPart(program[k])) k += 1
      const word = program.slice(i, k)
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      const inObjectKeyPos = Boolean(top && top.kind === '{' && top.expectKey)
      if (top && top.kind === '{') top.expectKey = false
      atLineStart = false

      const isAsciiIdent = /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)
      lastIdent = isAsciiIdent ? word : ''

      if (word === 'conic' && program.startsWith('conic-gradient', i)) {
        hasConicGradient = true
      }

      const afterKey = skipWsAndLineComments(program, k)
      if (afterKey < n && program[afterKey] === ':') {
        if (inObjectKeyPos && NON_ASCII_RE.test(word)) {
          hasNonAsciiObjectKey = true
        }
        if (word === 'flex' && top && (inObjectKeyPos || top.kind === '(')) {
          top.hasFlex = true
        }
        if (word === 'width') {
          const valStart = skipWsAndLineComments(program, afterKey + 1)
          if (matchesPercentageAfterColon(program, valStart)) {
            hasPercentageWidthInFlex = true
            if (top && (inObjectKeyPos || top.kind === '(') && isDirectRowChildContext(delims)) {
              const parsedPct = parseQuotedPercentageAfterColon(program, valStart)
              if (parsedPct && isPropertyValueBoundary(program, parsedPct.end)) {
                top.pendingWidthEdits.push({ start: i, end: parsedPct.end, text: `flex: ${parsedPct.numText}` })
              }
            }
          }
        }
        if (inObjectKeyPos && word === 'background') {
          lastIdent = ''
          i = inspectBackgroundValue(afterKey + 1)
          continue
        }
      }

      i = k
      continue
    }

    const top = delims.length > 0 ? delims[delims.length - 1] : null
    if (top && top.kind === '{') top.expectKey = false
    lastIdent = ''
    atLineStart = false
    i += 1
  }

  return {
    strings,
    bgEdits,
    rowWidthEdits,
    hasStateDefaultExpression,
    hasPercentageWidthInFlex,
    hasConicGradient,
    hasNonAsciiObjectKey,
  }
}

/**
 * Deterministically repair computed `$x = @Call(...)` state declarations when
 * `$x` is never mutated via `@Set($x, ...)`, `@Reset($x)`, or a two-way input control.
 * Hoists `$x` to a collision-free non-`$` derived identifier and rewrites all references.
 */
function fixComputedStateVars(program: string): string {
  const n = program.length
  const usedIdents = new Set<string>(RESERVED_IDENTS)
  const computedDecls: string[] = []
  const computedSet = new Set<string>()
  const mutatedVars = new Set<string>()
  const dollarRefs: { name: string; start: number; end: number }[] = []

  let atLineStart = true
  let lastIdent = ''
  let i = 0

  while (i < n) {
    const ch = program[i]
    if (isHorizontalWs(ch)) {
      i += 1
      continue
    }
    if (ch === '\n') {
      atLineStart = true
      lastIdent = ''
      i += 1
      continue
    }
    if (ch === '/' && i + 1 < n && program[i + 1] === '/') {
      i += 2
      while (i < n && program[i] !== '\n') i += 1
      lastIdent = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      const q = scanQuotedLiteral(program, i, ch)
      atLineStart = false
      lastIdent = ''
      i = q.end
      continue
    }
    if (ch === '(') {
      if (lastIdent === '@Reset') {
        let p = i + 1
        let depth = 1
        while (p < n && depth > 0) {
          const pc = program[p]
          if (pc === '/' && p + 1 < n && program[p + 1] === '/') {
            p += 2
            while (p < n && program[p] !== '\n') p += 1
            continue
          }
          if (pc === '"' || pc === "'") {
            p = scanQuotedLiteral(program, p, pc).end
            continue
          }
          if (pc === '(') {
            depth += 1
            p += 1
            continue
          }
          if (pc === ')') {
            depth -= 1
            p += 1
            continue
          }
          if (pc === '$') {
            let end = p + 1
            while (end < n && isWordChar(program[end])) end += 1
            if (end > p + 1) mutatedVars.add(program.slice(p + 1, end))
            p = end
            continue
          }
          p += 1
        }
      } else if (lastIdent === '@Set' || TWO_WAY_INPUT_CALLEES.has(lastIdent)) {
        const argPos = skipWsAndLineComments(program, i + 1)
        if (argPos < n && program[argPos] === '$') {
          let end = argPos + 1
          while (end < n && isWordChar(program[end])) end += 1
          if (end > argPos + 1) {
            mutatedVars.add(program.slice(argPos + 1, end))
          }
        }
      }
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === '$') {
      let k = i + 1
      while (k < n && isWordChar(program[k])) k += 1
      if (k > i + 1) {
        const name = program.slice(i + 1, k)
        dollarRefs.push({ name, start: i, end: k })
        if (atLineStart) {
          let p = k
          while (p < n && (program[p] === ' ' || program[p] === '\t')) p += 1
          if (p < n && program[p] === '=') {
            p += 1
            while (p < n && (program[p] === ' ' || program[p] === '\t')) p += 1
            if (p < n && program[p] === '@') {
              if (!computedSet.has(name)) {
                computedSet.add(name)
                computedDecls.push(name)
              }
            }
          }
        }
      }
      atLineStart = false
      lastIdent = ''
      i = k > i + 1 ? k : i + 1
      continue
    }
    if (ch === '@') {
      if (i + 1 < n && ((program[i + 1] >= 'a' && program[i + 1] <= 'z') || (program[i + 1] >= 'A' && program[i + 1] <= 'Z') || program[i + 1] === '_')) {
        let k = i + 2
        while (k < n && isWordChar(program[k])) k += 1
        lastIdent = program.slice(i, k)
        atLineStart = false
        i = k
        continue
      }
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (isKeyOrIdentStart(ch)) {
      let k = i + 1
      while (k < n && isKeyOrIdentPart(program[k])) k += 1
      const word = program.slice(i, k)
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
        usedIdents.add(word)
        lastIdent = word
      } else {
        lastIdent = ''
      }
      atLineStart = false
      i = k
      continue
    }
    lastIdent = ''
    atLineStart = false
    i += 1
  }

  if (computedDecls.length === 0) return program

  const renameMap = new Map<string, string>()
  for (const name of computedDecls) {
    if (mutatedVars.has(name)) continue
    let candidate = name
    if (usedIdents.has(candidate)) {
      candidate = `${name}_derived`
      let suffix = 2
      while (usedIdents.has(candidate)) {
        candidate = `${name}_derived_${suffix}`
        suffix += 1
      }
    }
    usedIdents.add(candidate)
    renameMap.set(name, candidate)
  }

  if (renameMap.size === 0) return program

  const edits: TextEdit[] = []
  for (const ref of dollarRefs) {
    const nextName = renameMap.get(ref.name)
    if (nextName !== undefined) {
      edits.push({ start: ref.start, end: ref.end, text: nextName })
    }
  }
  return applyTextEdits(program, edits)
}

/**
 * Deterministically map non-ASCII object keys (`{名称: "A", 数值: 10}` or
 * `{"名称": "A", "数值": 10}`) to unique ASCII identifiers (`f1`, `f2`, ...)
 * and rewrite matching field references in `Table`, `Chart`, dot accesses, and
 * OpenUI data functions while preserving original non-ASCII strings as visible labels.
 */
function fixNonAsciiObjectKeys(program: string): string {
  const n = program.length
  const usedAsciiKeys = new Set<string>(RESERVED_IDENTS)
  const nonAsciiKeySpans: { rawKey: string; start: number; end: number }[] = []
  const dotAccessSpans: { rawKey: string; start: number; end: number }[] = []
  const dataRefVars = new Set<string>()

  // Pass 1: collect non-ASCII object keys, existing ASCII identifiers, dot accesses,
  // and variable identifiers referenced inside Table/Chart calls.
  {
    const delims: { kind: '(' | '[' | '{'; expectKey: boolean; callee: string }[] = []
    let lastIdent = ''
    let prevTokenWasDot = false
    let tableOrChartDepth = 0
    let i = 0

    while (i < n) {
      const ch = program[i]
      if (isWs(ch)) {
        i += 1
        continue
      }
      if (ch === '/' && i + 1 < n && program[i + 1] === '/') {
        i += 2
        while (i < n && program[i] !== '\n') i += 1
        lastIdent = ''
        prevTokenWasDot = false
        continue
      }
      if (ch === '"' || ch === "'") {
        const q = scanQuotedLiteral(program, i, ch)
        const top = delims.length > 0 ? delims[delims.length - 1] : null
        const wasKey = Boolean(top && top.kind === '{' && top.expectKey)
        if (top && top.kind === '{') top.expectKey = false
        lastIdent = ''
        prevTokenWasDot = false
        if (!q.closed) break
        if (wasKey) {
          const afterKey = skipWsAndLineComments(program, q.end)
          if (afterKey < n && program[afterKey] === ':') {
            if (NON_ASCII_RE.test(q.raw)) {
              nonAsciiKeySpans.push({ rawKey: q.raw, start: i, end: q.end })
            } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(q.raw)) {
              usedAsciiKeys.add(q.raw)
            }
          }
        }
        i = q.end
        continue
      }
      if (ch === '(') {
        if (lastIdent === 'Table' || lastIdent === 'Chart') tableOrChartDepth += 1
        delims.push({ kind: '(', expectKey: false, callee: lastIdent })
        lastIdent = ''
        prevTokenWasDot = false
        i += 1
        continue
      }
      if (ch === ')') {
        const top = delims.length > 0 ? delims[delims.length - 1] : null
        if (top && top.kind === '(') {
          if (top.callee === 'Table' || top.callee === 'Chart') tableOrChartDepth = Math.max(0, tableOrChartDepth - 1)
          delims.pop()
        }
        lastIdent = ''
        prevTokenWasDot = false
        i += 1
        continue
      }
      if (ch === '[') {
        delims.push({ kind: '[', expectKey: false, callee: '' })
        lastIdent = ''
        prevTokenWasDot = false
        i += 1
        continue
      }
      if (ch === ']') {
        const top = delims.length > 0 ? delims[delims.length - 1] : null
        if (top && top.kind === '[') delims.pop()
        lastIdent = ''
        prevTokenWasDot = false
        i += 1
        continue
      }
      if (ch === '{') {
        delims.push({ kind: '{', expectKey: true, callee: '' })
        lastIdent = ''
        prevTokenWasDot = false
        i += 1
        continue
      }
      if (ch === '}') {
        const top = delims.length > 0 ? delims[delims.length - 1] : null
        if (top && top.kind === '{') delims.pop()
        lastIdent = ''
        prevTokenWasDot = false
        i += 1
        continue
      }
      if (ch === ',') {
        const top = delims.length > 0 ? delims[delims.length - 1] : null
        if (top && top.kind === '{') top.expectKey = true
        lastIdent = ''
        prevTokenWasDot = false
        i += 1
        continue
      }
      if (ch === ':') {
        const top = delims.length > 0 ? delims[delims.length - 1] : null
        if (top && top.kind === '{') top.expectKey = false
        lastIdent = ''
        prevTokenWasDot = false
        i += 1
        continue
      }
      if (ch === '.') {
        const top = delims.length > 0 ? delims[delims.length - 1] : null
        if (top && top.kind === '{') top.expectKey = false
        lastIdent = ''
        prevTokenWasDot = true
        i += 1
        continue
      }
      if (isKeyOrIdentStart(ch)) {
        let k = i + 1
        while (k < n && isKeyOrIdentPart(program[k])) k += 1
        const word = program.slice(i, k)
        const top = delims.length > 0 ? delims[delims.length - 1] : null
        const inObjectKeyPos = Boolean(top && top.kind === '{' && top.expectKey)
        if (top && top.kind === '{') top.expectKey = false

        const isAscii = /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)
        if (isAscii) {
          usedAsciiKeys.add(word)
          if (tableOrChartDepth > 0 && !inObjectKeyPos && !prevTokenWasDot) {
            dataRefVars.add(word)
          }
        }

        if (prevTokenWasDot && NON_ASCII_RE.test(word)) {
          dotAccessSpans.push({ rawKey: word, start: i, end: k })
        } else if (inObjectKeyPos && NON_ASCII_RE.test(word)) {
          const afterKey = skipWsAndLineComments(program, k)
          if (afterKey < n && program[afterKey] === ':') {
            nonAsciiKeySpans.push({ rawKey: word, start: i, end: k })
          }
        }

        lastIdent = isAscii ? word : ''
        prevTokenWasDot = false
        i = k
        continue
      }
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      if (top && top.kind === '{') top.expectKey = false
      lastIdent = ''
      prevTokenWasDot = false
      i += 1
    }
  }

  if (nonAsciiKeySpans.length === 0) return program

  // Deterministic mapping: f1, f2, ... skipping any pre-existing ASCII identifiers/keys.
  const keyMap = new Map<string, string>()
  let nextIdx = 1
  for (const span of nonAsciiKeySpans) {
    if (keyMap.has(span.rawKey)) continue
    let candidate = `f${nextIdx}`
    while (usedAsciiKeys.has(candidate)) {
      nextIdx += 1
      candidate = `f${nextIdx}`
    }
    usedAsciiKeys.add(candidate)
    keyMap.set(span.rawKey, candidate)
    nextIdx += 1
  }

  const edits: TextEdit[] = []
  for (const span of nonAsciiKeySpans) {
    const mapped = keyMap.get(span.rawKey)
    if (mapped !== undefined) {
      edits.push({ start: span.start, end: span.end, text: mapped })
    }
  }
  for (const span of dotAccessSpans) {
    const mapped = keyMap.get(span.rawKey)
    if (mapped !== undefined) {
      edits.push({ start: span.start, end: span.end, text: mapped })
    }
  }

  // Pass 2: rewrite matching string field references in Table (Col / column key props),
  // Chart (positional x/series and object xKey/x/series key props), and data @functions.
  type RefFrame = {
    kind: '(' | '[' | '{'
    callee: string
    argIndex: number
    expectKey: boolean
    lastPropKey: string
    inSeriesArray: boolean
    hasLabelKey: boolean
    pendingKeyPropEdit: { start: number; end: number; rawKey: string; asciiKey: string } | null
    pendingColFirstArg: { start: number; end: number; rawKey: string; asciiKey: string } | null
  }

  const stack: RefFrame[] = []
  let atLineStart = true
  let currentStmtVar = ''
  let lastIdent = ''
  let i = 0

  const isInsideDataComponent = () => {
    if (currentStmtVar && dataRefVars.has(currentStmtVar)) return true
    for (let s = stack.length - 1; s >= 0; s -= 1) {
      const c = stack[s].callee
      if (c === 'Table' || c === 'Chart') return true
      if (c === 'HtmlView' || c === 'Code' || c === 'CodeBlock') return false
    }
    return false
  }

  const isInsideChart = () => {
    for (let s = stack.length - 1; s >= 0; s -= 1) {
      const c = stack[s].callee
      if (c === 'Chart') return true
      if (c === 'HtmlView' || c === 'Code' || c === 'CodeBlock') return false
    }
    return false
  }

  while (i < n) {
    const ch = program[i]
    if (isHorizontalWs(ch)) {
      i += 1
      continue
    }
    if (ch === '\n') {
      atLineStart = true
      if (stack.length === 0) currentStmtVar = ''
      lastIdent = ''
      i += 1
      continue
    }
    if (ch === '/' && i + 1 < n && program[i + 1] === '/') {
      i += 2
      while (i < n && program[i] !== '\n') i += 1
      lastIdent = ''
      continue
    }

    if (ch === '"' || ch === "'") {
      const q = scanQuotedLiteral(program, i, ch)
      const top = stack.length > 0 ? stack[stack.length - 1] : null
      const wasKey = Boolean(top && top.kind === '{' && top.expectKey)
      if (top && top.kind === '{') top.expectKey = false
      atLineStart = false
      lastIdent = ''
      if (!q.closed) break

      if (wasKey && top) {
        const afterKey = skipWsAndLineComments(program, q.end)
        if (afterKey < n && program[afterKey] === ':') {
          top.lastPropKey = q.raw
          if (q.raw === 'label') top.hasLabelKey = true
        }
        i = q.end
        continue
      }

      const mapped = keyMap.get(q.raw)
      if (mapped !== undefined && top) {
        // 1. Object property values: { xKey: "名称" }, { x: "名称" }, { key: "名称" }
        if (top.kind === '{' && top.lastPropKey) {
          const prop = top.lastPropKey
          if ((prop === 'xKey' || prop === 'x') && isInsideChart()) {
            edits.push({ start: i, end: q.end, text: JSON.stringify(mapped) })
          } else if (prop === 'key' && isInsideDataComponent()) {
            top.pendingKeyPropEdit = { start: i, end: q.end, rawKey: q.raw, asciiKey: mapped }
          }
        }
        // 2. Direct string items inside Chart series array:
        //    Chart("bar", rows, "名称", ["数值"]) or { series: ["数值"] }
        else if (top.kind === '[' && top.inSeriesArray) {
          edits.push({ start: i, end: q.end, text: JSON.stringify(mapped) })
        }
        // 3. Direct call arguments:
        else if (top.kind === '(') {
          if (top.callee === 'Chart' && top.argIndex === 2) {
            edits.push({ start: i, end: q.end, text: JSON.stringify(mapped) })
          } else if (top.callee === 'Col' && top.argIndex === 0 && !top.pendingColFirstArg && isInsideDataComponent()) {
            top.pendingColFirstArg = { start: i, end: q.end, rawKey: q.raw, asciiKey: mapped }
          } else if (
            (top.callee === '@Filter' || top.callee === '@Sort' || top.callee === '@Top' || top.callee === '@Remove') &&
            top.argIndex === 1
          ) {
            edits.push({ start: i, end: q.end, text: JSON.stringify(mapped) })
          } else if (top.callee === '@GroupBy' && (top.argIndex === 1 || top.argIndex === 2)) {
            edits.push({ start: i, end: q.end, text: JSON.stringify(mapped) })
          } else if (top.callee === '@Bucket' && (top.argIndex === 1 || top.argIndex === 3)) {
            edits.push({ start: i, end: q.end, text: JSON.stringify(mapped) })
          }
        }
      }

      i = q.end
      continue
    }

    if (ch === '(') {
      stack.push({
        kind: '(',
        callee: lastIdent,
        argIndex: 0,
        expectKey: false,
        lastPropKey: '',
        inSeriesArray: false,
        hasLabelKey: false,
        pendingKeyPropEdit: null,
        pendingColFirstArg: null,
      })
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === ')') {
      const top = stack.length > 0 ? stack[stack.length - 1] : null
      if (top && top.kind === '(') {
        if (top.pendingColFirstArg) {
          const { start, end, rawKey, asciiKey } = top.pendingColFirstArg
          if (top.argIndex === 0) {
            // No explicit label passed to Col("名称") -> preserve original string as visible label.
            edits.push({ start, end, text: `${JSON.stringify(asciiKey)}, ${JSON.stringify(rawKey)}` })
          } else {
            edits.push({ start, end, text: JSON.stringify(asciiKey) })
          }
        }
        stack.pop()
      }
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === '[') {
      const parent = stack.length > 0 ? stack[stack.length - 1] : null
      const inSeriesArray = Boolean(
        (parent && parent.kind === '(' && parent.callee === 'Chart' && parent.argIndex === 3) ||
        (parent && parent.kind === '{' && parent.lastPropKey === 'series' && isInsideChart()),
      )
      stack.push({
        kind: '[',
        callee: '',
        argIndex: 0,
        expectKey: false,
        lastPropKey: '',
        inSeriesArray,
        hasLabelKey: false,
        pendingKeyPropEdit: null,
        pendingColFirstArg: null,
      })
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === ']') {
      const top = stack.length > 0 ? stack[stack.length - 1] : null
      if (top && top.kind === '[') stack.pop()
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === '{') {
      stack.push({
        kind: '{',
        callee: '',
        argIndex: 0,
        expectKey: true,
        lastPropKey: '',
        inSeriesArray: false,
        hasLabelKey: false,
        pendingKeyPropEdit: null,
        pendingColFirstArg: null,
      })
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === '}') {
      const top = stack.length > 0 ? stack[stack.length - 1] : null
      if (top && top.kind === '{') {
        if (top.pendingKeyPropEdit) {
          const { start, end, rawKey, asciiKey } = top.pendingKeyPropEdit
          if (top.hasLabelKey) {
            edits.push({ start, end, text: JSON.stringify(asciiKey) })
          } else {
            edits.push({ start, end, text: `${JSON.stringify(asciiKey)}, label: ${JSON.stringify(rawKey)}` })
          }
        }
        stack.pop()
      }
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === ',') {
      const top = stack.length > 0 ? stack[stack.length - 1] : null
      if (top) {
        if (top.kind === '{') {
          top.expectKey = true
          top.lastPropKey = ''
        } else {
          top.argIndex += 1
        }
      }
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === ':') {
      const top = stack.length > 0 ? stack[stack.length - 1] : null
      if (top && top.kind === '{') top.expectKey = false
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === '@') {
      const top = stack.length > 0 ? stack[stack.length - 1] : null
      if (top && top.kind === '{') top.expectKey = false
      if (i + 1 < n && ((program[i + 1] >= 'a' && program[i + 1] <= 'z') || (program[i + 1] >= 'A' && program[i + 1] <= 'Z') || program[i + 1] === '_')) {
        let k = i + 2
        while (k < n && isWordChar(program[k])) k += 1
        lastIdent = program.slice(i, k)
        atLineStart = false
        i = k
        continue
      }
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (isKeyOrIdentStart(ch)) {
      let k = i + 1
      while (k < n && isKeyOrIdentPart(program[k])) k += 1
      const word = program.slice(i, k)
      const top = stack.length > 0 ? stack[stack.length - 1] : null
      const inObjectKeyPos = Boolean(top && top.kind === '{' && top.expectKey)
      if (top && top.kind === '{') top.expectKey = false

      const isAscii = /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)
      if (atLineStart && stack.length === 0 && isAscii) {
        let p = k
        while (p < n && (program[p] === ' ' || program[p] === '\t')) p += 1
        if (p < n && program[p] === '=') {
          currentStmtVar = word
        }
      }

      if (inObjectKeyPos && top) {
        const afterKey = skipWsAndLineComments(program, k)
        if (afterKey < n && program[afterKey] === ':') {
          top.lastPropKey = word
          if (word === 'label') top.hasLabelKey = true
        }
      }

      lastIdent = isAscii ? word : ''
      atLineStart = false
      i = k
      continue
    }

    const top = stack.length > 0 ? stack[stack.length - 1] : null
    if (top && top.kind === '{') top.expectKey = false
    lastIdent = ''
    atLineStart = false
    i += 1
  }

  return applyTextEdits(program, edits)
}

const PROTECTED_SPAN_RE = /(\$[^$\n]+\$|`[^`\n]+`|https?:\/\/[^\s"'<>()]+|\\[ntr"])/g

const FORMULA_CANDIDATE_RE =
  /(?:^|(?<=[\s(\[：:，,（]))([A-Za-zΑ-ωΔθλμπσφψω](?:[A-Za-z0-9_Α-ωΔθλμπσφψω{}^²³⁴⁵+\-*/·×÷\\()\[\] ]{0,22}?)\s*=\s*(?![=>])[A-Za-z0-9_Α-ωΔθλμπσφψω{}^²³⁴⁵√π∑∫±≈≤≥×÷+\-*/·\\()\[\]., ]{1,48})(?=$|[\s,;，。；：、！？)\]）])/gu

function trimCandidate(raw: string): { expr: string; suffix: string } {
  let expr = raw.trim()
  let suffix = ''
  while (expr.length > 0 && /[.,]$/.test(expr)) {
    suffix = expr.slice(-1) + suffix
    expr = expr.slice(0, -1).trimEnd()
  }
  return { expr, suffix }
}

function hasBalancedParens(s: string): boolean {
  let depth = 0
  for (const ch of s) {
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth < 0) return false
    }
  }
  return depth === 0
}

function isGenuineFormula(expr: string): boolean {
  if (!expr || expr.length < 4 || !hasBalancedParens(expr)) return false
  const eqIdx = expr.indexOf('=')
  if (eqIdx <= 0) return false
  const lhs = expr.slice(0, eqIdx).trim()
  const rhs = expr.slice(eqIdx + 1).trim()
  if (!lhs || !rhs || rhs.startsWith('=')) return false
  if (lhs.length > 20) return false
  if (/\b[a-z]{4,}\s+[a-z]{4,}\b/.test(expr)) return false
  if (/\d{4}\/\d{1,2}\/\d{1,2}/.test(rhs) || /\d+\.\d+\.\d+/.test(rhs)) return false
  if (lhs.includes('_') && /^[a-z]+_[a-z]+$/i.test(lhs) && lhs.length > 4) return false

  // Strong math tokens anywhere in the equation.
  if (/[√π∑∫±≈≤≥×÷²³⁴⁵^]|\\\\[A-Za-z]+|\{[A-Za-z0-9_+-]+\}/u.test(expr)) {
    return /^[A-Za-zΑ-ωΔθλμπσφψω0-9_{}()^²³⁴⁵+\-*/·×÷\\ ]+$/u.test(lhs)
  }

  // Short math symbol LHS (`W = I / y_max`, `E_k = 1/2 m v`) with fraction or math expression RHS.
  const shortMathLhs = /^[A-Za-zΑ-ωΔ](?:_[A-Za-z0-9]{1,3})?$/u.test(lhs)
  if (!shortMathLhs) return false
  return /\//.test(rhs) && /[A-Za-zΑ-ωΔ]|_[A-Za-z0-9]/u.test(rhs)
}

function formatMathForOpenuiString(expr: string): string {
  // Replace unicode superscripts/symbols with KaTeX commands escaped for OpenUI string literals (`\\pi` -> `\pi`).
  let out = expr
    .replace(/²/g, '^2')
    .replace(/³/g, '^3')
    .replace(/⁴/g, '^4')
    .replace(/⁵/g, '^5')
    .replace(/π/g, '\\\\pi ')
    .replace(/×/g, ' \\\\times ')
    .replace(/÷/g, ' \\\\div ')
    .replace(/±/g, ' \\\\pm ')
    .replace(/≈/g, ' \\\\approx ')
    .replace(/≤/g, ' \\\\le ')
    .replace(/≥/g, ' \\\\ge ')
    .replace(/∑/g, '\\\\sum ')
    .replace(/∫/g, '\\\\int ')
    .replace(/√([A-Za-z0-9Α-ω]+)/gu, '\\\\sqrt{$1}')
    .replace(/·/g, ' \\\\cdot ')
    .replace(/_([A-Za-z0-9]{2,})\b/g, '_{$1}')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return '$' + out + '$'
}

function transformPlainFormulasInString(raw: string): { changed: boolean; nextRaw: string; hasMatch: boolean } {
  const parts = raw.split(PROTECTED_SPAN_RE)
  let changed = false
  let hasMatch = false
  const rebuilt = parts
    .map((part, idx) => {
      // Odd indices are captured protected spans (`$...$`, `` `...` ``, URLs, `\n` escapes).
      if (idx % 2 === 1 || !part) return part
      return part.replace(FORMULA_CANDIDATE_RE, (full) => {
        const leadingSpace = full.startsWith(' ') ? ' ' : ''
        const { expr, suffix } = trimCandidate(full)
        if (!isGenuineFormula(expr)) return full
        hasMatch = true
        changed = true
        return leadingSpace + formatMathForOpenuiString(expr) + suffix
      })
    })
    .join('')
  return { changed, nextRaw: rebuilt, hasMatch }
}

/**
 * Deterministically repair safe, mechanical issues before validation and rendering:
 * 1. Hoist unmutated computed `$var = @Call(...)` declarations to collision-free derived variables.
 * 2. Map non-ASCII object keys to ASCII identifiers (`f1`, `f2`, ...) and rewrite matching Table/Chart field refs.
 * 3. Rewrite `width: "NN%"` -> `flex: NN` on direct child calls inside `Row([...])` when `flex:` is absent.
 * 4. Rewrite non-standard `background: faint|muted` property tokens outside prose strings to `background: "surface"`.
 * 5. Wrap bare `plain-formula` equations inside prose strings in `$...$` so KaTeX renders them cleanly.
 * Idempotent: `autoFixProgram(autoFixProgram(p)) === autoFixProgram(p)`.
 */
export function autoFixProgram(program: string): string {
  if (typeof program !== 'string' || program.length === 0 || program.length > MAX_PROGRAM_CHARS) {
    return program
  }

  let current = program
  let scan = scanProgram(current)

  if (scan.hasStateDefaultExpression) {
    const next = fixComputedStateVars(current)
    if (next !== current && next.length <= MAX_PROGRAM_CHARS) {
      current = next
      scan = scanProgram(current)
    }
  }

  if (scan.hasNonAsciiObjectKey) {
    const next = fixNonAsciiObjectKeys(current)
    if (next !== current && next.length <= MAX_PROGRAM_CHARS) {
      current = next
      scan = scanProgram(current)
    }
  }

  const edits: TextEdit[] = [...scan.bgEdits, ...scan.rowWidthEdits]

  for (const s of scan.strings) {
    if (SKIP_FORMULA_CALLEES.has(s.callee)) continue
    const res = transformPlainFormulasInString(s.raw)
    if (res.changed) {
      edits.push({
        start: s.start + 1,
        end: s.end - 1,
        text: res.nextRaw,
      })
    }
  }

  if (edits.length === 0) return current
  const out = applyTextEdits(current, edits)
  return out.length > MAX_PROGRAM_CHARS ? current : out
}

/**
 * Unified normalization entrypoint shared by server validation, tool view, and chat tail.
 * Skips oversized inputs without scanning and remains idempotent across calls.
 */
export function normalizeOpenuiProgram(program: string): string {
  if (typeof program !== 'string') return ''
  if (program.length === 0 || program.length > MAX_PROGRAM_CHARS) return program
  return autoFixProgram(program)
}

export function lintProgram(program: string): Finding[] {
  if (typeof program !== 'string' || program.length === 0) return []
  if (program.length > MAX_PROGRAM_CHARS) {
    return [{ rule: 'program-too-large', hint: TOO_LARGE_HINT }]
  }

  const out: Finding[] = []
  const scan = scanProgram(program)

  if (scan.hasStateDefaultExpression) {
    out.push({ rule: 'state-default-expression', hint: RULE_HINTS['state-default-expression'] })
  }
  if (scan.hasPercentageWidthInFlex) {
    out.push({ rule: 'percentage-width-in-flex', hint: RULE_HINTS['percentage-width-in-flex'] })
  }
  if (scan.bgEdits.length > 0) {
    out.push({ rule: 'text-token-as-background', hint: RULE_HINTS['text-token-as-background'] })
  }
  if (scan.hasConicGradient) {
    out.push({ rule: 'conic-gradient', hint: RULE_HINTS['conic-gradient'] })
  }
  if (scan.hasNonAsciiObjectKey) {
    out.push({ rule: 'non-ascii-object-key', hint: RULE_HINTS['non-ascii-object-key'] })
  }

  for (const s of scan.strings) {
    if (SKIP_FORMULA_CALLEES.has(s.callee)) continue
    if (transformPlainFormulasInString(s.raw).hasMatch) {
      out.push({ rule: 'plain-formula', hint: PLAIN_FORMULA_HINT })
      break
    }
  }

  return out
}

/** Structural findings are worth an automatic retry; heuristics are not. */
const STRUCTURAL = new Set([
  'state-default-expression',
  'non-ascii-object-key',
  'unreferenced',
  'parse',
  'type-mismatch',
  'excess-args',
  'unknown-component',
  'unknown-function',
  'missing-prop',
])

export function needsAutoRetry(findings: Finding[]): boolean {
  return findings.some((f) => STRUCTURAL.has(f.rule))
}

export function describeFindings(findings: Finding[]): string {
  return findings.map((f) => `- ${f.rule}: ${f.hint}`).join('\n')
}

/**
 * Turn parser errors into a repair order the model can follow without guessing.
 */
export function repairOrder(findings: Finding[]): string {
  const lines = findings.map((f) => `- ${f.where ? `${f.where}: ` : ''}${f.hint}`)
  return [
    '你上一次渲染的 openui 程序有这些结构问题。只重写列出的语句，其余语句逐字保持不变，然后重新调用 render_ui：',
    ...lines,
  ].join('\n')
}

/** One parser error, stated in the terms the author needs. */
export function findingFromParseError(error: any): Finding {
  const code = String(error?.code ?? 'parse')
  const path = String(error?.path ?? '')
  const component = String(error?.component ?? '')
  const statement = String(error?.statementId ?? '')
  const where = [statement && `语句 ${statement}`, component && `${component}`, path && `参数 ${path}`]
    .filter(Boolean)
    .join(' · ')
  return {
    rule: code,
    where: where || undefined,
    hint: String(error?.hint ?? error?.message ?? code),
  }
}
