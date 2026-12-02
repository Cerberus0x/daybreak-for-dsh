/**
 * One plugin, three surfaces.
 *
 *   render_ui      draw a one-off interface inside the reply      (openui half)
 *   immersive_*    keep a long-lived ledger for this conversation (ledger half)
 *   shell.overlay  the panel that renders that ledger             (client half)
 *
 * Both halves wait on their own services, so a host that offers only one of
 * them still gets the other instead of a pending fiber.
 */
import { registerOpenui } from './server/openui.js'
import { registerLedger } from './server/ledger.js'

export const name = 'immersive'
export const inject: string[] = []

export function apply(ctx: any): void {
  registerOpenui(ctx)
  registerLedger(ctx)
}
