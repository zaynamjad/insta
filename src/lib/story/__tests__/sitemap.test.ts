import { describe, expect, it, vi } from "vitest";

// next-intl's navigation helpers need Next's runtime, which a plain Node test doesn't have. They only turn a path into
// a locale-prefixed one, so a stand-in is enough to check the sitemap's own XML.
vi.mock("@/i18n/navigation", () => ({
  getPathname: ({ href, locale }: { href: string; locale: string }) => (locale === "en" ? href : `/${locale}${href === "/" ? "" : href}`),
}));

import { GET } from "@/app/sitemap.xml/route";

describe("GET /sitemap.xml", () => {
  it("is plain XML with no XSLT stylesheet (browsers are removing XSLT support)", async () => {
    const res = GET();
    const xml = await res.text();
    expect(res.headers.get("content-type")).toMatch(/^application\/xml/);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).not.toMatch(/xml-stylesheet|\.xsl/i);
  });

  it("still lists every page with its language alternates", async () => {
    const xml = await GET().text();
    expect(xml).toMatch(/<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9"/);
    expect(xml.match(/<url>/g)!.length).toBeGreaterThanOrEqual(6);
    expect(xml).toMatch(/<loc>https:\/\/instaviewstories\.com\/<\/loc>/);
    expect(xml).toMatch(/<xhtml:link rel="alternate" hreflang="[^"]+" href="https:\/\/instaviewstories\.com\//);
    expect(xml.trimEnd().endsWith("</urlset>")).toBe(true);
  });
});
