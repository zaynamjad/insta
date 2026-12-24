import Script from "next/script";
import { CAPTURE_DEEP_LINK_SCRIPT } from "@/lib/story/deep-link";
import { hasLocale } from "next-intl";
import { NextIntlClientProvider } from "next-intl";
import { setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import { routing } from "@/i18n/routing";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { JsonLd } from "@/components/JsonLd";
import { websiteSchema, organizationSchema } from "@/lib/seo/schema";

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export default async function LocaleLayout({
  children,
  params,
}: LayoutProps<"/[locale]">) {
  const { locale } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  setRequestLocale(locale);

  return (
    <>
      {/* Takes a `#q=` search out of the address before the analytics scripts below can read it. It has to be a
          plain inline script and stay above them (see lib/story/deep-link.ts). */}
      <script dangerouslySetInnerHTML={{ __html: CAPTURE_DEEP_LINK_SCRIPT }} />
      <Script
        src="https://analytics.ahrefs.com/analytics.js"
        data-key="PksriBtd52QeXCL7W9mNvw"
        strategy="beforeInteractive"
      />
      <Script src="https://www.googletagmanager.com/gtag/js?id=G-W5NQ4KV7QY" strategy="afterInteractive" />
      <Script id="google-analytics" strategy="afterInteractive">
        {`
          window.dataLayer = window.dataLayer || [];
          function gtag(){dataLayer.push(arguments);}
          gtag('js', new Date());

          gtag('config', 'G-W5NQ4KV7QY');
        `}
      </Script>
      {/* A plain async tag, not next/script: AdSense's site check reads the HTML for this exact tag, and next/script
          only adds it from JavaScript after the page loads. React puts an async script like this in the <head>. */}
      <script
        async
        src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-6211364649530712"
        crossOrigin="anonymous"
      />
      <NextIntlClientProvider>
        <JsonLd data={[websiteSchema(), organizationSchema()]} />
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-accent focus:px-4 focus:py-2 focus:text-white"
        >
          Skip to content
        </a>
        <Header />
        <main id="main-content" className="flex-1">
          {children}
        </main>
        <Footer />
      </NextIntlClientProvider>
    </>
  );
}
