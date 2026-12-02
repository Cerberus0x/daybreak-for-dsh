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

const RULE_HINTS = {
  'state-default-expression': '$ 变量默认值只能是字面量；把 @ 调用写成不带 $ 的推导语句',
  'percentage-width-in-flex': 'Row 里用 flex 权重代替百分比 width',
  'text-token-as-background': '背景用 hex 或 info/success/warning/surface，faint/muted 只用于文字',
  'conic-gradient': 'HtmlView 里 conic-gradient 不生效，改用 Chart donut',
  'non-ascii-object-key': '对象 key 必须用 ASCII（month/name/value）；中文 key 会被解析成 "?"，Chart 和 Table 读不到列，结果是全 0 或空表',
} as const

const PLAIN_FORMULA_HINT = '公式要用 $…$ 或 Math()，纯文本公式不会渲染'
const TOO_LARGE_HINT = `OpenUI 程序长度超出上限（最多 ${MAX_PROGRAM_CHARS} 字符），请精简卡片内容`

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

type ScanResult = {
  strings: ScannedString[]
  bgEdits: TextEdit[]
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
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    (ch >= '\u4e00' && ch <= '\u9fa5')
  )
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
  if (p < n && program[p] === '"') p += 1
  const digitStart = p
  while (p < n && isAsciiDigit(program[p])) p += 1
  if (p === digitStart) return false
  if (p < n && program[p] === '.' && p + 1 < n && isAsciiDigit(program[p + 1])) {
    p += 1
    while (p < n && isAsciiDigit(program[p])) p += 1
  }
  return p < n && program[p] === '%'
}

function isPropertyValueBoundary(program: string, idx: number): boolean {
  const next = skipWsAndLineComments(program, idx)
  if (next >= program.length) return true
  const ch = program[next]
  return ch === ',' || ch === '}'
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
  const delims: { kind: '(' | '[' | '{'; expectKey: boolean }[] = []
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

      if (wasKey && q.raw === 'background') {
        const afterKey = skipWsAndLineComments(program, q.end)
        if (afterKey < n && program[afterKey] === ':') {
          i = inspectBackgroundValue(afterKey + 1)
          continue
        }
      }

      if (ch === '"') {
        strings.push({ start: i, end: q.end, raw: q.raw, callee })
      }
      i = q.end
      continue
    }

    if (ch === '(') {
      delims.push({ kind: '(', expectKey: false })
      calleeStack.push(lastIdent)
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === ')') {
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      if (top && top.kind === '(') {
        delims.pop()
        calleeStack.pop()
      }
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === '[') {
      delims.push({ kind: '[', expectKey: false })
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
      delims.push({ kind: '{', expectKey: true })
      lastIdent = ''
      atLineStart = false
      i += 1
      continue
    }
    if (ch === '}') {
      const top = delims.length > 0 ? delims[delims.length - 1] : null
      if (top && top.kind === '{') delims.pop()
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
        if (inObjectKeyPos && /[\u4e00-\u9fa5]/.test(word)) {
          hasNonAsciiObjectKey = true
        }
        if (word === 'width') {
          const valStart = skipWsAndLineComments(program, afterKey + 1)
          if (matchesPercentageAfterColon(program, valStart)) {
            hasPercentageWidthInFlex = true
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
    hasStateDefaultExpression,
    hasPercentageWidthInFlex,
    hasConicGradient,
    hasNonAsciiObjectKey,
  }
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
 * 1. Rewrite non-standard `background: faint|muted` property tokens outside prose strings to `background: "surface"`.
 * 2. Wrap bare `plain-formula` equations inside prose strings in `$...$` so KaTeX renders them cleanly.
 * Idempotent: `autoFixProgram(autoFixProgram(p)) === autoFixProgram(p)`.
 */
export function autoFixProgram(program: string): string {
  if (typeof program !== 'string' || program.length === 0 || program.length > MAX_PROGRAM_CHARS) {
    return program
  }

  const scan = scanProgram(program)
  const edits: TextEdit[] = scan.bgEdits.slice()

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

  if (edits.length === 0) return program
  edits.sort((a, b) => a.start - b.start)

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
