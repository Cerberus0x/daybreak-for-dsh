import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export interface StreamingProgramCursor {
  readonly phase: 'scan' | 'skip-string' | 'key' | 'after-key' | 'before-value' | 'in-program' | 'done'
  readonly stack: readonly ('{' | '[')[]
  readonly expectKey: boolean
  readonly keyBuf: string
  readonly escapeMode: 'none' | 'backslash' | 'unicode'
  readonly unicodeBuf: string
  readonly program: string
  readonly done: boolean
}

const INITIAL_CURSOR: StreamingProgramCursor = {
  phase: 'scan',
  stack: [],
  expectKey: true,
  keyBuf: '',
  escapeMode: 'none',
  unicodeBuf: '',
  program: '',
  done: false,
}

function isJsonWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
}

function isHexChar(ch: string): boolean {
  return (
    (ch >= '0' && ch <= '9') ||
    (ch >= 'a' && ch <= 'f') ||
    (ch >= 'A' && ch <= 'F')
  )
}

/**
 * Create a fresh incremental streaming JSON string extractor cursor for the
 * top-level `"program"` field of a `render_ui` tool-call argument payload.
 */
export function createStreamingProgramExtractor(): StreamingProgramCursor {
  return INITIAL_CURSOR
}

/**
 * Advance the incremental extractor across a new streaming chunk `delta`.
 * Strictly O(delta.length) per chunk, with no full-payload parsing and no
 * rescans from index 0. Returns an immutable cursor snapshot.
 */
export function advanceStreamingProgramExtractor(
  cursor: StreamingProgramCursor,
  delta: string,
): StreamingProgramCursor {
  if (!cursor) cursor = INITIAL_CURSOR
  if (cursor.done || typeof delta !== 'string' || delta.length === 0) return cursor

  let phase = cursor.phase
  let stack: ('{' | '[')[] | null = null
  const getStack = (): ('{' | '[')[] => {
    if (stack === null) stack = cursor.stack.slice()
    return stack
  }
  const stackLen = () => (stack === null ? cursor.stack.length : stack.length)
  const stackTop = () => {
    const s = stack === null ? cursor.stack : stack
    return s.length > 0 ? s[s.length - 1] : null
  }

  let expectKey = cursor.expectKey
  let keyBuf = cursor.keyBuf
  let escapeMode = cursor.escapeMode
  let unicodeBuf = cursor.unicodeBuf
  let appended = ''

  for (let i = 0; i < delta.length; i += 1) {
    const ch = delta[i]

    if (phase === 'done') break

    if (phase === 'in-program') {
      if (escapeMode === 'unicode') {
        if (isHexChar(ch)) {
          unicodeBuf += ch
          if (unicodeBuf.length === 4) {
            appended += String.fromCharCode(parseInt(unicodeBuf, 16))
            unicodeBuf = ''
            escapeMode = 'none'
          }
          continue
        }
        // Invalid unicode escape: recover without losing the current char.
        unicodeBuf = ''
        escapeMode = 'none'
      }

      if (escapeMode === 'backslash') {
        escapeMode = 'none'
        if (ch === 'n') appended += '\n'
        else if (ch === 'r') appended += '\r'
        else if (ch === 't') appended += '\t'
        else if (ch === '"' || ch === '\\' || ch === '/') appended += ch
        else if (ch === 'b') appended += '\b'
        else if (ch === 'f') appended += '\f'
        else if (ch === 'u') {
          escapeMode = 'unicode'
          unicodeBuf = ''
        } else {
          appended += ch
        }
        continue
      }

      if (ch === '"') {
        phase = 'done'
        break
      }
      if (ch === '\\') {
        escapeMode = 'backslash'
        continue
      }
      appended += ch
      continue
    }

    if (phase === 'skip-string') {
      if (escapeMode === 'backslash') {
        escapeMode = 'none'
      } else if (ch === '\\') {
        escapeMode = 'backslash'
      } else if (ch === '"') {
        phase = 'scan'
      }
      continue
    }

    if (phase === 'key') {
      if (escapeMode === 'backslash') {
        escapeMode = 'none'
        if (keyBuf.length < 16) keyBuf += ch
        continue
      }
      if (ch === '\\') {
        escapeMode = 'backslash'
        continue
      }
      if (ch === '"') {
        expectKey = false
        if (keyBuf === 'program') {
          phase = 'after-key'
        } else {
          phase = 'scan'
        }
        keyBuf = ''
        continue
      }
      if (keyBuf.length < 16) keyBuf += ch
      continue
    }

    if (phase === 'after-key') {
      if (isJsonWs(ch)) continue
      if (ch === ':') {
        phase = 'before-value'
        continue
      }
      phase = 'scan'
      // Fall through to re-process `ch` in scan phase.
    }

    if (phase === 'before-value') {
      if (isJsonWs(ch)) continue
      if (ch === '"') {
        phase = 'in-program'
        escapeMode = 'none'
        unicodeBuf = ''
        continue
      }
      phase = 'scan'
      // Fall through to re-process `ch` in scan phase (e.g. non-string value).
    }

    // phase === 'scan'
    if (ch === '{') {
      const s = getStack()
      s.push('{')
      if (s.length === 1) expectKey = true
    } else if (ch === '}') {
      const s = getStack()
      if (s.length > 0 && s[s.length - 1] === '{') s.pop()
      if (s.length === 1 && s[0] === '{') expectKey = false
    } else if (ch === '[') {
      const s = getStack()
      s.push('[')
    } else if (ch === ']') {
      const s = getStack()
      if (s.length > 0 && s[s.length - 1] === '[') s.pop()
    } else if (ch === ',') {
      if (stackLen() === 1 && stackTop() === '{') expectKey = true
    } else if (ch === ':') {
      if (stackLen() === 1 && stackTop() === '{') expectKey = false
    } else if (ch === '"') {
      const atTopObject = stackLen() === 0 || (stackLen() === 1 && stackTop() === '{')
      if (atTopObject && expectKey) {
        phase = 'key'
        keyBuf = ''
        escapeMode = 'none'
      } else {
        phase = 'skip-string'
        escapeMode = 'none'
      }
    }
  }

  return {
    phase,
    stack: stack === null ? cursor.stack : stack,
    expectKey,
    keyBuf,
    escapeMode,
    unicodeBuf,
    program: appended.length > 0 ? cursor.program + appended : cursor.program,
    done: phase === 'done',
  }
}

