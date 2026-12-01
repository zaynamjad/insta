"use client";

import { useState, type ReactNode } from "react";
import { inlineMediaUrl } from "@/lib/story/media-proxy";

type Stage = "direct" | "proxy" | "failed";

/**
 * An Instagram CDN image that always ends up showing something.
 *
 *  1. Load the CDN URL directly (free, and fine for most images).
 *  2. If the browser refuses it — Instagram marks some images
 *     `Cross-Origin-Resource-Policy: same-origin`, so they can't be embedded on
 *     another site — load the same image through our own proxy instead.
 *  3. If that fails too, show `fallback` (e.g. the user's initials) rather than
 *     the browser's broken-image icon.
 *
 * Each stage is a fresh <img> (`key`), so a failed element's state can't leak
 * into the next attempt. A failure that happened before React hydrated never
 * fires `onError`, so the ref callback also checks for an already-failed image.
 */
export function FallbackImage({
  src,
  alt,
  className,
  width,
  height,
  fallback = null,
}: {
  src: string;
  alt: string;
  className?: string;
  width?: number;
  height?: number;
  fallback?: ReactNode;
}) {
  const [state, setState] = useState<{ src: string; stage: Stage }>({ src, stage: "direct" });

  // A different image starts again from the direct URL.
  if (state.src !== src) setState({ src, stage: "direct" });
  const stage = state.src === src ? state.stage : "direct";

  const advance = () =>
    setState((s) => (s.src !== src ? s : { src, stage: s.stage === "direct" ? "proxy" : "failed" }));

  if (stage === "failed") return <>{fallback}</>;

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      key={stage}
      ref={(img) => {
        if (img && img.complete && img.naturalWidth === 0) advance();
      }}
      src={stage === "direct" ? src : inlineMediaUrl(src)}
      alt={alt}
      width={width}
      height={height}
      className={className}
      onError={advance}
    />
  );
}
