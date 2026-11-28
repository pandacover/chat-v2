// What the page says about Tomo, in one place: the page shows it, and the structured data
// (JSON-LD) and /llms.txt that search and AI answer engines read are built from the same text, so
// they never disagree. Keep each fact true to the app (README.md at the repo root).
import { REPO } from './releases.js';

export const NAME = 'Tomo';
/** The one-sentence answer to "what is Tomo?". */
export const SUMMARY =
	'Tomo is a free, open-source desktop app for Claude, for Windows and macOS. Tell it what you need, typed or spoken; its bots browse the web, use your computer, and report back.';
export const DESCRIPTION =
	'Tomo is a free, open-source desktop app for Claude. Tell it what you need, typed or spoken: its bots browse, use your computer, and report back. Windows and macOS.';

export const PLATFORMS = 'Windows, and macOS on Apple silicon';
export const MODELS = ['Fable 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5'];
export const LICENSE_URL = `${REPO}/blob/main/LICENSE`;

/** What it does, a line each (the page's "details" grid, and the feature list in structured data). */
export const FEATURES: Array<{ icon: string; title: string; text: string }> = [
	{ icon: 'git-branch', title: 'Branches and forks', text: 'Edit a message or regenerate a reply. Nothing is overwritten.' },
	{ icon: 'brain', title: 'Memory', text: 'Remembers what matters about you, with every version kept.' },
	{ icon: 'paperclip', title: 'Files and video', text: 'Images, PDFs, text, and videos up to 1 GB, watched and heard.' },
	{ icon: 'plug', title: 'Your own tools', text: 'Add MCP servers in Settings and choose which bots get them.' },
	{ icon: 'coins', title: 'Cost on every reply', text: 'Tokens and dollars under each answer, and per job.' },
	{ icon: 'key-round', title: 'Your sign-in', text: 'Your Claude sign-in, or an API key kept in the OS keychain.' },
	{ icon: 'rotate-cw', title: 'Keeps going', text: 'Close the window mid-reply and it finishes. Continue picks up after a quit.' },
	{ icon: 'scroll-text', title: 'Export a log', text: "One zip of a job's threads, tool calls and files, for a bug report." }
];

/** The headline features, for structured data and llms.txt (the page shows them as screenshots). */
export const HIGHLIGHTS = [
	'One chat with Tomo, which hands work that takes steps to bots, each in a thread of its own',
	'Bots browse the web in a built-in browser you can watch',
	'Uses your computer on Windows and macOS: sees the screen, uses your apps, finds your files',
	"Asks for your OK before anything you can't take back",
	'"Show me how": highlights each control on your screen and waits while you do it yourself',
	'Make your own bots, each with its own model, instructions and tools',
	'Voice input: hold the mic or press Ctrl+M',
	'HTML artifacts (pages, cards, charts) open beside the chat',
	...FEATURES.map((f) => `${f.title}: ${f.text}`)
];

export const FAQ: Array<{ q: string; a: string }> = [
	{ q: 'What is Tomo?', a: SUMMARY },
	{
		q: 'Is Tomo free?',
		a: 'Yes. Tomo is free and open source under the MIT license. Replies run on your own Claude sign-in or Anthropic API key, so you pay only for your Claude plan or API use. Every reply shows its tokens and cost.'
	},
	{
		q: 'Which computers does it run on?',
		a: 'Windows, and macOS on Apple silicon. Installed apps update themselves. The Mac app is not notarized yet, so the first time you open it, choose Open Anyway in Privacy & Security.'
	},
	{
		q: 'Which Claude models can it use?',
		a: `${MODELS.slice(0, -1).join(', ')} and ${MODELS.at(-1)}. Each bot can have its own model and thinking level.`
	},
	{
		q: 'Is it safe to let it use my computer?',
		a: "It asks for your OK before anything you can't take back: deleting, sending, buying, installing or changing settings. Commands that only read run freely; other commands and file writes ask first. Moving the mouse pauses it, and Ctrl+Alt+Esc stops it from any app."
	},
	{
		q: 'Can it teach me instead of doing it?',
		a: 'Yes. Say "show me how…" and it highlights each control on your screen and waits while you do it yourself. Type "just do it" to have it finish for you.'
	},
	{
		q: 'Where are my chats and keys kept?',
		a: 'On your computer. Chats, branches and memory are in a local SQLite database, and API keys are encrypted with the operating system keychain.'
	},
	{
		q: 'Can I connect my own tools?',
		a: 'Yes. Add MCP servers in Settings › Connections, by command, URL or pasted JSON, and choose which bots may use them and which tools ask first.'
	}
];
