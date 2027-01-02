/**
 * Seam 1 — Host-agnostic OpenUI action & state bridge.
 *
 * Isolates all Desktop/Web DSH calls (`remote.session.prompt`, clipboard,
 * `window.open`, per-card state persistence) behind a minimal `HostBridge`
 * interface so OpenUI cards and Companion surfaces can run inside DSH Desktop,
 * standalone mobile WebViews, or future independent apps without rewriting
 * card components.
 */
import { copyText as dshCopyText, submitTurn as dshSubmitTurn } from '../dsh-adapter.ts'
import { loadState as dshLoadState, saveState as dshSaveState } from '../state-store.ts'

export type ActionIntent =
  | { type: 'submit_turn'; text: string; formState?: unknown }
  | { type: 'insert_draft'; text: string }
  | { type: 'copy_text'; text: string }
  | { type: 'open_url'; url: string }

export type HostBridgeResult = {
  ok: boolean
  error?: string
  fallbackCopied?: boolean
}

export interface HostBridge {
  readonly kind: string
  submitTurn(text: string): Promise<HostBridgeResult>
  insertDraft(text: string): Promise<HostBridgeResult>
  copyText(text: string): Promise<boolean>
  openUrl(url: string): boolean
  loadState(cardId: string): Record<string, unknown> | undefined
  saveState(cardId: string, state: Record<string, unknown>): void
  dispatch(intent: ActionIntent, options?: { copyOnSubmitFailure?: boolean }): Promise<HostBridgeResult>
  toast?(message: string): void
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const SAFE_HTTP_URL_RE = /^https?:\/\//i

/**
 * Only allow `http:` and `https:` external links with no control characters.
 */
export function isSafeExternalUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return false
  return SAFE_HTTP_URL_RE.test(trimmed)
}

/**
 * Format an `@ToAssistant` message plus optional form key-value state.
 */
export function composeTurnText(text: string, formState?: unknown): string {
  const base = String(text ?? '')
  if (!formState || typeof formState !== 'object' || Array.isArray(formState)) return base
  const entries = Object.entries(formState as Record<string, unknown>)
  if (entries.length === 0) return base
  return `${base}\n\n${entries.map(([k, v]) => `${k}: ${String(v)}`).join('\n')}`
}

/**
 * Normalize an `@openuidev/react-lang` `onAction` event into a host-agnostic `ActionIntent`.
 */
export function toActionIntent(event: any): ActionIntent | null {
  const type = String(event?.type ?? '')
  if (type === 'continue_conversation') {
    return {
      type: 'submit_turn',
      text: composeTurnText(String(event?.humanFriendlyMessage ?? ''), event?.formState),
      ...(event?.formState !== undefined ? { formState: event.formState } : {}),
    }
  }
  if (type === 'CopyToClipboard') {
    return {
      type: 'copy_text',
      text: String(event?.params?.text ?? ''),
    }
  }
  if (type === 'open_url') {
    return {
      type: 'open_url',
      url: String(event?.params?.url ?? ''),
    }
  }
  return null
}

function defaultOpenExternal(url: string): boolean {
  if (!isSafeExternalUrl(url)) return false
  if (typeof window === 'undefined' || typeof window.open !== 'function') return false
  try {
    window.open(url.trim(), '_blank', 'noopener,noreferrer')
    return true
  } catch {
    return false
  }
}

export interface CustomHostBridgeImpl {
  kind?: string
  submitTurn?: (text: string) => Promise<HostBridgeResult>
  insertDraft?: (text: string) => Promise<HostBridgeResult>
  copyText?: (text: string) => Promise<boolean>
  openUrl?: (url: string) => boolean
  loadState?: (cardId: string) => Record<string, unknown> | undefined
  saveState?: (cardId: string, state: Record<string, unknown>) => void
  toast?: (message: string) => void
}

/**
 * Zero-DSH factory for standalone mobile WebViews, embedded widgets, or tests.
 */
