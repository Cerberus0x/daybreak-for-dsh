"use client";

import { defineComponent } from "@openuidev/react-lang";
import { ImageIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { z } from "zod/v4";
import { Glyph } from "./glyph";
import { color, cx, fg, radius, radiusSchema, webUrl } from "./style";

const ICON_SIZE = { sm: 14, md: 18, lg: 24, xl: 32 } as const;

export const Icon = defineComponent({
  name: "Icon",
  props: z.object({
    name: z.string(),
    size: z.enum(["sm", "md", "lg", "xl"]).optional(),
    color: color.optional(),
  }),
  description: 'Lucide icon by name, e.g. "map-pin".',
  component: ({ props }) => (
    <span className="iui-icon" style={{ color: fg(props.color) }}>
      <Glyph name={props.name} size={ICON_SIZE[props.size ?? "md"] ?? 18} />
    </span>
  ),
});

// dsh: dropped the /api/wiki + /api/image-search photo pipeline (SearchImage, Photo,
// useImageSearch) — Image only renders verified http(s) URLs with a calm placeholder fallback.

const fit = z.enum(["cover", "contain"]).optional();

function ImageView({
  src,
  alt,
  aspectRatio,
  radius: radiusProp,
  fit: fitProp,
}: {
  src: string;
  alt: string;
  aspectRatio?: number;
  radius?: string | number;
  fit?: "cover" | "contain";
}) {
  const url = webUrl(src);
  const label = typeof alt === "string" ? alt : "";
  const imgRef = useRef<HTMLImageElement>(null);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(() => (url ? "loading" : "error"));

  useEffect(() => {
    if (!url) {
      setStatus("error");
      return;
    }
    const img = imgRef.current;
    if (img && img.complete) {
      setStatus(img.naturalWidth > 0 ? "loaded" : "error");
      return;
    }
    setStatus("loading");
  }, [url]);

  const ratio =
    typeof aspectRatio === "number" && Number.isFinite(aspectRatio) && aspectRatio > 0
      ? Math.min(6, Math.max(0.2, aspectRatio))
      : 16 / 9;
  const failed = !url || status === "error";

  return (
    <div
      className={cx(
        "iui-image",
        fitProp === "contain" && "is-contain",
        !failed && status === "loaded" && "is-loaded",
        failed && "is-error",
      )}
      style={{
        aspectRatio: ratio,
        borderRadius: radius(radiusProp) ?? "var(--iui-radius-lg)",
      }}
    >
      {failed ? (
        <div className="iui-image-empty-box" role="img" aria-label={label || "Image unavailable"}>
          <ImageIcon className="iui-image-empty" aria-hidden="true" />
          {label ? <span className="iui-image-empty-label">{label}</span> : null}
        </div>
      ) : (
        <img
          ref={imgRef}
          src={url}
          alt={label}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => setStatus("loaded")}
          onError={() => setStatus("error")}
        />
      )}
    </div>
  );
}

export const Image = defineComponent({
  name: "Image",
  props: z.object({
    src: z.string(),
    alt: z.string(),
    aspectRatio: z.number().optional(),
    radius: radiusSchema.optional(),
    fit,
  }),
  description: "Image from a verified http(s) URL (no external image search); shows a placeholder if the URL is invalid or fails to load.",
  component: ({ props }) => (
    <ImageView
      src={props.src}
      alt={props.alt}
      aspectRatio={props.aspectRatio}
      radius={props.radius}
      fit={props.fit}
    />
  ),
});
