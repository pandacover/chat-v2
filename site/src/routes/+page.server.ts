// The latest release, read once at build time, so the prerendered HTML (what crawlers and AI
// answer engines read, without running scripts) has the real version and installer links. The page
// makes no request of its own: rebuild the site after a release to point it at the new installers.
import { release } from '#lib/server/release.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ fetch }) => ({ downloads: await release(fetch) });
