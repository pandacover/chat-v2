// /robots.txt: everyone may read everything. Search engines and AI crawlers are named so that a
// host's default rules for them can't shut them out, and the sitemap is listed when known.
import { absolute } from '#lib/site.js';
import type { RequestHandler } from './$types';

export const prerender = true;

const AI_CRAWLERS = [
	'GPTBot',
	'OAI-SearchBot',
	'ChatGPT-User',
	'ClaudeBot',
	'Claude-User',
	'Claude-SearchBot',
	'PerplexityBot',
	'Perplexity-User',
	'Google-Extended',
	'Applebot-Extended',
	'CCBot',
	'Meta-ExternalAgent',
	'Amazonbot',
	'DuckAssistBot',
	'MistralAI-User'
];

export const GET: RequestHandler = () => {
	const sitemap = absolute('sitemap.xml');
	const body = [
		'User-agent: *',
		'Allow: /',
		'',
		...AI_CRAWLERS.flatMap((bot) => [`User-agent: ${bot}`, 'Allow: /', '']),
		sitemap ? `Sitemap: ${sitemap}` : '',
		''
	].join('\n');
	return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
};
