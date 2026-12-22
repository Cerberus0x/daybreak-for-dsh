# Vendor: openui component library

Upstream: https://github.com/thesysdev/open-intelligent-ui @ `0321343` (MIT, © 2026 Thesys Inc.)

We copy the component library because it is **not published to npm** — `@openuidev/react-ui`
ships a different implementation. Everything here is upstream source with a small, listed
set of changes. Keep the list accurate; it is the diff we own at the next upstream bump.

## Changes

| file | change | why |
| --- | --- | --- |
| `components/glyph.tsx` | rewritten: curated 139-icon registry instead of `lucide-react/dynamic` | dynamic icon table costs +177.9 KB gz for icons a page rarely names |
| `components/extra.tsx` | `MathBlock` restored with unified KaTeX hygiene (`KATEX_OPTIONS`: `trust: false`, `strict: "ignore"`, `maxExpand: 500`, `throwOnError: false`, `try/catch` fallback) | engineering/technical answers need real fractions without macro-expansion or unsafe command risks |
| `components/markdown.tsx` | inline KaTeX math exports and uses unified `KATEX_OPTIONS` | keeps inline math and `MathBlock` aligned on identical KaTeX safety limits |
| `components/media.tsx` | `SearchImage` + `Photo` + `useImageSearch` and dead `searches` map removed; safe `ImageView` validates `webUrl(src)` with calm placeholder fallback | depends on `/api/wiki` and `/api/image-search`, which this host does not serve |
| `components/html-view.tsx` | tightened CSP (`img-src data: blob:`, `connect-src 'none'`), sanitized live `--iui-*` theme token injection with light/dark defaults, allowlisted `window.daybreak` (`sendMessage`, `copy`) bridge with user-activation gate, `event.source` check, 400ms mount guard, 800ms cooldown, and 2000-char cap; routes `copy` via `ActionPlan` `custom_action` step | hardens sandboxed HTML, matches host theme, and avoids `@openuidev/react-lang@1.2.0` dropping shorthand custom actions |
| `components/controls.tsx` | `isSubmitAction()` gates only turn-submitting/mutation actions while streaming; pure local actions (`@Set`, `@Reset`, `@CopyToClipboard`, `@OpenUrl`, query `@Run`) and `Timer` stay interactive | keeps local interactivity responsive mid-stream |
| `components/table.tsx` | non-mutating client-side column sorting (`none -> asc -> desc -> none`) with numeric/currency/percent parsing and empty-last placement | zero-prompt table exploration |
| `components/chart.tsx` | interactive legend series toggles (`aria-pressed`) with locked series colors, all-off auto-restore, and dynamic axis rescaling | zero-prompt chart filtering |
| `components/components.css` | added calm styles for `Image` placeholder, `Table` sort header buttons, and interactive `Chart` legend pills | supports v0.2.0 component interactions |
| `library.ts` | no `Map` / `MapMarker` / `SearchImage`; no CSS side-effect imports | maplibre-gl is +285.7 KB gz and needs a routing endpoint |
| `prompt-options.ts` | `exampleTrip` removed; rules rewritten to drop `SearchImage` / `Map` / `Math` | prompt must describe the library we actually ship |
| `prompt-options.ts` | `preamble` overridden: the grammar applies to the `render_ui` **argument**, not to the chat reply | upstream says "Your ENTIRE response must be valid openui-lang"; in a tool-calling agent that makes the model print the program into the chat body and claim it rendered |
| `actions.ts` | `@CopyToClipboard` description no longer references `@Join` | it described a function this library keeps — check before quoting |

## Not vendored

`components/map/*`, `app/*`, `lib/base-path.ts`, `lib/chat-storage.tsx`, `lib/devtools.ts`,
`lib/demo-data.ts`. Map is dropped for size and endpoint reasons; the rest is app shell.

## Regenerating the prompt

```bash
npx openui generate src/vendor/openui/library.ts --out lib/prompt.txt \
  --prompt-options promptOptions
```

Run this whenever `library.ts` changes. A prompt that describes a component the bundle does
not ship makes the model write statements that silently evaluate to null.
