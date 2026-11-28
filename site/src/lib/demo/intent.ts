// What the hero demo does with a message. Four jobs are scripted end to end (the suggestions); any
// other message gets an honest answer about who would take it in the app, read from its wording.
export type BotId = 'tomo' | 'scout' | 'otto' | 'quill';
export type Scripted = 'cafes' | 'downloads' | 'nightlight' | 'email';
export type Intent = { kind: 'scripted'; script: Scripted } | { kind: 'freeform'; bot: BotId; teach: boolean };

export const SUGGESTIONS: Array<{ script: Scripted; text: string }> = [
	{ script: 'cafes', text: 'Find three quiet cafés near me with good wifi' },
	{ script: 'downloads', text: 'Clear the old installers out of my Downloads' },
	{ script: 'nightlight', text: 'Show me how to turn on Night light' },
	{ script: 'email', text: 'Draft a thank-you email to my landlord' }
];

const has = (text: string, re: RegExp) => re.test(text);

export const intentOf = (raw: string): Intent => {
	const text = raw.trim().toLowerCase();
	if (has(text, /caf[eé]s?\b|coffee shop/)) return { kind: 'scripted', script: 'cafes' };
	if (has(text, /installer|downloads\b/)) return { kind: 'scripted', script: 'downloads' };
	if (has(text, /night ?light/)) return { kind: 'scripted', script: 'nightlight' };
	if (has(text, /thank[- ]?you|landlord/) && has(text, /email|mail|note|letter|draft|write/)) return { kind: 'scripted', script: 'email' };

	const teach = has(text, /^(please )?(show me|how (do|can|would) i|how to|walk me|teach me|guide me)\b/);
	if (teach) return { kind: 'freeform', bot: 'otto', teach: true };
	if (has(text, /\b(write|draft|email|letter|essay|summari[sz]e|rewrite|proofread|poem|reply to|cover letter|edit (my|this))\b/))
		return { kind: 'freeform', bot: 'quill', teach: false };
	if (
		has(
			text,
			/\b(file|files|folder|desktop|install|uninstall|setting|settings|screenshot|rename|delete|clean ?up|organi[sz]e|open (the |my )?app|my computer|my laptop|my pc)\b/
		)
	)
		return { kind: 'freeform', bot: 'otto', teach: false };
	if (has(text, /\b(find|search|look up|look for|compare|best|research|price|prices|book|flight|flights|hotel|news|near me|recipe|where)\b/))
		return { kind: 'freeform', bot: 'scout', teach: false };
	return { kind: 'freeform', bot: 'tomo', teach: false };
};

/** A short job title from what the visitor typed: its first words, capitalised. */
export const titleOf = (raw: string, words = 6) => {
	const parts = raw.trim().replace(/[.?!]+$/, '').split(/\s+/).slice(0, words);
	const t = parts.join(' ');
	return t.charAt(0).toUpperCase() + t.slice(1) + (raw.trim().split(/\s+/).length > words ? '…' : '');
};

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Markdown's **bold** in streamed prose; a marker that hasn't closed yet stays hidden. */
export const inline = (text: string) => {
	let s = escape(text);
	s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
	return s.replace(/\*\*[^*]*$/, (m) => m.slice(2)).replace(/\*+$/, '');
};