/**
 * Extract the `program` string from either complete JSON or an in-flight
 * streaming JSON fragment like `{"program":"root = Col([...])\nh = Title(\"Hi`.
 *
 * Backed by the incremental streaming JSON string scanner (no throwing parser
 * on incomplete strings).
 */
export function extractStreamingProgram(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  return advanceStreamingProgramExtractor(INITIAL_CURSOR, raw).program
}

/**
 * True once the program has a `root = ...` line complete enough for OpenUI
 * `<Renderer>` to draw meaningful components without flashing empty.
 */
export function hasRenderableProgram(program: string): boolean {
  if (typeof program !== 'string') return false
  const idx = program.search(/(?:^|\n)\s*root\s*=/)
  if (idx < 0) return false
  const tail = program.slice(idx)
  if (tail.includes('\n')) return true
  const open = tail.indexOf('(')
  const close = tail.indexOf(')')
  return open >= 0 && close > open
}

export function UISkeleton({
  label = '正在生成交互界面…',
  compact = false,
}: {
  label?: string
  compact?: boolean
}) {
  return (
    <div
      className={`ic-ui-skeleton${compact ? ' is-compact' : ''}`}
      role="status"
      aria-live="polite"
    >
      <div className="ic-skel-head">
        <span className="ic-live-dot" aria-hidden="true" />
        <span>{label}</span>
      </div>
      <div className="ic-skel-bars" aria-hidden="true">
        <div className="ic-skel-bar" style={{ width: compact ? '78%' : '56%' }} />
        <div className="ic-skel-bar" style={{ width: compact ? '94%' : '88%' }} />
        <div className="ic-skel-bar" style={{ width: compact ? '62%' : '70%' }} />
      </div>
    </div>
  )
}

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function readObservedHeight(entry: ResizeObserverEntry | undefined): number | null {
  if (!entry) return null
  const borderBox = entry.borderBoxSize
  if (borderBox && borderBox.length > 0 && typeof borderBox[0]?.blockSize === 'number') {
    const h = borderBox[0].blockSize
    if (Number.isFinite(h)) return Math.round(h)
  }
  const rectHeight = entry.contentRect?.height
  if (typeof rectHeight === 'number' && Number.isFinite(rectHeight)) {
    return Math.round(rectHeight)
  }
  return null
}

