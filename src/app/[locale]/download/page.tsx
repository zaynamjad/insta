import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { Breadcrumbs } from "@/components/Breadcrumbs";
import { MediaDownload } from "@/components/story-tool/MediaDownload";
import { buildMetadata } from "@/lib/seo/metadata";
import { getPathname } from "@/i18n/navigation";
import { getOgLocale } from "@/i18n/locales";

type Props = PageProps<"/[locale]/download">;

// Where the browser extension's Download button on instagram.com sends a photo or video. The file arrives in the
// address (see lib/story/media-link.ts), so without one the page has nothing to show: it stays out of search results.
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "DownloadPage" });
  return buildMetadata({
    title: t("metaTitle"),
    description: t("metaDescription"),
    path: "/download/",
    localizedPath: getPathname({ href: "/download", locale }),
    ogLocale: getOgLocale(locale),
    noindex: true,
  });
}

export default async function DownloadPage({ params }: Props) {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "DownloadPage" });

  return (
    <div className="mx-auto max-w-2xl px-4 py-10 sm:px-6 sm:py-14">
      <Breadcrumbs items={[{ name: t("breadcrumb"), path: "/download/" }]} />
      <h1 className="mt-6 text-3xl font-extrabold tracking-tight sm:text-4xl">
        <span className="brand-gradient-text">{t("h1")}</span>
      </h1>
      <p className="mt-3 text-base leading-relaxed text-foreground/70">{t("intro")}</p>

      <div className="mt-8">
        <MediaDownload />
      </div>

      <p className="mt-6 text-center text-xs leading-relaxed text-foreground/50">{t("note")}</p>
    </div>
  );
}
