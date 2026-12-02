/**
 * Render one OpenUI program through the built bundle, without booting DSH.
 *
 *   node scripts/render-program.mjs fixtures/sample-panel.openui.txt
 *
 * Use it as the regression gate after touching the library, the prompt options
 * or the bundle build. It answers two questions at once:
 *   - does the shipped bundle still export a working tool view, and
 *   - does this program still render, and how much DOM does it produce.
 *
 * Empty inputs, invisible/zero-text outputs, or wrapper-only / error-fallback
 * outputs must fail non-zero rather than passing silently.
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const file = process.argv[2]
if (!file) {
  console.error('usage: node scripts/render-program.mjs <program.txt>')
  process.exit(2)
}

const program = readFileSync(file, 'utf8')
if (program.trim().length === 0) {
  console.error('FAIL: input program is empty')
  process.exit(1)
}

const require = createRequire(new URL('../package.json', import.meta.url))
let captured
globalThis.window = {
  __ModuleLoader__: { load: (m) => { captured = m } },
  dispatchEvent: () => {},
  setTimeout: () => 0,
  clearTimeout: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  location: { reload: () => {} },
}

await import('../lib/client.js')
if (!captured) throw new Error('bundle did not register with the module loader')

const mod = captured.factory(require)
let view
mod.apply({
  slots: {
    inject: (_name, fn) => fn(),
    register: (opts, Component) => { if (opts && opts.name === 'tool.call.toolview') view = Component },
  },
  // Turn-tail registration is guarded, but the services are absent here.
  sessions: { binding: () => undefined },
  uiConversation: { events: { register: () => () => {} }, binding: () => ({ target: () => ({}) }) },
  effect: (fn) => fn(),
  inject: (_deps, cb) => { try { cb({}) } catch {} },
})

if (typeof view !== 'function') throw new Error('no tool view registered')
console.log('view captured:', view.name, '|', view.toString().slice(0, 120).replace(/\s+/g, ' '))

const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

const html = renderToStaticMarkup(
  React.createElement(view, { block: { args: { program } }, phase: 'result' }),
)

const htmlBytes = Buffer.byteLength(html, 'utf8')
const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
const hasOpenuiComponent =
  /(?:^|\s)class\s*=\s*(?:"(?:[^"]*\s)?iui-[a-z0-9-]+(?:\s[^"]*)?"|'(?:[^']*\s)?iui-[a-z0-9-]+(?:\s[^']*)?')/i.test(
    html,
  )
const hasFallbackPre = html.includes('data-openui-fallback="true"')

console.log(`program: ${program.length} chars, ${program.split('\n').length} lines`)
if (htmlBytes < 200) console.log('DEBUG html head:', html.slice(0, 200))
console.log(`html:    ${htmlBytes} bytes`)
console.log(`text:    ${text.slice(0, 160)}`)

if (htmlBytes < 200 || text.length === 0 || !hasOpenuiComponent || hasFallbackPre) {
  console.error('\nFAIL: no valid OpenUI content rendered')
  process.exit(1)
}
