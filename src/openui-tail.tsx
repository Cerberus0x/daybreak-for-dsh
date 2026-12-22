/**
 * Renders the turn's `render_ui` program live in the conversation stream.
 *
 * Uses `conversation.chat.node` (`groupTree: 'turn'`, `visibility: 'visible'`)
 * so cards stream in real time from the very first `tool-call-delta`, stay
 * outside process folding, and suppress rejected pre-validation drafts once
 * `tool/result` confirms the server sent a same-turn repair instruction.
 */
import { Renderer } from '@openuidev/react-lang'
import { useCallback, useMemo, useState } from 'react'
import { useDevDiagnostics } from './client-settings'
import { copyText, submitTurn } from './dsh-adapter'
import { CardErrorBoundary } from './error-boundary'
import { t, useLocale } from './i18n'
import {
  findingFromParseError,
  lintProgram,
  MAX_PROGRAM_CHARS,
  normalizeOpenuiProgram,
  repairOrder,
  type Finding,
} from './lint'
import { LintNotice } from './lint-notice'
import {
  advanceStreamingProgramExtractor,
  createStreamingProgramExtractor,
  extractStreamingProgram,
  hasRenderableProgram,
  MotionGrow,
  UISkeleton,
} from './motion'
import { loadState, saveState } from './state-store'
import { library } from './vendor/openui/library'

export const OPENUI_KIND = 'openui'
export const PLUGIN_ID = '@local/dsh-openui'

const CARD_ERROR_REPAIR_PROMPT = '上一张交互卡片在渲染时出现异常，请修复程序结构后重新调用 render_ui。'

function readToolResultText(message: any): string {
  const parts = Array.isArray(message?.content) ? message.content : []
  return parts
    .map((part: any) => (part && typeof part.text === 'string' ? part.text : ''))
    .join('\n')
}

function applyOpenuiEvent(state: any, event: any) {
  if (!event) return state
  if (event.type === 'tool/call') {
    const data = event.data
    const rawArgs = typeof data?.arguments === 'string' ? data.arguments : ''
    const name = String(data?.name ?? state?.name ?? '')
    return {
      callId: String(data?.callId ?? state?.callId ?? ''),
      name,
      cursor: null,
      program: name === 'render_ui' ? extractStreamingProgram(rawArgs) : '',
      streaming: false,
      rejected: false,
    }
  }
  if (event.type === 'tool/result') {
    const msg = event.data?.message
    const text = readToolResultText(msg)
    const rejected =
      Boolean(msg?.isError) ||
      Boolean(event.data?.error) ||
      text.includes('render_ui 校验未通过') ||
      text.includes('已达到自动修正次数上限')
    return {
      ...(state || {}),
      callId: String(msg?.source?.callId ?? state?.callId ?? ''),
      streaming: false,
      rejected,
    }
  }
  if (event.type === 'assistant/live-chunk') {
    const chunk = event.data?.chunk
    if (!chunk) return state
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
      const rawArgs = typeof chunk.block.arguments === 'string' ? chunk.block.arguments : ''
      const name = String(chunk.block.name ?? state?.name ?? '')
      const program =
        name !== 'render_ui'
          ? ''
          : rawArgs.length > 0
            ? extractStreamingProgram(rawArgs)
            : String(state?.program ?? '')
      return {
        callId: String(chunk.block.id ?? state?.callId ?? ''),
        name,
        cursor: state?.cursor ?? null,
        program,
        streaming: false,
        rejected: Boolean(state?.rejected),
      }
    }
    if (chunk.type === 'tool-call-delta') {
      const name = typeof chunk.name === 'string' && chunk.name.length > 0 ? chunk.name : String(state?.name ?? '')
      const delta = typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''
      const shouldScan = name === '' || name === 'render_ui'
      const prevCursor = state?.cursor ?? createStreamingProgramExtractor()
      const nextCursor = shouldScan ? advanceStreamingProgramExtractor(prevCursor, delta) : prevCursor
      return {
        callId: String(chunk.id ?? state?.callId ?? ''),
        name,
        cursor: nextCursor,
        program: name === 'render_ui' ? nextCursor.program : '',
        streaming: true,
        rejected: false,
      }
    }
  }
  return state
}

