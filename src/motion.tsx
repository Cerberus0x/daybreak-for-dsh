import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

/**
 * Extract the `program` string from either complete JSON or an in-flight
 * streaming JSON fragment like `{"program":"root = Col([...])\nh = Title(\"Hi`.
 */
export function extractStreamingProgram(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.program === 'string') return parsed.program
  } catch {
    /* Fall through to incremental JSON string scanning during streaming. */
  }
  const match = /"program"\s*:\s*"/.exec(raw)
  if (!match) return ''
  let i = match.index + match[0].length
  let out = ''
  while (i < raw.length) {
    const ch = raw[i]
    if (ch === '"') break
    if (ch === '\\') {
      if (i + 1 >= raw.length) break
      const nxt = raw[i + 1]
      if (nxt === 'n') {
        out += '\n'
        i += 2
      } else if (nxt === 'r') {
        out += '\r'
        i += 2
      } else if (nxt === 't') {
        out += '\t'
        i += 2
      } else if (nxt === '"' || nxt === '\\' || nxt === '/') {
        out += nxt
        i += 2
      } else if (nxt === 'b') {
        out += '\b'
        i += 2
      } else if (nxt === 'f') {
        out += '\f'
        i += 2
      } else if (nxt === 'u') {
        if (i + 6 > raw.length) break
        const hex = raw.slice(i + 2, i + 6)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16))
          i += 6
        } else {
          break
        }
      } else {
        out += nxt
        i += 2
      }
    } else {
      out += ch
      i += 1
    }
  }
  return out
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

/**
 * Smoothly animates vertical height changes (`auto -> new px -> auto`) so
 * streaming cards and panel sections expand smoothly without snapping, while
 * never clipping focus outlines or popovers once settled.
 */
export function MotionGrow({
  children,
  className = '',
  active = true,
}: {
  children: ReactNode
  className?: string
  active?: boolean
}) {
  const outerRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const lastHeightRef = useRef<number | null>(null)
  const timerRef = useRef<number | null>(null)
  const rafRef = useRef<number | null>(null)

  useIsomorphicLayoutEffect(() => {
    const outer = outerRef.current
    const inner = innerRef.current
    if (!outer || !inner) return undefined

    const settle = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      outer.classList.remove('is-growing')
      outer.style.height = ''
    }

    if (!active || prefersReducedMotion() || typeof ResizeObserver !== 'function') {
      settle()
      lastHeightRef.current = inner.getBoundingClientRect().height
      return undefined
    }

    lastHeightRef.current = inner.getBoundingClientRect().height

    const ro = new ResizeObserver(() => {
      const next = Math.round(inner.getBoundingClientRect().height)
      const prev = lastHeightRef.current
      lastHeightRef.current = next
      if (prev === null || next <= 0 || Math.abs(next - prev) < 3) return
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current)
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        outer.style.height = `${Math.round(prev)}px`
        outer.classList.add('is-growing')
        void outer.getBoundingClientRect()
        outer.style.height = `${next}px`
        if (timerRef.current !== null) window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(settle, 340)
      })
    })

    const onEnd = (e: TransitionEvent) => {
      if (e.target === outer && e.propertyName === 'height') settle()
    }

    ro.observe(inner)
    outer.addEventListener('transitionend', onEnd)
    return () => {
      ro.disconnect()
      outer.removeEventListener('transitionend', onEnd)
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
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
