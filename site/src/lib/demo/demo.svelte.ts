// The hero demo's conversation: what Tomo's chat shows, the bots' presence and the jobs in its
// sidebar. Four jobs are scripted the way the app runs them (Tomo hands the job to a bot, the bot
// works in its own thread and reports back, asking first or walking you through when it should);
// anything else gets a short, honest answer about who would take it. Nothing leaves the page.
import { inline, intentOf, titleOf, type BotId, type Scripted } from './intent';

export type Presence = 'idle' | 'working' | 'waiting' | 'done';

export const BOTS: Record<BotId, { name: string; tint: 'mascot' | 'blue' | 'green' | 'warm'; does: string }> = {
	tomo: { name: 'Tomo', tint: 'mascot', does: '' },
	scout: { name: 'Scout', tint: 'blue', does: 'looks things up in a browser you can watch' },
	otto: { name: 'Otto', tint: 'green', does: 'uses your computer, and asks before anything you can’t undo' },
	quill: { name: 'Quill', tint: 'warm', does: 'writes and edits' }
};

export type Msg = { id: number } & (
	| { kind: 'user'; text: string }
	| { kind: 'reply'; bot: BotId; job?: string; step?: string; html: string; thinking: boolean; meta?: string }
	| { kind: 'working'; bot: BotId; job: string; line: string }
	| { kind: 'report'; bot: BotId; job: string; html: string; artifact?: boolean }
	| { kind: 'approval'; bot: BotId; job: string; action: string; detail: string[]; state: 'waiting' | 'approved' | 'denied' | 'stopped' }
	| { kind: 'teach'; bot: BotId; job: string; steps: string[]; index: number; state: 'waiting' | 'done' | 'stopped' }
);

export interface Job {
	title: string;
	bot: BotId;
	need: 'waiting' | 'unread' | null;
}

class Stopped extends Error {}

export class Demo {
	messages = $state<Msg[]>([]);
	presence = $state<Record<BotId, Presence>>({ tomo: 'idle', scout: 'idle', otto: 'idle', quill: 'idle' });
	jobs = $state<Job[]>([]);
	running = $state(false);
	/** Scripts already played, so the suggestions can offer the others. */
	played = $state<Scripted[]>([]);

	#seq = 0;
	/** Messages sent while a reply ran, answered in turn. */
	#held: string[] = [];
	#run = 0;
	#waits = new Map<number, (value: boolean) => void>();
	#speed = 1;

	constructor() {
		if (typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches) this.#speed = 0.25;
	}

	get started() {
		return this.messages.length > 0;
	}

	/** The approval or Show-me step waiting on the visitor, if any. */
	get waiting() {
		return this.messages.find((m) => (m.kind === 'approval' || m.kind === 'teach') && m.state === 'waiting');
	}

	/**
	 * Sends a message. One sent while a reply runs shows at once and is answered when that reply
	 * ends, as the app holds a turn sent mid-reply.
	 */
	send(text: string) {
		const said = text.trim();
		if (!said) return;
		this.#push({ kind: 'user', text: said });
		if (this.running) this.#held.push(said);
		else this.#start(said);
	}

	#start(said: string) {
		const run = ++this.#run;
		this.running = true;
		const intent = intentOf(said);
		const play = intent.kind === 'scripted' ? this.#scripts[intent.script] : () => this.#freeform(run, said, intent.bot, intent.teach);
		if (intent.kind === 'scripted' && !this.played.includes(intent.script)) this.played.push(intent.script);
		void play(run)
			.catch((e) => {
				if (!(e instanceof Stopped)) throw e;
			})
			.finally(() => {
				if (run !== this.#run) return;
				const next = this.#held.shift();
				if (next) this.#start(next);
				else this.running = false;
			});
	}

