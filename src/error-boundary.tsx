/**
 * Shared consumer-grade React ErrorBoundary and fallback card for inline
 * OpenUI cards (`OpenUIChatNode` and `OpenUIView`).
 *
 * Auto-resets when `resetKey` (e.g. `callId` + `program`) changes, never leaks
 * raw OpenUI Lang code unless `devDiagnostics === true`, and offers clean
 * Retry / Ask-to-fix actions.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { getLocale, t, type AppLocale } from './i18n'

export interface CardErrorFallbackProps {
  locale?: AppLocale
  onRetry?: () => void
  onAskFix?: () => void
  rawFallback?: string
  errorMessage?: string
  devDiagnostics?: boolean
  dataOpenuiFallback?: boolean
}

export function CardErrorFallback({
  locale,
  onRetry,
  onAskFix,
  rawFallback,
  errorMessage,
  devDiagnostics = false,
  dataOpenuiFallback = false,
}: CardErrorFallbackProps) {
  const loc = locale ?? getLocale()
  const showRaw = devDiagnostics === true
  const diagnosticText = showRaw
    ? (typeof rawFallback === 'string' && rawFallback.trim().length > 0
        ? rawFallback
        : typeof errorMessage === 'string' && errorMessage.trim().length > 0
          ? errorMessage
          : '')
    : ''

  return (
    <div
      className="dsh-openui-error-card"
      role="status"
      data-openui-fallback={dataOpenuiFallback ? 'true' : undefined}
    >
      <div className="dsh-openui-error-title">
        {t('card.error.title', undefined, loc)}
      </div>
      <div className="dsh-openui-error-desc">
        {t('card.error.desc', undefined, loc)}
      </div>
      {(onRetry || onAskFix) ? (
        <div className="dsh-openui-error-actions">
          {onRetry ? (
            <button
              type="button"
              className="dsh-openui-error-btn"
              onClick={onRetry}
            >
              {t('card.error.retryBtn', undefined, loc)}
            </button>
          ) : null}
          {onAskFix ? (
            <button
              type="button"
              className="dsh-openui-error-btn is-primary"
              onClick={onAskFix}
            >
              {t('card.error.askFixBtn', undefined, loc)}
            </button>
          ) : null}
        </div>
      ) : null}
      {diagnosticText ? (
        <pre className="dsh-openui-error-raw">{diagnosticText}</pre>
      ) : null}
    </div>
  )
}

export interface CardErrorBoundaryProps {
  children: ReactNode
  resetKey?: string | number
  locale?: AppLocale
  onAskFix?: () => void
  rawFallback?: string
  devDiagnostics?: boolean
  dataOpenuiFallback?: boolean
}

interface CardErrorBoundaryState {
  error: Error | null
  lastResetKey: string | number | undefined
  retryCount: number
}

export class CardErrorBoundary extends Component<CardErrorBoundaryProps, CardErrorBoundaryState> {
  constructor(props: CardErrorBoundaryProps) {
    super(props)
    this.state = {
      error: null,
      lastResetKey: props.resetKey,
      retryCount: 0,
    }
  }

  static getDerivedStateFromError(error: Error): Partial<CardErrorBoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  static getDerivedStateFromProps(
    props: CardErrorBoundaryProps,
    state: CardErrorBoundaryState,
  ): Partial<CardErrorBoundaryState> | null {
    if (props.resetKey !== state.lastResetKey) {
      return {
        error: null,
        lastResetKey: props.resetKey,
      }
    }
    return null
  }

  componentDidCatch(error: Error, _info: ErrorInfo): void {
    try {
      console.warn('[dsh-openui] card render error:', error?.message ?? error)
    } catch {
      /* ignore console failures */
    }
  }

  private handleRetry = () => {
    this.setState((prev) => ({
      error: null,
      retryCount: prev.retryCount + 1,
    }))
  }

  render() {
    if (this.state.error !== null) {
      return (
        <CardErrorFallback
          locale={this.props.locale}
          onRetry={this.handleRetry}
          onAskFix={this.props.onAskFix}
          rawFallback={this.props.rawFallback}
          errorMessage={this.state.error.message}
          devDiagnostics={this.props.devDiagnostics}
          dataOpenuiFallback={this.props.dataOpenuiFallback}
        />
      )
    }
    return this.props.children
  }
}
