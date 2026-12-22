/**
 * Styles for the vendored OpenUI components, as one string.
 *
 * DSH client bundles carry their CSS inline: the module system watches
 * `document.head` during materialization, claims the <style> tags we add, and
 * removes them again on unload. So do NOT `import "./x.css"` for side effects —
 * esbuild's text loader turns each file into a string, and we inject it once.
 */
import componentsCss from './vendor/openui/components/components.css'
import katexCss from 'katex/dist/katex.min.css'
import themeCss from './vendor/openui/components/theme.css'

export const PLUGIN_ID = '@local/dsh-openui'
export const CSS_TAG_ID = `${PLUGIN_ID}/openui.css`

// KaTeX's @font-face rules point at woff files we do not ship, which would only
// produce 404s; strip them so math falls back to the system serif stack.
const katexNoFonts = katexCss.replace(/@font-face\{[^}]*\}/g, '')

// dsh: rebind the OpenUI palette to the host's design tokens. theme.css keys its dark
// block off [data-theme=dark], while DSH switches body[data-ds-dark-theme]; without
// this, every card keeps light-mode ink on a dark page and becomes invisible.
const hostTokens = `
@font-face {
  font-family: "Daybreak Serif";
  src: url("/plugins/immersive-companion/assets/daybreak-serif.woff2") format("woff2");
  font-weight: 500 700;
  font-style: normal;
  font-display: swap;
}
/* No global reset reaches a plugin subtree: without border-box, a card's padding
   and border are added on top of its grid track, so every cell is ~30px too wide
   and neighbouring columns overlap. */
.dsh-openui, .dsh-openui *, .dsh-openui *::before, .dsh-openui *::after,
.dsh-openui-tail, .dsh-openui-tail *, .dsh-openui-tail *::before, .dsh-openui-tail *::after {
  box-sizing: border-box;
}
.dsh-openui, .dsh-openui-tail {
  --iui-canvas: var(--dsw-alias-bg-base, #ffffff);
  --iui-ink: var(--dsw-alias-label-primary, #0d0d0d);
  --iui-ink-hover: var(--dsw-alias-label-secondary, #3d3d3d);
  --iui-on-ink: var(--dsw-alias-label-primary-foreground, #ffffff);
  --iui-muted: var(--dsw-alias-label-secondary, rgb(0 0 0 / 60%));
  --iui-faint: var(--dsw-alias-label-caption, rgb(0 0 0 / 45%));
  --iui-border: var(--dsw-alias-border-l2, color-mix(in oklab, var(--iui-ink) 8%, transparent));
  --iui-border-strong: var(--dsw-alias-border-l3, color-mix(in oklab, var(--iui-ink) 14%, transparent));
  --iui-surface: var(--dsw-alias-bg-layer-1, rgb(0 0 0 / 4%));
  --iui-surface-strong: var(--dsw-alias-bg-layer-2, rgb(0 0 0 / 8%));
  --iui-surface-hover: var(--dsw-alias-bg-layer-2, rgb(0 0 0 / 6%));
  --iui-range-track: var(--dsw-alias-bg-layer-2, rgb(0 0 0 / 8%));
  --iui-shadow: 0 4px 20px var(--dsw-alias-bg-mask-1, rgb(0 0 0 / 12%));
  --iui-segmented-active: var(--dsw-alias-bg-base, #ffffff);
  --iui-segmented-shadow: 0 1px 2px rgb(15 23 42 / 8%), 0 0 0 0.5px rgb(15 23 42 / 6%);
  --iui-card-shadow: 0 1px 2px rgb(15 23 42 / 4%);
  /* Soft status fills must composite with the page, not carry a light-mode tint:
     an opaque #edf9f2 behind light ink is unreadable on a dark page. */
  --iui-info: var(--iui-ink);
  /* Status hues are literals in theme.css, frozen against :root's light ink.
     Mixing them toward the live ink makes them track the page in both modes. */
  --iui-success: color-mix(in srgb, #00805d 74%, var(--iui-ink));
  --iui-warning: color-mix(in srgb, #a86100 74%, var(--iui-ink));
  --iui-danger: color-mix(in srgb, #c02b2b 74%, var(--iui-ink));
  --iui-info-soft: color-mix(in srgb, var(--iui-ink) 12%, transparent);
  --iui-success-soft: color-mix(in srgb, var(--iui-success) 18%, transparent);
  --iui-warning-soft: color-mix(in srgb, var(--iui-warning) 18%, transparent);
  --iui-danger-soft: color-mix(in srgb, var(--iui-danger) 18%, transparent);
  --iui-purple-soft: color-mix(in srgb, var(--iui-purple) 18%, transparent);
  --iui-pink-soft: color-mix(in srgb, var(--iui-pink) 18%, transparent);
}
body[data-ds-dark-theme] .dsh-openui,
body[data-ds-dark-theme] .dsh-openui-tail {
  --iui-segmented-active: rgb(255 255 255 / 11%);
  --iui-segmented-shadow: 0 1px 2px rgb(0 0 0 / 35%), inset 0 0.5px 0 rgb(255 255 255 / 10%);
  --iui-card-shadow: 0 1px 2px rgb(0 0 0 / 24%);
}
`

