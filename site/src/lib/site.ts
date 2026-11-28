// Absolute URLs for what crawlers read: canonical, social cards, structured data, sitemap. The
// site's address comes from SITE_URL at build time (vite.config.ts); without it these are null,
// and nothing points at a wrong address.
declare const __SITE_URL__: string | null;

export const SITE_URL: string | null = __SITE_URL__;

/** A path on the site (no leading slash) as an absolute URL, or null when the site's URL isn't known. */
export const absolute = (path = ''): string | null => (SITE_URL ? new URL(path, SITE_URL).href : null);
