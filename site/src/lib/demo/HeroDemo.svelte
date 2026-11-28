<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { fly, slide } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import Paperclip from '@lucide/svelte/icons/paperclip';
	import SlidersVertical from '@lucide/svelte/icons/sliders-vertical';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import Mic from '@lucide/svelte/icons/mic';
	import ArrowUp from '@lucide/svelte/icons/arrow-up';
	import Square from '@lucide/svelte/icons/square';
	import MessageSquare from '@lucide/svelte/icons/message-square';
	import AppWindow from '@lucide/svelte/icons/app-window';
	import SquarePen from '@lucide/svelte/icons/square-pen';
	import { Button } from '#lib/components/ui/button/index.js';
	import DemoAvatar from './DemoAvatar.svelte';
	import { BOTS, Demo, type Presence } from './demo.svelte.js';
	import { SUGGESTIONS, type BotId } from './intent.js';

	// Home's composer, and what happens when you send: Tomo's chat, played out on the page.
	const demo = new Demo();
	let text = $state('');
	let field: HTMLTextAreaElement | undefined = $state();
	let root: HTMLDivElement | undefined = $state();
	let scroller: HTMLDivElement | undefined = $state();
	let content: HTMLDivElement | undefined = $state();
	let preview = $state(false);

	const PRESENCE: Record<Presence, string> = { idle: '', working: 'Working', waiting: 'Waiting for you', done: 'Done' };
	const workers: BotId[] = ['scout', 'otto', 'quill'];
	const left = $derived(SUGGESTIONS.filter((s) => !demo.played.includes(s.script)));

	const send = async (said = text) => {
		if (!said.trim()) return;
		// The composer moves into the chat on the first message; keep the caret in it if it was there.
		const typing = document.activeElement === field;
		pinned = true;
		demo.send(said);
		text = '';
		preview = false;
		await tick();
		if (typing) field?.focus();
	};

	const onkeydown = (e: KeyboardEvent) => {
		if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.ctrlKey && !e.metaKey) {
			e.preventDefault();
			void send();
		}
	};

	// An approval card answers to Ctrl/⌘ Enter and Esc, as in the app, while the page's focus is
	// in the demo or nowhere in particular.
	const onwindowkey = (e: KeyboardEvent) => {
		const w = demo.waiting;
		if (w?.kind !== 'approval') return;
		const a = document.activeElement;
		if (a && a !== document.body && !root?.contains(a)) return;
		if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			demo.answer(w.id, true);
		} else if (e.key === 'Escape') {
			e.preventDefault();
			demo.answer(w.id, false);
		}
	};

	// The thread stays pinned to its end while it grows, unless the visitor scrolled up to read.
	let pinned = true;
	$effect(() => {
		const s = scroller;
		const c = content;
		if (!s || !c) return;
		const onscroll = () => (pinned = s.scrollHeight - s.scrollTop - s.clientHeight < 40);
		const ro = new ResizeObserver(() => {
			if (pinned) s.scrollTop = s.scrollHeight;
		});
		ro.observe(c);
		s.addEventListener('scroll', onscroll, { passive: true });
		return () => {
			ro.disconnect();
			s.removeEventListener('scroll', onscroll);
		};
	});

	// Cmd on a Mac, Ctrl elsewhere, as the app's shortcuts.
	let mod = $state('Ctrl');
	onMount(() => {
		if (/Mac/i.test(navigator.platform)) mod = '⌘';
	});

	const newTopic = async () => {
		demo.reset();
		text = '';
		await tick();
		field?.focus();
	};
</script>

<svelte:window onkeydown={onwindowkey} />