	/** Stop, as the composer's Stop does: what was on its way stays as it got. */
	stop() {
		this.#run++;
		this.running = false;
		this.#held = [];
		for (const m of this.messages) {
			if (m.kind === 'reply') m.thinking = false;
			if ((m.kind === 'approval' || m.kind === 'teach') && m.state === 'waiting') m.state = 'stopped';
		}
		this.messages = this.messages.filter((m) => m.kind !== 'working');
		for (const id of Object.keys(this.presence) as BotId[]) if (this.presence[id] !== 'done') this.presence[id] = 'idle';
		for (const j of this.jobs) if (j.need === 'waiting') j.need = null;
		for (const resolve of this.#waits.values()) resolve(false);
		this.#waits.clear();
	}

	/** New topic: a clean chat. */
	reset() {
		this.stop();
		this.messages = [];
		this.jobs = [];
		this.played = [];
		this.presence = { tomo: 'idle', scout: 'idle', otto: 'idle', quill: 'idle' };
	}

	/** The visitor's answer to an approval card (true approves) or a Show-me step (true is Done). */
	answer(id: number, yes: boolean) {
		this.#waits.get(id)?.(yes);
	}

	// ------------------------------------------------------------------ helpers

	#push<T extends Msg['kind']>(m: Omit<Extract<Msg, { kind: T }>, 'id'> & { kind: T }) {
		this.messages.push({ ...m, id: ++this.#seq } as unknown as Msg);
		return this.messages.at(-1)! as Extract<Msg, { kind: T }>;
	}

	#sleep(run: number, ms: number) {
		return new Promise<void>((resolve, reject) =>
			setTimeout(() => (run === this.#run ? resolve() : reject(new Stopped())), ms * this.#speed)
		);
	}

	/** A reply that thinks for a moment, then streams in word by word. */
	async #reply(run: number, bot: BotId, text: string, opts: { job?: string; step?: string; meta?: string; think?: number } = {}) {
		const m = this.#push({ kind: 'reply', bot, job: opts.job, step: undefined, html: '', thinking: true });
		await this.#sleep(run, opts.think ?? 650);
		m.thinking = false;
		if (opts.step) {
			m.step = opts.step;
			await this.#sleep(run, 300);
		}
		const words = text.split(/(\s+)/);
		for (let i = 1; i <= words.length; i += 2) {
			m.html = inline(words.slice(0, i).join(''));
			await this.#sleep(run, 28 + Math.random() * 30);
		}
		m.html = inline(text);
		m.meta = opts.meta;
		return m;
	}

	/** A bot at work in its job's thread: a live line of what it is doing. */
	async #work(run: number, bot: BotId, job: string, lines: string[], each = 900) {
		this.presence[bot] = 'working';
		const w = this.#push({ kind: 'working', bot, job, line: lines[0] ?? '' });
		for (const line of lines) {
			w.line = line;
			await this.#sleep(run, each);
		}
		this.messages = this.messages.filter((m) => m.id !== w.id);
	}

	#job(bot: BotId, title: string) {
		this.jobs.unshift({ title, bot, need: null });
		return this.jobs[0]!;
	}

