/**
 * Browser half of the port: renders the model's `render_ui` call argument with
 * <Renderer>. Built by build.mjs into lib/client.js.
 *
 * Rendering is client-only on purpose: $variables live in a store that is
 * initialized in useEffect, so nothing meaningful is produced during SSR.
 */
import { Renderer } from '@openuidev/react-lang'
import { useCallback, useMemo, useState } from 'react'
import { useDevDiagnostics } from './client-settings'
import { TOOL_NAME, isStreamingPhase, readBlockArgs, registerToolView } from './dsh-adapter'
import { CardErrorBoundary, CardErrorFallback } from './error-boundary'
import { attachLocaleContext, t, useLocale } from './i18n'
import { MAX_PROGRAM_CHARS, normalizeOpenuiProgram } from './lint'
import { hasRenderableProgram, MotionGrow, UISkeleton } from './motion'
import { registerTail } from './openui-tail'
import { applyPanel } from './panel'
import { createDshDesktopBridge, toActionIntent } from './runtime/host-bridge'
import { applySettings } from './settings-page'
import { injectStyles } from './styles'
import { library } from './vendor/openui/library'

export const name = 'immersive-client'
export const inject = ['slots', 'sessions', 'uiConversation', 'remote', 'remote.session']

const VIEW_ERROR_REPAIR_PROMPT = '上一张交互卡片在渲染时出现异常，请修复程序结构后重新调用 render_ui。'

// Runs once, when the shell materializes this bundle.
injectStyles()

function OpenUIView(props: any) {
  const locale = useLocale()
  const devDiagnostics = useDevDiagnostics()
  const args = readBlockArgs(props.block)
  const program = typeof args.program === 'string' ? args.program : ''
  const streaming = isStreamingPhase(props.phase)
  const displayProgram = useMemo(
    () => (program.length > MAX_PROGRAM_CHARS ? program : streaming ? program : normalizeOpenuiProgram(program)),
    [program, streaming],
  )

  const [errors, setErrors] = useState<string[]>([])
  const [retrySeed, setRetrySeed] = useState(0)

  const sessionId = String(props.sessionId ?? '')
  const callId = String(props.block?.id ?? 'view')
  const ctx = props.ctx

  const hostBridge = useMemo(() => createDshDesktopBridge(ctx, sessionId), [ctx, sessionId])
  const initialState = useMemo(() => hostBridge.loadState(callId), [hostBridge, callId])
  const onStateUpdate = useCallback(
    (state: Record<string, unknown>) => hostBridge.saveState(callId, state),
    [hostBridge, callId],
  )

  const handleRetry = useCallback(() => {
    setErrors([])
    setRetrySeed((n) => n + 1)
  }, [])

  const handleAskFix = useCallback(() => {
    void hostBridge.submitTurn(VIEW_ERROR_REPAIR_PROMPT)
  }, [hostBridge])

  const onAction = useCallback((event: any) => {
    const intent = toActionIntent(event)
    if (!intent) return
    void hostBridge.dispatch(intent, { copyOnSubmitFailure: true })
  }, [hostBridge])

  if (program.length > MAX_PROGRAM_CHARS || displayProgram.length > MAX_PROGRAM_CHARS) {
    return (
      <MotionGrow className="dsh-openui-frame" streaming={streaming}>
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
    )
  }

  // OpenUI has no Markdown fallback: an empty or broken answer renders a calm
  // consumer-grade fallback card instead of a blank card or raw source dump.
  const renderable = hasRenderableProgram(displayProgram)
  const showFallback = !streaming && (errors.length > 0 || displayProgram.trim() === '')

  return (
    <MotionGrow className="dsh-openui-frame" streaming={streaming}>
      {streaming && !renderable ? (
        <UISkeleton label={t('tail.skeletonView', undefined, locale)} />
      ) : (
        <div className="dsh-openui" data-streaming={streaming ? 'true' : 'false'}>
          <CardErrorBoundary
            resetKey={`${callId}:${displayProgram}:${retrySeed}`}
            locale={locale}
            onAskFix={handleAskFix}
            rawFallback={displayProgram}
            devDiagnostics={devDiagnostics}
            dataOpenuiFallback
          >
            <Renderer
              key={retrySeed}
              response={displayProgram}
              library={library}
              isStreaming={streaming}
              initialState={initialState}
              onStateUpdate={onStateUpdate}
              onAction={onAction}
              onError={(list: any[]) => setErrors(list.map((e) => String(e.message ?? e)))}
            />
          </CardErrorBoundary>
          {showFallback ? (
            <div data-openui-fallback="true">
              <CardErrorFallback
                locale={locale}
                onRetry={handleRetry}
                onAskFix={handleAskFix}
                rawFallback={displayProgram}
                errorMessage={errors[0]}
                devDiagnostics={devDiagnostics}
              />
            </div>
          ) : null}
        </div>
      )}
    </MotionGrow>
  )
}

export function apply(ctx: any) {
  // Attach DSH optional locale service without placing it in top-level `inject`.
  try {
    ctx.effect(() => attachLocaleContext(ctx), 'immersive: locale context')
  } catch {
    attachLocaleContext(ctx)
  }
  // One plugin, three surfaces: the inline answer tail, the tool row, and the
  // conversation-scoped state panel. The panel imports Renderer directly now,
  // so the old `openuiRuntime` provide is gone with it.
  registerTail(ctx)
  registerToolView(ctx, TOOL_NAME, OpenUIView, (sessionId: string) => ({ sessionId, ctx }))
  applyPanel(ctx)
  applySettings(ctx)
}