/**
 * Smoothly animates vertical height changes (`auto -> new px -> auto`) so
 * streaming cards and panel sections expand smoothly without snapping, while
 * avoiding forced synchronous reflow inside ResizeObserver and never clipping
 * focus outlines or popovers once settled.
 */
export function MotionGrow({
  children,
  className = '',
  active = true,
  streaming = false,
}: {
  children: ReactNode
  className?: string
  active?: boolean
  streaming?: boolean
}) {
  const outerRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const committedHeightRef = useRef<number | null>(null)
  const pendingHeightRef = useRef<number | null>(null)
  const isGrowingRef = useRef(false)
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming
  const timerRef = useRef<number | null>(null)
  const raf1Ref = useRef<number | null>(null)
  const raf2Ref = useRef<number | null>(null)

  useIsomorphicLayoutEffect(() => {
    const outer = outerRef.current
    const inner = innerRef.current
    if (!outer || !inner) return undefined

    const cancelPendingFrames = () => {
      if (raf1Ref.current !== null) {
        window.cancelAnimationFrame(raf1Ref.current)
        raf1Ref.current = null
      }
      if (raf2Ref.current !== null) {
        window.cancelAnimationFrame(raf2Ref.current)
        raf2Ref.current = null
      }
    }

    const settle = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      isGrowingRef.current = false
      outer.classList.remove('is-growing')
      outer.style.height = ''
    }

    const scheduleSettle = () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(settle, streamingRef.current ? 360 : 340)
    }

    if (!active || prefersReducedMotion() || typeof ResizeObserver !== 'function') {
      cancelPendingFrames()
      settle()
      committedHeightRef.current = inner.offsetHeight > 0 ? Math.round(inner.offsetHeight) : null
      return undefined
    }

    if (committedHeightRef.current === null && inner.offsetHeight > 0) {
      committedHeightRef.current = Math.round(inner.offsetHeight)
    }

    const flushResize = () => {
      raf1Ref.current = null
      const target = pendingHeightRef.current
      const from = committedHeightRef.current
      if (target === null || target <= 0) return
      if (from === null) {
        committedHeightRef.current = target
        return
      }
      if (Math.abs(target - from) < 3) {
        committedHeightRef.current = target
        return
      }

      if (isGrowingRef.current) {
        outer.style.height = `${target}px`
        committedHeightRef.current = target
        scheduleSettle()
        return
      }

      // Pin starting height on frame 1 and transition to target on frame 2:
      // completely eliminates forced synchronous layout flushes inside rAF.
      outer.style.height = `${Math.round(from)}px`
      outer.classList.add('is-growing')
      isGrowingRef.current = true

      if (raf2Ref.current !== null) window.cancelAnimationFrame(raf2Ref.current)
      raf2Ref.current = window.requestAnimationFrame(() => {
        raf2Ref.current = null
        const latest = pendingHeightRef.current ?? target
        outer.style.height = `${latest}px`
        committedHeightRef.current = latest
        scheduleSettle()
      })
    }

    const ro = new ResizeObserver((entries) => {
      const next = readObservedHeight(entries[entries.length - 1])
      if (next === null || next <= 0) return
      if (committedHeightRef.current === null) {
        committedHeightRef.current = next
        return
      }
      pendingHeightRef.current = next
      if (raf1Ref.current === null) {
        raf1Ref.current = window.requestAnimationFrame(flushResize)
      }
    })

    const onEnd = (e: TransitionEvent) => {
      if (e.target === outer && e.propertyName === 'height') settle()
    }

    ro.observe(inner)
    outer.addEventListener('transitionend', onEnd)
    return () => {
      ro.disconnect()
      outer.removeEventListener('transitionend', onEnd)
      cancelPendingFrames()
      settle()
    }
  }, [active])

  return (
    <div ref={outerRef} className={`dsh-openui-grow${className ? ' ' + className : ''}`}>
      <div ref={innerRef} className="dsh-openui-grow-inner">
        {children}
      </div>
    </div>
  )
}