export const openuiDefinition: any = {
  kind: OPENUI_KIND,
  target: 'chat',

  match(event: any) {
    if (event?.type === 'assistant/live-chunk') {
      const chunk = event.data?.chunk
      if (chunk?.type === 'tool-call-delta' && chunk.id != null) {
        return { id: String(chunk.id), role: 'start' }
      }
      if (chunk?.type === 'block-end' && chunk.block?.type === 'tool-call' && chunk.block.name === 'render_ui') {
        return { id: String(chunk.block.id), role: 'start' }
      }
      return null
    }
    if (event?.type === 'tool/call') {
      const data = event.data
      if (!data || data.name !== 'render_ui') return null
      return { id: String(data.callId), role: 'start' }
    }
    if (event?.type === 'tool/result') {
      const callId = event.data?.message?.source?.callId
      if (callId == null || callId === '') return null
      return { id: String(callId), role: 'update' }
    }
    return null
  },

  publication(match: any) {
    return match?.event?.type === 'assistant/live-chunk' ? 'animation-frame' : 'immediate'
  },

  start(_context: any, match: any) {
    return applyOpenuiEvent(
      {
        callId: '',
        name: '',
        cursor: createStreamingProgramExtractor(),
        program: '',
        streaming: false,
        rejected: false,
      },
      match.event,
    )
  },

  update(context: any, match: any) {
    return applyOpenuiEvent(context.state, match.event)
  },

  buildViewNode(context: any) {
    const start = context.start ?? context.matches?.[0]
    const state = context.state ?? (start === undefined ? undefined : applyOpenuiEvent(null, start.event))
    if (!state || state.name !== 'render_ui' || state.rejected === true || start === undefined) return null
    return {
      key: context.key,
      kind: OPENUI_KIND,
      id: context.id,
      target: 'chat',
      anchorSeq: start.event.seq,
      location: start.location,
      visibility: 'visible',
      groupTree: 'turn',
      data: {
        callId: state.callId,
        program: state.program,
        streaming: Boolean(state.streaming),
      },
    }
  },
}

