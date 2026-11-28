# Tomo's website

Tomo's product page: one static page built with SvelteKit (adapter-static), Svelte 5, TypeScript, Tailwind 4 and shadcn-svelte. It uses the app's own palette, fonts and controls (`src/routes/layout.css` mirrors `src/renderer/src/app.css`). The shadcn components in `src/lib/components/ui` are restyled to match: solid and hairline pills, the segmented control with a glass thumb, and cards with hairline rings.

```bash
cd site
bun install
bun run dev      # http://localhost:5173
bun run check    # svelte-check
bun run test     # unit tests
SITE_URL=https://your.domain GITHUB_TOKEN=… bun run build    # static site in build/
```

## Building for publishing

- **`SITE_URL`** is the address the site is published at, such as `https://tomo.example` or `https://pandacover.github.io/chat-v2` (a path becomes the base path). The canonical link, the social card image, the URLs in the structured data, the sitemap and the `Sitemap:` line in robots.txt are absolute, so they need it. Without it the build still works and leaves them out, with a warning.
- **`GITHUB_TOKEN`** (optional, CI has one) authenticates the build's single call to GitHub's releases API. Without a token, GitHub allows 60 calls an hour per address, and a build that hits the limit links the releases page instead of the installers.
- The page makes no requests of its own to GitHub. **Rebuild after each release** so the buttons, the version and the structured data point at the new installers. Older installer links keep working until then.

## What it does

- **Theme.** Light, Dark or System, as in the app's sidebar. The choice is kept in `localStorage` and applied before the first paint (`src/app.html`). Each screenshot has a light and a dark version, and only the one for the current theme shows.
- **The hero demo** (`src/lib/demo`). Home's composer works. Four jobs are scripted the way the app runs them: Tomo hands the job to a bot, the sidebar shows the bot working, and the bot reports back. On the right prompts, the visitor answers an approval card or clicks Done through a Show-me walkthrough. Anything else the visitor types gets a plain answer saying which bot would take it in the app (`intent.ts`). Messages sent mid-reply are held and answered in turn, as in the app. Nothing leaves the page.
- **Downloads.** The latest release is read at build time (`src/lib/server/release.ts`). The buttons link its Windows setup and Apple silicon DMG, and fall back to the releases page.

## Search and AI answer engines

The page is prerendered, so crawlers that don't run scripts (most AI crawlers) get all of it. Everything it says about Tomo comes from `src/lib/content.ts`, and three outputs are built from that one file so they never disagree:

- the visible page, including the Questions section;
- the JSON-LD in the page's head: a `SoftwareApplication` with its version, downloads, price, license and features, and a `FAQPage`;
- `/llms.txt`, the same facts as Markdown for language models ([llmstxt.org](https://llmstxt.org)).

`/robots.txt` allows everyone and names the main search and AI crawlers. `/sitemap.xml` lists the page. The head has a description, a canonical link, and Open Graph and Twitter cards with `static/og.png`, which `capture/og.mjs` renders. When a fact about the app changes, edit `content.ts`.

## Checks

Run these from the repo root after a build. They need `playwright-core` and use Edge for the page checks and Chrome for Lighthouse. `serve.sh` restarts the preview server, because `vite preview` keeps the old HTML after a rebuild.

```bash
sh site/checks/serve.sh site
node site/checks/site-check.mjs <playwright-core dir> http://localhost:4317/ <outDir>   # both themes, desktop and phone
node site/checks/demo-check.mjs <playwright-core dir> http://localhost:4317/ <outDir>   # every path of the hero demo
sh site/checks/lh.sh http://localhost:4317/ <outDir> <label>                           # Lighthouse, mobile and desktop
```

Lighthouse on the built page (Nov 2026): mobile 95 Performance, 100 Accessibility, 100 Best Practices, 100 SEO; desktop 100 in all four. What remains on mobile is static file caching, which the host's headers decide: long cache lifetimes for `/_app/immutable/*` and `/shots/*`.

## Screenshots

The images in `static/shots` are captures of the real app. `capture/` takes them in the built app with its window hidden. A scripted model, the fake computer platform and a mock web page stand in for the real ones, so nothing reaches the desktop or the network. Run it from the repo root:

```bash
bun run build
node site/capture/shots.mjs <playwright-core dir> <outDir> light
node site/capture/shots.mjs <playwright-core dir> <outDir> dark
python site/capture/crop.py <outDir> site/static/shots     # needs Pillow; also writes the -sm halves
node site/capture/og.mjs <playwright-core dir>              # the social card, static/og.png
```

`site-query.ts` holds the scripted conversations. `crop.py` lists each image's source capture and crop box.
