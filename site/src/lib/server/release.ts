// The latest release, read once per build (the page and /llms.txt both use it). With GITHUB_TOKEN
// set, as in CI, the request is authenticated, so GitHub's limit of 60 requests an hour per address
// for anonymous calls can't leave a build without its installer links. Any failure falls back to
// the releases page.
import { latestDownloads, type Downloads } from '#lib/releases.js';

let once: Promise<Downloads> | null = null;

export const release = (fetcher: typeof fetch): Promise<Downloads> => {
	// Only ever runs while prerendering, in Node.
	const token = process.env.GITHUB_TOKEN;
	return (once ??= latestDownloads(fetcher, token ? { authorization: `Bearer ${token}` } : {}));
};