function OpenUIChatNode(props: any) {
  const locale = useLocale()
  const devDiagnostics = useDevDiagnostics()
  const sessionId = String(props.sessionId ?? '')
  const ctx = props.ctx
  const data = props.node?.data
  const callId = String(data?.callId ?? props.node?.id ?? 'ui')
  const program = String(data?.program ?? '')
  const streaming = Boolean(data?.streaming)

  const displayProgram = useMemo(
    () => (program.length > MAX_PROGRAM_CHARS ? program : streaming ? program : normalizeOpenuiProgram(program)),
    [program, streaming],
  )
  const initialState = useMemo(() => loadState(sessionId, callId), [sessionId, callId])
  const handleStateUpdate = useCallback(
    (state: Record<string, unknown>) => saveState(sessionId, callId, state),
    [sessionId, callId],
  )

  const [status, setStatus] = useState('')
  const [findings, setFindings] = useState<Finding[]>([])

  const handleAskFix = useCallback(() => {
    setStatus(t('tail.fixing', undefined, locale))
    const order = findings.length > 0 ? repairOrder(findings) : CARD_ERROR_REPAIR_PROMPT
    void submitTurn(ctx, sessionId, order).then((r) => {
      setStatus(t(r.ok ? 'tail.fixSent' : 'tail.fixFailed', undefined, locale))
      setFindings([])
    })
  }, [ctx, sessionId, findings, locale])

  const handleParseResult = useCallback(
    (result: any) => {
      if (streaming) {
        setFindings([])
        return
      }
      const next = [...lintProgram(displayProgram)]
      for (const e of result?.meta?.errors ?? []) next.push(findingFromParseError(e))
      for (const name of result?.meta?.orphaned ?? []) {
        next.push({ rule: 'unreferenced', hint: t('tail.unreferencedHint', { name }, locale) })
      }
      setFindings(next)
    },
    [streaming, displayProgram, locale],
  )

  const handleAction = useCallback(
    async (event: any) => {
      const type = String(event?.type ?? '?')
      console.log('[dsh-openui] action', type)
      if (type === 'CopyToClipboard') {
        const ok = await copyText(String(event.params?.text ?? ''))
        setStatus(t(ok ? 'tail.copied' : 'tail.copyFailed', undefined, locale))
        return
      }
      if (type === 'open_url') {
        const url = String(event.params?.url ?? '')
        if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer')
        return
      }
      if (type !== 'continue_conversation') return
      const form = event.formState
      const extra =
        form && typeof form === 'object' && Object.keys(form).length > 0
          ? '\n\n' + Object.entries(form).map(([k, v]) => `${k}: ${String(v)}`).join('\n')
          : ''
      const text = String(event.humanFriendlyMessage ?? '') + extra
      setStatus(t('tail.sending', undefined, locale))
      const result = await submitTurn(ctx, sessionId, text)
      if (result.ok) {
        setStatus(t('tail.sent', undefined, locale))
        return
      }
      const copied = await copyText(text)
      setStatus(t(copied ? 'tail.sendCopiedFallback' : 'tail.sendFailed', undefined, locale))
    },
    [ctx, sessionId, locale],
  )

  if (!data) return null

  if (program.length > MAX_PROGRAM_CHARS || displayProgram.length > MAX_PROGRAM_CHARS) {
    return (
      <div className="dsh-openui-tail">
        <MotionGrow className="dsh-openui-frame" key={callId} streaming={streaming}>
          <div
            className="dsh-openui dsh-openui-oversized"
            data-openui-oversized="true"
            data-streaming={streaming ? 'true' : 'false'}
            role="status"
            style={{
              fontSize: 12,
              lineHeight: 1.5,
              padding: '10px 12px',
              borderRadius: 10,
              border: '1px solid var(--dsw-alias-border-l2, #e5e5e5)',
              background: 'var(--dsw-alias-bg-layer-1, #f7f7f7)',
              color: 'var(--dsw-alias-label-secondary, #5a5a5a)',
            }}
          >
            {t('tail.programTooLarge', { max: MAX_PROGRAM_CHARS }, locale)}
          </div>
        </MotionGrow>
      </div>
    )
  }

  const renderable = hasRenderableProgram(displayProgram)

  return (
    <div className="dsh-openui-tail">
      <MotionGrow className="dsh-openui-frame" key={callId} streaming={streaming}>
        {streaming && !renderable ? (
          <UISkeleton label={t('tail.skeletonCard', undefined, locale)} />
        ) : (
          <div className="dsh-openui" data-streaming={streaming ? 'true' : 'false'}>
            {streaming ? (
              <div className="dsh-openui-live-pill">
                <span className="ic-live-dot" aria-hidden="true" />
                <span>{t('tail.streamingPill', undefined, locale)}</span>
              </div>
            ) : null}
            <CardErrorBoundary
              resetKey={`${callId}:${displayProgram}`}
              locale={locale}
              onAskFix={handleAskFix}
              rawFallback={displayProgram}
              devDiagnostics={devDiagnostics}
            >
              <Renderer
                response={displayProgram}
                library={library}
                isStreaming={streaming}
                initialState={initialState}
                onStateUpdate={handleStateUpdate}
                onParseResult={handleParseResult}
                onAction={handleAction}
              />
            </CardErrorBoundary>
          </div>
        )}
      </MotionGrow>
      {status === '' ? null : (
        <div style={{ fontSize: 12, opacity: 0.65, marginTop: 6 }} data-openui-status>
          {status}
        </div>
      )}
      {!streaming && devDiagnostics && findings.length > 0 ? (
        <LintNotice
          findings={findings}
          onFix={handleAskFix}
        />
      ) : null}
    </div>
  )
}

function EmptyTail() {
  return null
}

export function registerTail(ctx: any) {
  try {
    ctx.effect(() => ctx.uiConversation.events.register(openuiDefinition), 'openui: conversation definition')
  } catch (error) {
    console.warn('[dsh-openui] conversation definition not registered', error)
    return
  }

  try {
    ctx.slots.inject('conversation.chat.node', () =>
      ctx.slots.register(
        {
          name: 'conversation.chat.node',
          key: OPENUI_KIND,
          inject: (sessionId: string) => ({ sessionId, ctx }),
        },
        OpenUIChatNode,
      ),
    )
  } catch (error) {
    console.warn('[dsh-openui] chat node not registered', error)
  }

  try {
    ctx.slots.inject('conversation.chat.turnTail', () =>
      ctx.slots.register(
        {
          name: 'conversation.chat.turnTail',
          id: PLUGIN_ID,
          inject: () => ({}),
        },
        EmptyTail,
      ),
    )
  } catch (error) {
    console.warn('[dsh-openui] turnTail not registered', error)
  }
}
