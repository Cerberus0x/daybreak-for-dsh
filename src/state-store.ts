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

function key(sessionId: string, callId: string) {
  return `${PREFIX}${sessionId}:${callId}`
}

export function loadState(sessionId: string, callId: string): Record<string, unknown> | undefined {
  try {
    const raw = localStorage.getItem(key(sessionId, callId))
    if (raw === null) return undefined
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

export function saveState(sessionId: string, callId: string, state: Record<string, unknown>) {
  try {
    if (state === null || typeof state !== 'object' || Object.keys(state).length === 0) {
      localStorage.removeItem(key(sessionId, callId))
      return
    }
    localStorage.setItem(key(sessionId, callId), JSON.stringify(state))
  } catch {
    // Storage full or disabled: the answer still works, it just forgets.
  }
}