export function createCustomHostBridge(impl: CustomHostBridgeImpl = {}): HostBridge {
  const kind = typeof impl.kind === 'string' && impl.kind.trim() ? impl.kind.trim() : 'custom'

  const submitTurn = async (text: string): Promise<HostBridgeResult> => {
    if (typeof impl.submitTurn === 'function') return impl.submitTurn(String(text ?? ''))
    return { ok: false, error: 'submit-unsupported' }
  }

  const insertDraft = async (text: string): Promise<HostBridgeResult> => {
    if (typeof impl.insertDraft === 'function') return impl.insertDraft(String(text ?? ''))
    if (typeof impl.submitTurn === 'function') return impl.submitTurn(String(text ?? ''))
    return { ok: false, error: 'insert-unsupported' }
  }

  const copyText = async (text: string): Promise<boolean> => {
    if (typeof impl.copyText === 'function') return Boolean(await impl.copyText(String(text ?? '')))
    return false
  }

  const openUrl = (url: string): boolean => {
    if (!isSafeExternalUrl(url)) return false
    const clean = String(url).trim()
    if (typeof impl.openUrl === 'function') return Boolean(impl.openUrl(clean))
    return defaultOpenExternal(clean)
  }

  const loadState = (cardId: string): Record<string, unknown> | undefined => {
    if (typeof impl.loadState === 'function') return impl.loadState(String(cardId ?? ''))
    return undefined
  }

  const saveState = (cardId: string, state: Record<string, unknown>): void => {
    if (typeof impl.saveState === 'function') impl.saveState(String(cardId ?? ''), state)
  }

  const dispatch = async (
    intent: ActionIntent,
    options?: { copyOnSubmitFailure?: boolean },
  ): Promise<HostBridgeResult> => {
    switch (intent.type) {
      case 'copy_text': {
        const ok = await copyText(intent.text)
        return ok ? { ok: true } : { ok: false, error: 'copy-failed' }
      }
      case 'open_url': {
        const ok = openUrl(intent.url)
        return ok ? { ok: true } : { ok: false, error: 'unsafe-or-unsupported-url' }
      }
      case 'insert_draft': {
        const res = await insertDraft(intent.text)
        if (!res.ok && options?.copyOnSubmitFailure) {
          const copied = await copyText(intent.text)
          return { ...res, fallbackCopied: copied }
        }
        return res
      }
      case 'submit_turn': {
        const res = await submitTurn(intent.text)
        if (!res.ok && options?.copyOnSubmitFailure) {
          const copied = await copyText(intent.text)
          return { ...res, fallbackCopied: copied }
        }
        return res
      }
    }
  }

  const bridge: HostBridge = {
    kind,
    submitTurn,
    insertDraft,
    copyText,
    openUrl,
    loadState,
    saveState,
    dispatch,
    ...(typeof impl.toast === 'function' ? { toast: impl.toast } : {}),
  }
  return bridge
}

export interface DshDesktopBridgeDeps {
  submitTurn?: (ctx: any, sessionId: string, text: string) => Promise<HostBridgeResult>
  copyText?: (text: string) => Promise<boolean>
  openUrl?: (url: string) => boolean
  loadState?: (sessionId: string, cardId: string) => Record<string, unknown> | undefined
  saveState?: (sessionId: string, cardId: string, state: Record<string, unknown>) => void
  toast?: (message: string) => void
}

/**
 * DSH Desktop/Web adapter delegating to `dsh-adapter.ts` and `state-store.ts`.
 */
export function createDshDesktopBridge(
  ctx: any,
  sessionId: string,
  deps: DshDesktopBridgeDeps = {},
): HostBridge {
  const sid = String(sessionId ?? '')
  const submitFn = deps.submitTurn ?? dshSubmitTurn
  const copyFn = deps.copyText ?? dshCopyText
  const openFn = deps.openUrl ?? defaultOpenExternal
  const loadFn = deps.loadState ?? dshLoadState
  const saveFn = deps.saveState ?? dshSaveState

  return createCustomHostBridge({
    kind: 'dsh-desktop',
    submitTurn: (text) => submitFn(ctx, sid, text),
    insertDraft: (text) => submitFn(ctx, sid, text),
    copyText: (text) => copyFn(text),
    openUrl: (url) => openFn(url),
    loadState: (cardId) => loadFn(sid, cardId),
    saveState: (cardId, state) => saveFn(sid, cardId, state),
    ...(typeof deps.toast === 'function' ? { toast: deps.toast } : {}),
  })
}
