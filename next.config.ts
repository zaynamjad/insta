import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

const nextConfig: NextConfig = {
  // Opt-in: `NEXT_BUILD_CPUS=3 npm run deploy` builds the ~750 static pages with fewer workers, for a machine that is
  // short of memory (the default, CPU count - 1, ran out of memory with only ~1 GB free). Unset, nothing changes.
  experimental: {
    ...(Number(process.env.NEXT_BUILD_CPUS) > 0 ? { cpus: Number(process.env.NEXT_BUILD_CPUS) } : {}),
  },
  trailingSlash: true,
  images: {
    // Next.js 15 changed this default from "inline" to "attachment", which
    // breaks in-page <img> rendering for optimized images in some browsers.
    contentDispositionType: "inline",
  },
  async redirects() {
    return [
      // The admin dashboard now manages every API provider, not just HikerAPI.
      // Permanent (308) so both page loads and the old POST form actions
      // survive; query strings are carried over automatically.
      { source: "/admin/hikerapi/:path*", destination: "/admin/api-management/:path*", permanent: true },
      { source: "/terms", destination: "/terms-and-conditions", permanent: true },
      { source: "/:locale/terms", destination: "/:locale/terms-and-conditions", permanent: true },
      { source: "/terms-condition", destination: "/terms-and-conditions", permanent: true },
      { source: "/:locale/terms-condition", destination: "/:locale/terms-and-conditions", permanent: true },
      { source: "/about", destination: "/about-us", permanent: true },
      { source: "/:locale/about", destination: "/:locale/about-us", permanent: true },
      { source: "/contact", destination: "/contact-us", permanent: true },
      { source: "/:locale/contact", destination: "/:locale/contact-us", permanent: true },
      // Locales that were removed after launch: send their old URLs to the
      // unprefixed English page instead of 404ing.
      { source: "/:removed(ceb|hmn|haw)/:path*", destination: "/:path*", permanent: true },
    ];
  },
};

export default withNextIntl(nextConfig);
