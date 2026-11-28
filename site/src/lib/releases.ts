// The newest release's installers, from GitHub's public API, read when the site is built
// (lib/server/release.ts). If that fails, the buttons go to the releases page, which always has them.
export const REPO = 'https://github.com/pandacover/chat-v2';
export const RELEASES = `${REPO}/releases/latest`;

export interface Downloads {
	version: string | null;
	windows: string;
	mac: string;
}

export const fallback: Downloads = { version: null, windows: RELEASES, mac: RELEASES };

interface Release {
	tag_name: string;
	assets: Array<{ name: string; browser_download_url: string }>;
}

/** Picks the Windows setup and the Apple silicon DMG out of a release (names from electron-builder.yml). */
export const pickDownloads = (release: Release): Downloads => {
	const find = (test: (name: string) => boolean) => release.assets.find((a) => test(a.name))?.browser_download_url;
	return {
		version: release.tag_name || null,
		windows: find((n) => n.endsWith('-setup.exe')) ?? RELEASES,
		mac: find((n) => n.endsWith('-arm64.dmg')) ?? RELEASES
	};
};

export const latestDownloads = async (fetcher: typeof fetch = fetch, headers: Record<string, string> = {}): Promise<Downloads> => {
	try {
		const res = await fetcher('https://api.github.com/repos/pandacover/chat-v2/releases/latest', {
			headers: { accept: 'application/vnd.github+json', ...headers }
		});
		if (!res.ok) return fallback;
		return pickDownloads((await res.json()) as Release);
	} catch {
		return fallback;
	}
};