const motionCss = `
.dsh-openui, .dsh-openui-tail {
  --iui-ease: cubic-bezier(0.22, 1, 0.36, 1);
  --iui-dur-fast: 160ms;
  --iui-dur-enter: 340ms;
  --iui-dur-layout: 280ms;
}
.ic-program.dsh-openui {
  --iui-dur-enter: 280ms;
}

.dsh-openui-grow {
  min-width: 0;
}
.dsh-openui-grow.is-growing {
  overflow: clip;
  transition: height var(--iui-dur-layout) var(--iui-ease);
  will-change: height;
}
.dsh-openui-grow-inner {
  min-width: 0;
}

.dsh-openui-error-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 16px;
  border-radius: var(--iui-radius-lg, 12px);
  border: 1px solid var(--iui-border, var(--dsw-alias-border-l2, #e5e5e5));
  background: var(--iui-surface, var(--dsw-alias-bg-layer-1, #f7f7f7));
  color: var(--iui-ink, var(--dsw-alias-label-primary, #0d0d0d));
}
.dsh-openui-error-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--iui-ink, var(--dsw-alias-label-primary, #0d0d0d));
}
.dsh-openui-error-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--iui-muted, var(--dsw-alias-label-secondary, #5a5a5a));
}
.dsh-openui-error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 2px;
}
.dsh-openui-error-btn {
  appearance: none;
  font: inherit;
  font-size: 12px;
  line-height: 1.4;
  padding: 5px 11px;
  border-radius: 8px;
  border: 1px solid var(--iui-border-strong, var(--dsw-alias-border-l2, #d4d4d4));
  background: var(--iui-canvas, var(--dsw-alias-bg-base, #ffffff));
  color: var(--iui-ink, var(--dsw-alias-label-primary, #0d0d0d));
  cursor: pointer;
}
.dsh-openui-error-btn:hover {
  background: var(--iui-surface-hover, var(--dsw-alias-bg-layer-2, #efefef));
}
.dsh-openui-error-btn.is-primary {
  border-color: transparent;
  background: var(--iui-ink, var(--dsw-alias-label-primary, #0d0d0d));
  color: var(--iui-on-ink, var(--dsw-alias-label-primary-foreground, #ffffff));
}
.dsh-openui-error-btn.is-primary:hover {
  background: var(--iui-ink-hover, var(--dsw-alias-label-secondary, #3d3d3d));
}
.dsh-openui-error-raw {
  margin: 4px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--iui-border, var(--dsw-alias-border-l2, #e5e5e5));
  background: var(--iui-canvas, var(--dsw-alias-bg-base, #ffffff));
  color: var(--iui-muted, var(--dsw-alias-label-secondary, #5a5a5a));
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow: auto;
}

.dsh-openui-live-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 10px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--iui-border);
  background: var(--iui-surface);
  color: var(--iui-muted);
  font-size: 12px;
  line-height: 1.4;
}

.ic-live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-brand-primary, #4C6EF5);
}

.ic-ui-skeleton {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 18px 20px;
  border: 1px solid var(--iui-border, rgba(15, 23, 42, 0.12));
  border-radius: var(--iui-radius-xl, 14px);
  background: var(--iui-surface, rgba(15, 23, 42, 0.04));
}
.ic-ui-skeleton.is-compact {
  padding: 14px;
  gap: 10px;
  border-radius: 12px;
}
.ic-skel-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--iui-muted, var(--ic-muted, rgba(15, 23, 42, 0.65)));
}
.ic-ui-skeleton.is-compact .ic-skel-head {
  font-size: 12px;
}
.ic-skel-bars {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ic-skel-bar {
  height: 11px;
  border-radius: 999px;
  background: linear-gradient(
    100deg,
    color-mix(in srgb, var(--iui-ink, #4C6EF5) 7%, transparent) 22%,
    color-mix(in srgb, var(--iui-ink, #4C6EF5) 16%, transparent) 50%,
    color-mix(in srgb, var(--iui-ink, #4C6EF5) 7%, transparent) 78%
  ) 0 0 / 220% 100%;
  animation: ic-ui-shimmer 1400ms linear infinite;
}
.ic-ui-skeleton.is-compact .ic-skel-bar {
  height: 9px;
}

@keyframes ic-ui-shimmer {
  from { background-position: 120% 0; }
  to { background-position: -120% 0; }
}
@keyframes ic-live-breathe {
  0%, 100% { opacity: 0.45; transform: scale(0.92); }
  50% { opacity: 1; transform: scale(1.1); }
}

@media (prefers-reduced-motion: no-preference) {
  .ic-live-dot {
    animation: ic-live-breathe 1800ms ease-in-out infinite;
  }
  .dsh-openui-live-pill,
  .ic-ui-skeleton {
    animation: iui-fade-in 180ms var(--iui-ease) both;
  }

  /* <Renderer> wraps root in two <div> layers (aria-busy container + opacity container). */
  .dsh-openui > div > div > .iui-col > *,
  .dsh-openui > div > div > .iui-card > *,
  .dsh-openui > .iui-col > *,
  .dsh-openui .iui-grid > *,
  .dsh-openui .iui-carousel-track > .iui-carousel-item,
  .dsh-openui .iui-list > li,
  .dsh-openui .iui-table tbody > tr {
    animation: iui-enter var(--iui-dur-enter) var(--iui-ease) both;
  }

  .dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(2) { animation-delay: 70ms; }
  .dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(3) { animation-delay: 140ms; }
  .dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(4) { animation-delay: 210ms; }
  .dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(5) { animation-delay: 280ms; }
  .dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(6) { animation-delay: 350ms; }
  .dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(7) { animation-delay: 420ms; }
  .dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(n+8) { animation-delay: 490ms; }

  /* Floating companion panel uses a crisper 55ms domino cascade across visible rows. */
  .ic-program.dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(2) { animation-delay: 55ms; }
  .ic-program.dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(3) { animation-delay: 110ms; }
  .ic-program.dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(4) { animation-delay: 165ms; }
  .ic-program.dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(5) { animation-delay: 220ms; }
  .ic-program.dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(6) { animation-delay: 275ms; }
  .ic-program.dsh-openui :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > :nth-child(n+7) { animation-delay: 330ms; }

  .dsh-openui[data-streaming="true"] :is(.iui-col, .iui-card, .iui-grid, .iui-carousel-track, .iui-list, tbody) > * {
    animation-duration: 280ms;
    animation-delay: 0ms !important;
  }

  .dsh-openui .iui-chart rect:not(.iui-chart-hover) {
    transform-box: fill-box;
    transform-origin: center bottom;
    animation: iui-bar-grow 420ms var(--iui-ease) both;
  }
  .dsh-openui .iui-chart path {
    animation: iui-fade-in 360ms var(--iui-ease) both;
  }
  .dsh-openui .iui-chart-tooltip {
    animation: iui-pop-in 150ms var(--iui-ease) both;
  }
  .dsh-openui .iui-svg rect {
    transition: width 320ms var(--iui-ease), height 320ms var(--iui-ease), opacity 200ms ease;
  }

  .iui-popover {
    animation: iui-pop-in 180ms var(--iui-ease) both;
    transition: opacity 160ms var(--iui-ease), transform 180ms var(--iui-ease);
  }
  @starting-style {
    .iui-popover {
      opacity: 0;
      transform: translateY(-4px) scale(0.96);
    }
  }

  .iui-button {
    transition:
      background var(--iui-dur-fast) var(--iui-ease),
      border-color var(--iui-dur-fast) var(--iui-ease),
      color var(--iui-dur-fast) var(--iui-ease),
      transform 120ms var(--iui-ease),
      box-shadow var(--iui-dur-fast) var(--iui-ease);
  }
  .iui-button:not(:disabled):active { transform: scale(0.975); }
  .iui-icon-button {
    transition: background var(--iui-dur-fast) var(--iui-ease), transform 120ms var(--iui-ease);
  }
  .iui-icon-button:not(:disabled):active { transform: scale(0.93); }
  .iui-card {
    transition: border-color 180ms var(--iui-ease), box-shadow 220ms var(--iui-ease), background 180ms var(--iui-ease);
  }
  .iui-choice {
    transition: background var(--iui-dur-fast) var(--iui-ease), border-color var(--iui-dur-fast) var(--iui-ease), transform 120ms var(--iui-ease);
  }
  .iui-choice:active { transform: scale(0.985); }
  .iui-segmented > button {
    transition: background 220ms var(--iui-ease), color 220ms var(--iui-ease), box-shadow 220ms var(--iui-ease);
  }
  .iui-range::-webkit-slider-thumb {
    transition: transform 140ms var(--iui-ease);
  }
  .iui-range:hover::-webkit-slider-thumb { transform: scale(1.12); }
  .iui-range:active::-webkit-slider-thumb { transform: scale(0.96); }
}

@media (prefers-reduced-motion: reduce) {
  .ic-skel-bar {
    animation-duration: 3.2s;
  }
  .dsh-openui *, .iui-popover, .iui-button, .iui-choice {
    animation: none;
  }
}

@keyframes iui-enter {
  from { opacity: 0; transform: translateY(14px) scale(0.97); }
  to { opacity: 1; transform: none; }
}
@keyframes iui-bar-grow {
  from { opacity: 0.4; transform: scaleY(0.08); }
  to { opacity: 1; transform: scaleY(1); }
}
@keyframes iui-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes iui-pop-in {
  from { opacity: 0; transform: translateY(-4px) scale(0.96); }
  to { opacity: 1; transform: none; }
}
`

export const CSS = `${themeCss}\n${componentsCss}\n${katexNoFonts}\n${hostTokens}\n${motionCss}`

export function injectStyles() {
  if (typeof document === 'undefined') return
  // Always replace our own tag: after a rebuild the old stylesheet survives HMR and
  // a "already present" guard would keep serving the previous CSS forever.
  for (const stale of document.querySelectorAll(`style[data-plugin="${PLUGIN_ID}"]`)) stale.remove()
  if (document.querySelector(`style[data-plugin-css=${JSON.stringify(CSS_TAG_ID)}]`)) return
  const tag = document.createElement('style')
  tag.dataset.plugin = PLUGIN_ID
  tag.dataset.pluginCss = CSS_TAG_ID
  tag.textContent = CSS
  document.head.appendChild(tag)
}
