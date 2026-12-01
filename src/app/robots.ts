import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        // Profile pages are noindex and fetching one can cost a provider call, so crawlers are kept off them
        // (both the English path and the /<locale>/ ones).
        disallow: ["/api/", "/admin/", "/profile/", "/*/profile/"],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
