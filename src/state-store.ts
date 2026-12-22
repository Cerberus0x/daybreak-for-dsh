/**
 * Per-answer UI state, kept across re-renders and page reloads.
 *
 * OpenUI keeps `$variables` in a store the Renderer owns; without this the sliders
 * reset whenever the turn re-renders or the page is refreshed. The Renderer exposes
 * `initialState` / `onStateUpdate` for exactly this, so we only add the storage.
 *
 * Keyed by session + call, because a re-run of the same question is a different
 * answer with different variables. Values must be JSON-safe; anything else is
 * dropped rather than stored half-way.
 */
const PREFIX = 'dsh-openui:v1:'
const memoryCache = new Map<string, Record<string, unknown>>()

function key(sessionId: string, callId: string) {
  return `${PREFIX}${sessionId}:${callId}`
}

export function loadState(sessionId: string, callId: string): Record<string, unknown> | undefined {
  const storageKey = key(sessionId, callId)
  const cached = memoryCache.get(storageKey)
  if (cached !== undefined) return cached

  try {
    if (typeof localStorage === 'undefined') return undefined
    const raw = localStorage.getItem(storageKey)
    if (raw === null) return undefined
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      memoryCache.set(storageKey, record)
      return record
    }
    return undefined
  } catch {
    return undefined
  }
}

export function saveState(sessionId: string, callId: string, state: Record<string, unknown>) {
  const storageKey = key(sessionId, callId)
  if (state === null || typeof state !== 'object' || Array.isArray(state) || Object.keys(state).length === 0) {
    memoryCache.delete(storageKey)
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(storageKey)
    } catch {
      // Storage disabled or unavailable.
    }
    return
  }

  const snapshot = { ...state }
  memoryCache.set(storageKey, snapshot)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(storageKey, JSON.stringify(snapshot))
    }
  } catch {
    // Storage full or disabled: keep working in-memory for the active session.
  }
}
