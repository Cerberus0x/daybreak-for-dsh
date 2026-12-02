/**
 * The entire DSH contact surface of this plugin, in one file.
 *
 * Everything below names a public, documented extension point. If DSH changes
 * its client contract in a future release, this is the only file to touch —
 * src/client-entry.tsx and the OpenUI library stay untouched.
 *
 * The three touchpoints:
 *   1. `dsh.client` in package.json  → the shell serves this bundle
 *   2. `ctx.slots.inject/register`   → `tool.call.toolview`, keyed by tool name
 *   3. `ctx.systemPrompt.section`    → the grammar block (host half)
 */

/** The wire name of the tool defined in lib/index.js. Kept in sync by hand. */
export const TOOL_NAME = 'render_ui'

/**
 * Render a tool call with a custom component.
 *
 * `ctx.slots.inject` defers the registration until the slot is declared by its
 * owning package (ui-tool) and unwinds it on unload — registering directly would
 * throw `slot "…" is not declared`.
 */
export function registerToolView(ctx: any, toolName: string, Component: any, inject?: (sessionId: string) => Record<string, unknown>) {
  ctx.slots.inject('tool.call.toolview', () =>
    ctx.slots.register(
      { name: 'tool.call.toolview', key: toolName, ...(inject === undefined ? {} : { inject }) },
      Component,
    ),
  )
}

/**
 * Read a tool call's arguments.
 *
 * `block.args` is a lazy reader that grows while the call's JSON arguments
 * stream in. It may be a getter value or a thunk depending on the phase, so
 * normalise both.
 */
export function readBlockArgs(block: any): Record<string, unknown> {
  if (!block) return {}
  const raw = typeof block.args === 'function' ? block.args() : block.args
  return raw && typeof raw === 'object' ? raw : {}
}

/** `preparing` and `start` both mean "the model is still writing". */
export function isStreamingPhase(phase: unknown): boolean {
  return phase === 'preparing' || phase === 'start'
}

/** Copy text without relying on the async Clipboard API alone. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {}
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

/**
 * Submit a follow-up turn from inside a rendered answer.
 *
 * The binding returned by `ctx.sessions.binding()` is the Chat projection, not the
 * controller, so it has no `prompt`. The controller's own call is the RPC below —
 * the same one `conversation.send()` makes (`prompt([{type:'text',text}], 'queue')`).
 * `remote.session` must be declared in `inject`, or cordis refuses the property.
 */
export async function submitTurn(
  ctx: any,
  sessionId: string,
  text: string,
): Promise<{ ok: boolean; error?: string }> {
  const content = [{ type: 'text', text }]
  try {
    const remote = ctx.remote?.session
    if (remote === undefined || typeof remote.prompt !== 'function') {
      return { ok: false, error: 'remote.session.prompt missing' }
    }
    const result = await remote.prompt({
      requestId: crypto.randomUUID(),
      sessionId,
      mode: 'queue',
      content,
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
    if (result !== undefined && result.ok === false) {
      const code = result.error?.code ?? 'unknown'
      const message = result.error?.message ?? ''
      return { ok: false, error: `${code}: ${String(message).slice(0, 120)}` }
    }
    return { ok: true }
  } catch (error: any) {
    return { ok: false, error: `remote: ${String(error?.message ?? error).slice(0, 140)}` }
  }
}
