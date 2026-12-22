"use client";

import { defineComponent, useIsStreaming, useTriggerAction } from "@openuidev/react-lang";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod/v4";
import { useColorScheme } from "./scheme";

// The page runs in a sandboxed iframe: scripts only, an opaque origin (no
// allow-same-origin, so no access to this app, its cookies or storage), no
// forms, popups or navigation of the app. Its CSP allows inline code, a few
// script/style CDNs, and Google Fonts; external images and fetch/connect are blocked.
const CDNS = "https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh";
export const HTML_VIEW_CSP = [
  "default-src 'none'",
  `script-src 'unsafe-inline' ${CDNS}`,
  `style-src 'unsafe-inline' ${CDNS} https://fonts.googleapis.com`,
  "font-src https://fonts.gstatic.com data:",
  "img-src data: blob:",
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

const MIN_HEIGHT = 80;
const MAX_HEIGHT = 2400;
const AUTO_START = 360;
const ACTION_MOUNT_GUARD_MS = 400;
const ACTION_COOLDOWN_MS = 800;
const ACTION_MAX_TEXT_CHARS = 2000;

const IUI_TOKEN_NAMES = [
  "--iui-font",
  "--iui-mono",
  "--iui-canvas",
  "--iui-surface",
  "--iui-surface-strong",
  "--iui-hover",
  "--iui-pressed",
  "--iui-ink",
  "--iui-on-ink",
  "--iui-muted",
  "--iui-faint",
  "--iui-border",
  "--iui-border-strong",
  "--iui-focus",
  "--iui-info",
  "--iui-info-soft",
  "--iui-success",
  "--iui-success-soft",
  "--iui-warning",
  "--iui-warning-soft",
  "--iui-danger",
  "--iui-danger-soft",
  "--iui-purple",
  "--iui-purple-soft",
  "--iui-pink",
  "--iui-pink-soft",
  "--iui-chart-1",
  "--iui-chart-2",
  "--iui-chart-3",
  "--iui-chart-4",
  "--iui-chart-5",
  "--iui-chart-6",
  "--iui-radius-sm",
  "--iui-radius-md",
  "--iui-radius-lg",
  "--iui-radius-xl",
  "--iui-radius-2xl",
  "--iui-shadow",
  "--iui-shadow-sm",
] as const;

const COMMON_TOKEN_DEFAULTS: Record<string, string> = {
  "--iui-font": '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
  "--iui-mono": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  "--iui-radius-sm": "6px",
  "--iui-radius-md": "10px",
  "--iui-radius-lg": "12px",
  "--iui-radius-xl": "14px",
  "--iui-radius-2xl": "20px",
  "--iui-info": "var(--iui-ink)",
  "--iui-info-soft": "color-mix(in srgb, var(--iui-ink) 6%, transparent)",
  "--iui-focus": "var(--iui-ink)",
  "--iui-hover": "color-mix(in srgb, var(--iui-ink) 5%, transparent)",
  "--iui-pressed": "color-mix(in srgb, var(--iui-ink) 8%, transparent)",
  "--iui-surface": "color-mix(in srgb, var(--iui-ink) 4%, transparent)",
  "--iui-surface-strong": "color-mix(in srgb, var(--iui-ink) 8%, transparent)",
  "--iui-border": "color-mix(in srgb, var(--iui-ink) 8%, transparent)",
  "--iui-border-strong": "color-mix(in srgb, var(--iui-ink) 10%, transparent)",
};

const LIGHT_TOKEN_DEFAULTS: Record<string, string> = {
  ...COMMON_TOKEN_DEFAULTS,
  "--iui-canvas": "#ffffff",
  "--iui-ink": "#0d0d0d",
  "--iui-on-ink": "#ffffff",
  "--iui-muted": "rgb(0 0 0 / 60%)",
  "--iui-faint": "rgb(0 0 0 / 60%)",
  "--iui-shadow": "0 4px 20px rgb(0 0 0 / 6%)",
  "--iui-shadow-sm": "0 1px 3px rgb(0 0 0 / 5%)",
  "--iui-success": "#00805d",
  "--iui-success-soft": "#edf9f2",
  "--iui-warning": "#8a5300",
  "--iui-warning-soft": "#ffefc7",
  "--iui-danger": "#c1322c",
  "--iui-danger-soft": "#fff0ee",
  "--iui-purple": "#7040c1",
  "--iui-purple-soft": "#f4f0ff",
  "--iui-pink": "#b7377c",
  "--iui-pink-soft": "#fff0f6",
  "--iui-chart-1": "#0285ff",
  "--iui-chart-2": "#00a67d",
  "--iui-chart-3": "#8b5cf6",
  "--iui-chart-4": "#f4a340",
  "--iui-chart-5": "#e46d91",
  "--iui-chart-6": "#4b9ca6",
};

const DARK_TOKEN_DEFAULTS: Record<string, string> = {
  ...COMMON_TOKEN_DEFAULTS,
  "--iui-canvas": "#171717",
  "--iui-ink": "#f5f5f5",
  "--iui-on-ink": "#171717",
  "--iui-muted": "rgb(255 255 255 / 66%)",
  "--iui-faint": "rgb(255 255 255 / 54%)",
  "--iui-shadow": "0 4px 20px rgb(0 0 0 / 35%)",
  "--iui-shadow-sm": "0 1px 3px rgb(0 0 0 / 30%)",
  "--iui-success": "#5bcf9c",
  "--iui-success-soft": "#13291f",
  "--iui-warning": "#f0b84f",
  "--iui-warning-soft": "#30250f",
  "--iui-danger": "#ff7d74",
  "--iui-danger-soft": "#3a1b19",
  "--iui-purple": "#b49cff",
  "--iui-purple-soft": "#261f3a",
  "--iui-pink": "#f28cc0",
  "--iui-pink-soft": "#371b2a",
  "--iui-chart-1": "#3d9dff",
  "--iui-chart-2": "#22bf91",
  "--iui-chart-3": "#a07cff",
  "--iui-chart-4": "#f6ae55",
  "--iui-chart-5": "#ec84a3",
  "--iui-chart-6": "#5fb3bd",
};

const UNSAFE_CSS_TOKEN =
  /\b(url|image|image-set|cross-fade|element|expression|paint|attr|env)\s*\(|@import|javascript:|\/\*|\*\/|[\\;{}<>`]/i;
const SAFE_CSS_TOKEN = /^[a-zA-Z0-9\s#%.,()/"'+\-]+$/;
const EXTERNAL_CSS_VAR = /var\(\s*--(?!iui-)/i;

/** Accepts only benign CSS token values (no external var refs, URLs, or style-breakout chars). */
export function sanitizeCssTokenValue(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > 200) return null;
  if (UNSAFE_CSS_TOKEN.test(value) || EXTERNAL_CSS_VAR.test(value)) return null;
  if (!SAFE_CSS_TOKEN.test(value)) return null;
  return value;
}

function defaultTokensFor(scheme: "light" | "dark"): Record<string, string> {
  return scheme === "dark" ? { ...DARK_TOKEN_DEFAULTS } : { ...LIGHT_TOKEN_DEFAULTS };
}

function readLiveTokens(el: HTMLElement, scheme: "light" | "dark"): Record<string, string> {
  const defaults = defaultTokensFor(scheme);
  const cs = getComputedStyle(el);
  const next: Record<string, string> = { ...defaults };
  for (const name of IUI_TOKEN_NAMES) {
    const raw = cs.getPropertyValue(name);
    const clean = sanitizeCssTokenValue(raw);
    if (clean) {
      next[name] = clean;
      continue;
    }
    // Resolve host-inherited values when the custom property references an external --openui-* var.
    if (name === "--iui-canvas") {
      const bg = cs.backgroundColor;
      if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
        const safeBg = sanitizeCssTokenValue(bg);
        if (safeBg) next[name] = safeBg;
      }
    } else if (name === "--iui-ink") {
      const safeInk = sanitizeCssTokenValue(cs.color);
      if (safeInk) next[name] = safeInk;
    } else if (name === "--iui-font") {
      const safeFont = sanitizeCssTokenValue(cs.fontFamily);
      if (safeFont) next[name] = safeFont;
    }
  }
  return next;
}

// Reports the content height to the parent and exposes a narrow, user-activation-gated
// bridge (`window.daybreak.sendMessage` / `window.daybreak.copy`).
const REPORTER = `<script>(function(){var last=0;function send(){var h=Math.ceil(document.documentElement.getBoundingClientRect().height);if(Math.abs(h-last)>1){last=h;parent.postMessage({type:"iui-html-view-height",height:h},"*")}}addEventListener("message",function(e){if(e.source===parent&&e.data==="iui-html-view-measure"){last=0;send()}});addEventListener("load",send);new ResizeObserver(send).observe(document.documentElement);send();function post(action,text){if(typeof text!=="string"||!text.trim())return false;if(navigator.userActivation&&navigator.userActivation.isActive===false)return false;parent.postMessage({type:"iui-html-view-action",action:action,text:text.slice(0,${ACTION_MAX_TEXT_CHARS})},"*");return true}window.daybreak=Object.freeze({sendMessage:function(text){return post("send",text)},copy:function(text){return post("copy",text)}})})()</script>`;

export function buildHtmlViewDocument(
  html: string,
  scheme: "light" | "dark",
  tokens?: Record<string, string>,
) {
  const defaults = defaultTokensFor(scheme);
  const decls: string[] = [`color-scheme:${scheme}`];
  for (const name of IUI_TOKEN_NAMES) {
    const val = sanitizeCssTokenValue(tokens?.[name] ?? "") ?? defaults[name];
    if (val) decls.push(`${name}:${val}`);
  }
  // The policy comes first, so it covers everything in the model's markup.
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_VIEW_CSP}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{${decls.join(";")}}html,body{margin:0}body{background:var(--iui-canvas);color:var(--iui-ink);font-family:var(--iui-font);font-size:14px;line-height:1.5}</style>${REPORTER}${html}`;
}

export const HtmlView = defineComponent({
  name: "HtmlView",
  props: z.object({
    html: z.string(),
    height: z.number().optional(),
    title: z.string().optional(),
  }),
  description:
    "Sandboxed HTML page with inline JS, for games and canvas. No external images or fetch requests; script/style CDNs and Google Fonts allowed. Optional window.daybreak.sendMessage(text) and window.daybreak.copy(text) helpers. Fits its content unless height is set.",
  component: function HtmlViewView({ props }) {
    const streaming = useIsStreaming();
    const triggerAction = useTriggerAction();
    const triggerRef = useRef(triggerAction);
    triggerRef.current = triggerAction;

    const frame = useRef<HTMLIFrameElement>(null);
    const box = useRef<HTMLDivElement>(null);
    const scheme = useColorScheme(box);
    const [tokens, setTokens] = useState<Record<string, string>>(() => defaultTokensFor(scheme));

    const fixed =
      typeof props.height === "number" && props.height > 0
        ? Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, props.height))
        : null;
    const [measured, setMeasured] = useState<number | null>(null);
    const html = typeof props.html === "string" ? props.html : "";
    const srcDoc = useMemo(() => buildHtmlViewDocument(html, scheme, tokens), [html, scheme, tokens]);

    const mountedAt = useRef<number>(0);
    const lastActionAt = useRef<Record<"send" | "copy", number>>({ send: 0, copy: 0 });

    useEffect(() => {
      const el = box.current;
      if (!el || typeof getComputedStyle !== "function") return;
      const next = readLiveTokens(el, scheme);
      setTokens((prev) => {
        for (const name of IUI_TOKEN_NAMES) {
          if (prev[name] !== next[name]) return next;
        }
        return prev;
      });
    }, [scheme]);

    useEffect(() => {
      if (streaming) {
        mountedAt.current = 0;
        return;
      }
      mountedAt.current = Date.now();
      const onMessage = (event: MessageEvent) => {
        const win = frame.current?.contentWindow;
        if (!win || event.source !== win) return;
        const data = event.data as {
          type?: unknown;
          height?: unknown;
          action?: unknown;
          text?: unknown;
        } | null;
        if (!data || typeof data !== "object") return;
        if (data.type === "iui-html-view-height") {
          if (!fixed && typeof data.height === "number" && Number.isFinite(data.height)) {
            setMeasured(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, data.height)));
          }
          return;
        }
        if (data.type === "iui-html-view-action") {
          const now = Date.now();
          if (now - mountedAt.current < ACTION_MOUNT_GUARD_MS) return;
          const action = data.action;
          if (action !== "send" && action !== "copy") return;
          if (typeof data.text !== "string") return;
          const text = data.text.trim().slice(0, ACTION_MAX_TEXT_CHARS);
          if (!text) return;
          if (now - lastActionAt.current[action] < ACTION_COOLDOWN_MS) return;
          lastActionAt.current[action] = now;
          if (action === "send") {
            void triggerRef.current(text, undefined, { type: "continue_conversation" });
          } else {
            // @openuidev/react-lang@1.2.0 drops shorthand { type: "CopyToClipboard" } when
            // CopyToClipboard is registered in schema.actions; ActionPlan custom_action routes cleanly.
            void triggerRef.current("Copy", undefined, {
              steps: [{ type: "custom_action", name: "CopyToClipboard", params: { text } }],
            });
          }
        }
      };
      window.addEventListener("message", onMessage);
      if (!fixed) frame.current?.contentWindow?.postMessage("iui-html-view-measure", "*");
      return () => window.removeEventListener("message", onMessage);
    }, [fixed, streaming]);

    // A page that is still streaming would reload on every chunk; it runs once complete.
    const height = fixed ?? measured ?? AUTO_START;
    return (
      <div ref={box} className="iui-html-view" style={{ height }}>
        {streaming ? (
          <div className="iui-html-view-wait">Preparing the interactive view…</div>
        ) : (
          <iframe
            ref={frame}
            title={props.title || "Interactive view"}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            referrerPolicy="no-referrer"
            loading="lazy"
          />
        )}
      </div>
    );
  },
});
