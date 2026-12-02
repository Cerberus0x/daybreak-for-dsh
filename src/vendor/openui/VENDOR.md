# Vendor: openui component library

Upstream: https://github.com/thesysdev/open-intelligent-ui @ `0321343` (MIT, © 2026 Thesys Inc.)

We copy the component library because it is **not published to npm** — `@openuidev/react-ui`
ships a different implementation. Everything here is upstream source with a small, listed
set of changes. Keep the list accurate; it is the diff we own at the next upstream bump.

## Changes

| file | change | why |
| --- | --- | --- |
| `components/glyph.tsx` | rewritten: curated 139-icon registry instead of `lucide-react/dynamic` | dynamic icon table costs +177.9 KB gz for icons a page rarely names |
| `components/extra.tsx` | `MathBlock` + `katex` imports removed | katex is +74.7 KB gz plus fonts, and its CSS side effect fires on any import |
| `components/media.tsx` | `SearchImage` + `Photo` + `useImageSearch` removed | depends on `/api/wiki` and `/api/image-search`, which this host does not serve |
| `library.ts` | no `Map` / `MapMarker` / `SearchImage` / `MathBlock`; no CSS side-effect imports | maplibre-gl is +285.7 KB gz and needs a routing endpoint |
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