{#snippet composer()}
	<form
		class="relative {demo.started ? 'mx-3 mb-3 rounded-[18px] bg-card shadow-[0_0_0_1px_var(--line),var(--shadow-sm)]' : ''}"
		onsubmit={(e) => {
			e.preventDefault();
			void send();
		}}
	>
		<label for="demo-input" class="sr-only">Message Tomo</label>
		<textarea
			id="demo-input"
			bind:this={field}
			bind:value={text}
			{onkeydown}
			rows="1"
			placeholder={demo.started ? 'Reply' : 'Ask Tomo anything'}
			class="block max-h-[132px] w-full resize-none bg-transparent px-5 pt-4 text-[15px] leading-relaxed text-fg outline-none [field-sizing:content] placeholder:text-fg-4 {demo.started
				? 'min-h-[52px]'
				: 'min-h-[76px]'}"
		></textarea>
		<div class="flex items-center gap-1 px-3 pb-3">
			<span class="grid size-8 place-items-center text-fg-3" aria-hidden="true"><Paperclip class="size-[17px]" /></span>
			<span class="grid size-8 place-items-center text-fg-3" aria-hidden="true"><SlidersVertical class="size-[17px]" /></span>
			<span class="ml-auto inline-flex items-center gap-1 pr-2 text-[13.5px] font-medium text-fg-2" aria-hidden="true"
				>Sonnet 5.5 <ChevronDown class="size-3.5 text-fg-3" /></span
			>
			<span class="grid size-8 place-items-center text-fg-2" aria-hidden="true"><Mic class="size-[17px]" /></span>
			{#if demo.running}
				<button type="button" class="grid size-9 place-items-center rounded-full bg-solid text-on-solid" aria-label="Stop" onclick={() => demo.stop()}>
					<Square class="size-3.5 fill-current" />
				</button>
			{:else}
				<button
					type="submit"
					class="grid size-9 place-items-center rounded-full transition-colors duration-200 {text.trim() ? 'bg-solid text-on-solid' : 'bg-wash text-fg-4'}"
					aria-label="Send"
					disabled={!text.trim()}
				>
					<ArrowUp class="size-[17px]" />
				</button>
			{/if}
		</div>
	</form>
{/snippet}

{#snippet head(bot: BotId, job?: string, label?: string, presence?: Presence)}
	<div class="flex min-w-0 items-center gap-2 text-[13.5px]">
		<DemoAvatar {bot} size={20} {presence} />
		<span class="shrink-0 font-medium text-fg">{BOTS[bot].name}</span>
		{#if label}<span class="mono-label !text-[10px]">{label}</span>{/if}
		{#if job}<span class="truncate text-fg-3">· {job}</span>{/if}
	</div>
{/snippet}

<div bind:this={root} class="mx-auto w-full text-left transition-[max-width] duration-500 ease-out {demo.started ? 'max-w-[980px]' : 'max-w-[720px]'}">
	<div class="glass-float relative overflow-hidden rounded-[22px]">
		{#if demo.started}
			<div class="flex h-[min(560px,72vh)]" transition:slide={{ duration: 450, easing: cubicOut }}>
				<!-- The sidebar: Tomo, the bots and how each is doing, and the jobs. -->
				<aside class="hidden w-[208px] shrink-0 flex-col gap-0.5 bg-side px-2.5 py-3 md:flex" aria-label="Bots and jobs">
					<div class="glass flex h-9 items-center gap-2.5 rounded-[10px] px-2.5 text-[13.5px] font-medium">
						<DemoAvatar bot="tomo" size={20} />
						Tomo
						<button class="ml-auto grid size-7 place-items-center rounded-lg text-fg-3 hover:bg-wash hover:text-fg" aria-label="New topic" title="New topic" onclick={newTopic}>
							<SquarePen class="size-3.5" />
						</button>
					</div>
					<p class="mono-label mt-4 mb-1.5 px-2.5">Bots</p>
					{#each workers as id (id)}
						{@const p = demo.presence[id]}
						<div class="flex h-8 items-center gap-2.5 px-2.5 text-[13.5px]">
							<DemoAvatar bot={id} size={20} presence={p} />
							<span class="text-fg-2">{BOTS[id].name}</span>
							<span class="ml-auto font-mono text-[10.5px] {p === 'waiting' ? 'text-danger' : 'text-fg-3'}">{PRESENCE[p]}</span>
						</div>
					{/each}
					{#if demo.jobs.length}
						<div class="mt-3 flex flex-col gap-0.5">
							{#each demo.jobs as j (j.title)}
								<div class="flex h-8 items-center gap-2 px-2.5 text-[13px]" in:fly={{ x: -8, duration: 300 }}>
									<DemoAvatar bot={j.bot} size={16} />
									<span class="min-w-0 flex-1 truncate text-fg-2">{j.title}</span>
									{#if j.need}<span class="size-2 shrink-0 rounded-full {j.need === 'waiting' ? 'bg-danger' : 'bg-blue'}"></span>{/if}
								</div>
							{/each}
						</div>
					{/if}
				</aside>

				<!-- Tomo's chat. -->
				<div class="flex min-w-0 flex-1 flex-col bg-canvas">
					<div bind:this={scroller} class="min-h-0 flex-1 overflow-y-auto px-4 pt-5 sm:px-6">
						<div bind:this={content} class="mx-auto flex max-w-[620px] flex-col gap-5 pb-4" aria-live="polite">
							{#each demo.messages as m (m.id)}
								<div in:fly={{ y: 8, duration: 280 }}>
									{#if m.kind === 'user'}
										<div class="flex justify-end">
											<p class="max-w-[85%] rounded-[18px] bg-bubble px-4 py-2.5 text-[14.5px] leading-relaxed whitespace-pre-wrap text-fg">{m.text}</p>
										</div>
									{:else if m.kind === 'reply'}
										{@render head(m.bot, m.job)}
										{#if m.thinking}<p class="thinking mt-2 text-[14px]">Thinking</p>{/if}
										{#if m.step}
											<div class="mt-2.5 flex items-center gap-2.5 rounded-[12px] px-3.5 py-2 text-[13px] shadow-[0_0_0_1px_var(--line)]" in:fly={{ y: 4, duration: 220 }}>
												<MessageSquare class="size-4 shrink-0 text-fg-3" />
												<span class="shrink-0 text-fg-2">Bots</span>
												<span class="mono-stat shrink-0 whitespace-nowrap">1 step</span>
												<span class="truncate text-fg-3">{m.step}</span>
											</div>
										{/if}
										{#if m.html}<p class="demo-prose mt-2.5">{@html m.html}</p>{/if}
										{#if m.meta}<p class="mono-stat mt-2">{m.meta}</p>{/if}
									{:else if m.kind === 'working'}
										<div class="flex items-center gap-3 rounded-[14px] bg-card px-3.5 py-3 shadow-[0_0_0_1px_var(--ring),var(--shadow-sm)]">
											<DemoAvatar bot={m.bot} size={24} presence="working" />
											<div class="min-w-0">
												<p class="truncate text-[12.5px] text-fg-3"><span class="font-medium text-fg-2">{BOTS[m.bot].name}</span> · {m.job}</p>
												<p class="thinking text-[13.5px]">{m.line}</p>
											</div>
										</div>
									{:else if m.kind === 'report'}
										<div class="rounded-[16px] bg-card px-4 py-3.5 shadow-[0_0_0_1px_var(--ring),var(--shadow-sm)]">
											{@render head(m.bot, m.job, 'Report', 'done')}
											<div class="demo-prose mt-2">{@html m.html}</div>
											{#if m.artifact}
												<button
													class="mt-3 flex w-full max-w-[340px] items-center gap-3 rounded-[12px] p-1.5 pr-3 text-left shadow-[0_0_0_1px_var(--line)] transition-colors hover:bg-wash"
													aria-expanded={preview}
													onclick={() => (preview = !preview)}
												>
													<span class="grid size-9 shrink-0 place-items-center rounded-[9px]" style="background: var(--thumb)"><AppWindow class="size-4 text-fg-2" /></span>
													<span class="min-w-0 flex-1">
														<span class="block text-[13.5px] font-medium text-fg">Café comparison</span>
														<span class="block text-[12px] text-fg-3">Artifact · HTML · 13 lines</span>
													</span>
													<ChevronRight class="size-4 text-fg-3 transition-transform {preview ? 'rotate-90' : ''}" />
												</button>
												{#if preview}
													<div class="mt-3 grid gap-2" transition:slide={{ duration: 260 }}>
														{#each [['Leaf & Ladder', 9.2, 'Upstairs room, no music before 2 pm · 120 Mbps'], ['Northside Roasters', 8.4, 'Outlet at every seat · busy at lunch · 85 Mbps'], ['Margin Coffee', 7.1, 'Calm mornings · wifi drops when full · 40 Mbps']] as [name, score, note] (name)}
															<div class="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 rounded-[12px] bg-canvas px-3.5 py-2.5 shadow-[0_0_0_1px_var(--ring)]">
																<span class="text-[13.5px] font-semibold">{name}</span>
																<span class="font-mono text-[15px] font-semibold">{score}</span>
																<span class="text-[12px] text-fg-3">{note}</span>
																<span class="col-span-2 h-1.5 overflow-hidden rounded-full bg-wash"
																	><i class="block h-full rounded-full bg-blue" style="width: {Number(score) * 10}%"></i></span
																>
															</div>
														{/each}
													</div>
												{/if}
											{/if}
										</div>
									{:else if m.kind === 'approval'}
										<p class="mb-1.5 text-[12.5px] text-fg-3">From {BOTS[m.bot].name}'s thread on “{m.job}”</p>
										<div
											class="rounded-[16px] bg-card px-4 py-3.5 {m.state === 'waiting'
												? 'shadow-[0_0_0_1px_color-mix(in_srgb,var(--danger)_45%,transparent),var(--shadow-sm)]'
												: 'shadow-[0_0_0_1px_var(--ring)]'}"
										>
											{#if m.state === 'waiting'}
												<p class="mono-label flex items-center gap-1.5 !text-danger"><i class="size-1.5 rounded-full bg-danger"></i>Needs your OK</p>
											{:else}
												<p class="mono-label">{m.state === 'approved' ? 'Approved' : m.state === 'denied' ? 'Denied' : 'Stopped'}</p>
											{/if}
											<p class="mt-2 text-[16px] text-fg">{m.action}</p>
											<pre class="mt-2.5 rounded-[10px] bg-canvas px-3 py-2 font-mono text-[12.5px] leading-relaxed text-fg-2 shadow-[0_0_0_1px_var(--line)]">{m.detail.join('\n')}</pre>
											{#if m.state === 'waiting'}
												<div class="mt-3 flex gap-2">
													<Button size="sm" onclick={() => demo.answer(m.id, true)}>
														Approve <kbd class="font-mono text-[10.5px] opacity-60">{mod} ↵</kbd>
													</Button>
													<Button size="sm" variant="outline" onclick={() => demo.answer(m.id, false)}>
														Deny <kbd class="font-mono text-[10.5px] opacity-60">Esc</kbd>
													</Button>
												</div>
											{/if}
										</div>
									{:else if m.kind === 'teach'}
										{@render head(m.bot, m.job)}
										<div class="mt-2.5 rounded-[16px] bg-card px-4 py-3.5 shadow-[0_0_0_1px_var(--ring),var(--shadow-sm)]">
											<div class="flex items-center justify-between">
												<p class="mono-label flex items-center gap-1.5"><i class="size-1.5 rounded-full bg-fg-3"></i>{m.state === 'waiting' ? 'Showing you' : m.state === 'done' ? 'Done' : 'Stopped'}</p>
												<p class="mono-label">Step {m.index + 1} of {m.steps.length}</p>
											</div>
											<p class="mt-2 text-[16px] text-fg">{m.steps[m.index]}</p>
											{#if m.state === 'waiting'}
												<p class="mt-1 text-[13px] text-fg-3">Do it on screen, then press Done.</p>
											{/if}
											<div class="mt-3 h-1 overflow-hidden rounded-full bg-wash">
												<i class="block h-full rounded-full bg-fg transition-[width] duration-500" style="width: {((m.index + (m.state === 'done' ? 1 : 0.5)) / m.steps.length) * 100}%"></i>
											</div>
											{#if m.state === 'waiting'}
												<div class="mt-3 flex items-center justify-between">
													<Button size="sm" onclick={() => demo.answer(m.id, true)}>Done</Button>
													<Button size="sm" variant="ghost" onclick={() => demo.answer(m.id, false)}>Stop lesson</Button>
												</div>
											{/if}
										</div>
									{/if}
								</div>
							{/each}
						</div>
					</div>
					{@render composer()}
				</div>
			</div>
		{:else}
			{@render composer()}
		{/if}
	</div>

	<!-- What to try, and a fresh start. -->
	<div class="mt-4 flex flex-wrap items-center justify-center gap-2">
		{#each left as s (s.script)}
			<Button variant="outline" size="sm" disabled={demo.running} onclick={() => void send(s.text)}>{s.text}</Button>
		{/each}
		{#if demo.started && !demo.running}
			<Button variant="ghost" size="sm" onclick={newTopic}><SquarePen class="size-3.5" />New topic</Button>
		{/if}
	</div>
</div>

<style>
	.demo-prose {
		font-size: 14.5px;
		line-height: 1.65;
		color: var(--fg-2);
	}
	.demo-prose :global(strong) {
		color: var(--fg);
		font-weight: 600;
	}
	.demo-prose :global(p + p),
	.demo-prose :global(p + ol) {
		margin-top: 0.6em;
	}
	.demo-prose :global(ol) {
		list-style: decimal;
		padding-left: 1.3em;
	}
	.demo-prose :global(ol > li::marker) {
		color: var(--fg-4);
		font-family: var(--font-mono);
		font-size: 0.8em;
	}
	.demo-prose :global(li + li) {
		margin-top: 0.25em;
	}
</style>
