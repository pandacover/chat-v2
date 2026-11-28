// /llms.txt (llmstxt.org): the page's facts as plain Markdown for language models and AI answer
// engines, from the same text the page shows (lib/content.ts). The latest release is read at build.
import { FAQ, HIGHLIGHTS, LICENSE_URL, MODELS, NAME, PLATFORMS, SUMMARY } from '#lib/content.js';
import { RELEASES, REPO } from '#lib/releases.js';
import { release } from '#lib/server/release.js';
import { absolute } from '#lib/site.js';
import type { RequestHandler } from './$types';

export const prerender = true;

export const GET: RequestHandler = async ({ fetch }) => {
	const d = await release(fetch);
	const home = absolute();
	const lines = [
		`# ${NAME}`,
		'',
		`> ${SUMMARY}`,
		'',
		`${NAME} is a desktop app for Claude. Everything you say goes into one chat with Tomo. Tomo answers quick things itself and hands anything that takes steps to a bot. The bot works in its own thread, in parallel, and reports back into the chat.`,
		'',
		'## Facts',
		'',
		`- Platforms: ${PLATFORMS}.`,
		`- Price: free; open source under the MIT license (${LICENSE_URL}). Replies use your own Claude sign-in or Anthropic API key.`,
		`- Models: ${MODELS.join(', ')}.`,
		`- Built on the Claude Agent SDK, with Electron and Svelte.`,
		d.version ? `- Latest version: ${d.version}.` : null,
		'',
		'## Features',
		'',
		...HIGHLIGHTS.map((h) => `- ${h}`),
		'',
		'## Questions',
		'',
		...FAQ.flatMap((f) => [`### ${f.q}`, '', f.a, '']),
		'## Links',
		'',
		home ? `- [Website](${home})` : null,
		`- [Download for Windows](${d.windows})`,
		`- [Download for Mac (Apple silicon)](${d.mac})`,
		`- [All releases](${RELEASES})`,
		`- [Source code](${REPO})`,
		''
	];
	return new Response(lines.filter((l) => l !== null).join('\n'), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
};
