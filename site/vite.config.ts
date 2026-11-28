import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// Where the site is published, e.g. SITE_URL=https://tomo.example or
// SITE_URL=https://pandacover.github.io/chat-v2 (a path becomes the base path). Canonical links,
// social cards, structured data and the sitemap need it to give absolute URLs; without it the build
// still works and leaves those out.
const site = process.env.SITE_URL ? new URL(process.env.SITE_URL) : null;
const base = (site?.pathname ?? '').replace(/\/+$/, '') as '' | `/${string}`;
if (!site) console.warn('[site] SITE_URL is not set: no canonical URL, social image or sitemap URLs in this build.');

export default defineConfig({
	// The site's own address with a trailing slash, or null (src/lib/site.ts).
	define: { __SITE_URL__: JSON.stringify(site ? `${site.origin}${base}/` : null) },
	plugins: [
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			adapter: adapter(),
			// The page's CSS is small: in the HTML it doesn't hold up the first paint.
			inlineStyleThreshold: 64 * 1024,
			paths: { base, ...(site ? { origin: site.origin } : {}) },
			prerender: { entries: ['*', '/llms.txt', '/sitemap.xml', '/robots.txt'] }
		})
	]
});
