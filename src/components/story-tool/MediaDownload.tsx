"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Link } from "@/i18n/navigation";
import { mediaLinkFragment, readMediaLink, takeMediaLink, type MediaLink } from "@/lib/story/media-link";
import { inlineMediaUrl } from "@/lib/story/media-proxy";
import { DownloadButton } from "./DownloadButton";
import { FallbackImage } from "./FallbackImage";

// The file's address is taken out of the location bar when the page opens, so it is kept for this tab only: a
// reload still shows the file.
const SAVED = "iv:download-media";

function remember(link: MediaLink | null): MediaLink | null {
  try {
    if (link) sessionStorage.setItem(SAVED, mediaLinkFragment(link));
    else link = readMediaLink(sessionStorage.getItem(SAVED) ?? "");
  } catch {
    // Storage is blocked; the page still works, just not across a reload.
  }
  return link;
}

type State = { status: "loading" } | { status: "empty" } | { status: "ready"; link: MediaLink };

/** The download page's photo or video, handed over in the address by the browser extension (see media-link.ts). */
export function MediaDownload() {
  const [state, setState] = useState<State>({ status: "loading" });

  // Deferred like the search box's deep link (StoryTool), so the state change doesn't happen inside the effect itself.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const link = remember(takeMediaLink(window));
      setState(link ? { status: "ready", link } : { status: "empty" });
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  if (state.status === "loading") {
    return <div className="animate-skeleton mx-auto aspect-[4/5] w-full max-w-sm rounded-2xl bg-surface-muted" />;
  }
  return state.status === "ready" ? <Ready link={state.link} /> : <Empty />;
}

function Ready({ link }: { link: MediaLink }) {
  const t = useTranslations("DownloadPage");
  const [previewFailed, setPreviewFailed] = useState(false);
  const failed = <p className="p-6 text-center text-sm leading-relaxed text-foreground/65">{t("previewFailed")}</p>;
  // Like FallbackImage for pictures: the video comes straight from Instagram, and when the browser won't play it from
  // another site, the same file comes through our server.
  const [videoViaUs, setVideoViaUs] = useState(false);

  return (
    <div className="rounded-2xl border border-border bg-surface p-4 shadow-sm sm:p-6">
      <div className="mx-auto max-w-sm">
        {/* Above the preview, so a tall story or reel never pushes it off the screen. */}
        <DownloadButton
          mediaUrl={link.url}
          filename={link.name}
          label={t(link.kind === "video" ? "downloadVideo" : "downloadPhoto")}
          showLabel
          className="brand-gradient mb-4 flex w-full items-center justify-center gap-2 rounded-full px-6 py-3.5 text-base font-semibold text-white shadow-md transition-opacity hover:opacity-90"
        />

        <div className="flex min-h-48 items-center justify-center overflow-hidden rounded-xl bg-surface-muted">
          {previewFailed ? (
            failed
          ) : link.kind === "video" ? (
            <video
              key={videoViaUs ? "proxy" : "direct"}
              src={videoViaUs ? inlineMediaUrl(link.url) : link.url}
              controls
              playsInline
              preload="metadata"
              className="max-h-[70vh] w-full bg-black"
              onError={() => (videoViaUs ? setPreviewFailed(true) : setVideoViaUs(true))}
            />
          ) : (
            <FallbackImage src={link.url} alt={t("imageAlt")} className="max-h-[70vh] w-full object-contain" fallback={failed} />
          )}
        </div>
      </div>
    </div>
  );
}

function Empty() {
  const t = useTranslations("DownloadPage");
  return (
    <div className="rounded-2xl border border-border bg-surface p-6 text-center shadow-sm sm:p-8">
      <span className="brand-gradient mx-auto flex h-12 w-12 items-center justify-center rounded-full text-white">
        <svg aria-hidden width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3v12m0 0-4-4m4 4 4-4M4 19h16" />
        </svg>
      </span>
      <h2 className="mt-4 text-lg font-bold">{t("emptyTitle")}</h2>
      <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-foreground/70">{t("emptyText")}</p>
      <Link
        href="/"
        className="brand-gradient mt-5 inline-flex rounded-full px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition-opacity hover:opacity-90"
      >
        {t("emptyAction")}
      </Link>
    </div>
  );
}