	#wait(run: number, id: number) {
		return new Promise<boolean>((resolve, reject) => {
			this.#waits.set(id, (yes) => {
				this.#waits.delete(id);
				if (run === this.#run) resolve(yes);
				else reject(new Stopped());
			});
		});
	}

	#report(bot: BotId, job: Job, html: string, artifact = false) {
		this.#push({ kind: 'report', bot, job: job.title, html, artifact });
		this.presence[bot] = 'done';
		job.need = 'unread';
	}

	// ------------------------------------------------------------------ the scripted jobs

	#scripts: Record<Scripted, (run: number) => Promise<void>> = {
		cafes: async (run) => {
			const title = 'Quiet cafés with good wifi';
			await this.#reply(run, 'tomo', "Scout's on it. I'll tell you what it finds.", {
				step: `Handed “${title}” to Scout`,
				meta: 'Sonnet 5.5 · 96 tok · $0.0041'
			});
			const job = this.#job('scout', title);
			await this.#work(run, 'scout', title, ['Opening localguide.com', 'Reading reviews of 12 cafés', 'Checking wifi speeds', 'Making a comparison card']);
			this.#report(
				'scout',
				job,
				'<p>I kept the three that reviewers call quiet and whose wifi holds up on video calls.</p><ol><li><strong>Leaf &amp; Ladder</strong>: the upstairs room is silent before 2 pm.</li><li><strong>Northside Roasters</strong>: an outlet at every seat. Busy at lunch.</li><li><strong>Margin Coffee</strong>: calm mornings. The wifi drops when it fills up.</li></ol>',
				true
			);
			await this.#sleep(run, 500);
			await this.#reply(run, 'tomo', 'Scout found them: **Leaf & Ladder** is the quietest, with the fastest wifi. Open the comparison card to see all three.', {
				job: title,
				meta: 'Sonnet 5.5 · 135 tok · $0.0020'
			});
		},

		downloads: async (run) => {
			const title = 'Tidy Downloads';
			await this.#reply(run, 'tomo', "Handed to Otto. It'll ask you before it deletes anything.", {
				step: `Handed “${title}” to Otto`,
				meta: 'Sonnet 5.5 · 88 tok · $0.0038'
			});
			const job = this.#job('otto', title);
			await this.#work(run, 'otto', title, ['Looking at the screen', 'Opening Downloads', 'Found 3 old installers'], 800);
			this.presence.otto = 'waiting';
			job.need = 'waiting';
			const card = this.#push({
				kind: 'approval',
				bot: 'otto',
				job: title,
				action: 'Delete 3 installers from Downloads?',
				detail: ['Setup-Zoom.exe', 'node-v26.msi', 'vlc-4.0.exe'],
				state: 'waiting'
			});
			const yes = await this.#wait(run, card.id);
			card.state = yes ? 'approved' : 'denied';
			job.need = null;
			if (yes) await this.#work(run, 'otto', title, ['Deleting 3 files'], 900);
			this.#report(
				'otto',
				job,
				yes ? '<p>Deleted Setup-Zoom.exe, node-v26.msi and vlc-4.0.exe. That freed 412 MB.</p>' : '<p>Left them alone. Nothing was deleted.</p>'
			);
			await this.#sleep(run, 400);
			await this.#reply(run, 'tomo', yes ? 'Done: Otto cleared the three installers out of Downloads.' : 'Okay, Otto left them where they were.', {
				job: title,
				meta: 'Sonnet 5.5 · 52 tok · $0.0011'
			});
		},

		nightlight: async (run) => {
			const title = 'Turn on Night light';
			await this.#reply(run, 'tomo', 'Otto will walk you through it on your screen, one step at a time.', {
				step: `Started a walkthrough with Otto`,
				meta: 'Sonnet 5.5 · 74 tok · $0.0032'
			});
			const job = this.#job('otto', title);
			await this.#work(run, 'otto', title, ['Looking at the screen'], 900);
			this.presence.otto = 'waiting';
			job.need = 'waiting';
			const card = this.#push({
				kind: 'teach',
				bot: 'otto',
				job: title,
				steps: ['Open Settings › System › Display', 'Switch on Night light'],
				index: 0,
				state: 'waiting'
			});
			while (card.index < card.steps.length) {
				if (!(await this.#wait(run, card.id))) {
					card.state = 'stopped';
					break;
				}
				if (card.index === card.steps.length - 1) break;
				card.index++;
			}
			job.need = null;
			const done = card.state !== 'stopped';
			if (done) card.state = 'done';
			this.#report('otto', job, done ? '<p>Night light is on. It turns itself on at sunset from now on.</p>' : '<p>Stopped the lesson. Nothing was changed.</p>');
			await this.#sleep(run, 400);
			await this.#reply(run, 'tomo', done ? "Nice, Night light's on." : 'No problem. Ask again whenever you like.', {
				job: title,
				meta: 'Sonnet 5.5 · 31 tok · $0.0007'
			});
		},

		email: async (run) => {
			const title = 'Thank-you email to landlord';
			await this.#reply(run, 'tomo', 'Quill will write you a draft.', {
				step: `Handed “${title}” to Quill`,
				meta: 'Sonnet 5.5 · 62 tok · $0.0027'
			});
			const job = this.#job('quill', title);
			await this.#work(run, 'quill', title, ['Writing a draft', 'Reading it over'], 1100);
			this.#report(
				'quill',
				job,
				'<p><strong>Subject:</strong> Thank you for fixing the heating</p><p>Hi Sam,</p><p>Thank you for sending someone so quickly about the heating. It has been warm and steady all week, and it made a real difference.</p><p>Best,<br />Alex</p>'
			);
			await this.#sleep(run, 400);
			await this.#reply(run, 'tomo', "Quill's draft is ready. Want it warmer, or shorter?", { job: title, meta: 'Sonnet 5.5 · 40 tok · $0.0009' });
		}
	};

	/** Anything else: who would take it in the app, said plainly, since this page can't run it. */
	async #freeform(run: number, said: string, bot: BotId, teach: boolean) {
		if (bot === 'tomo') {
			await this.#reply(
				run,
				'tomo',
				"In the app, I'd answer that one myself, on Claude: quick questions stay right here. This page only plays a few jobs. Try one of the suggestions below.",
				{ meta: 'Demo' }
			);
			return;
		}
		const who = BOTS[bot];
		const how = teach ? 'walk you through it on your screen, one step at a time' : who.does;
		await this.#reply(
			run,
			'tomo',
			`In the app, I'd hand “${titleOf(said)}” to **${who.name}**, who ${how}, and tell you here when it's done. This page only plays a few jobs. Try one of the suggestions below.`,
			{ meta: 'Demo' }
		);
	}
}
