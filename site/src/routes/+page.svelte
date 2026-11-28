<script lang="ts">
	import { onMount } from 'svelte';
	import { asset, resolve } from '$app/paths';
	import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import Plus from '@lucide/svelte/icons/plus';
	import GitBranch from '@lucide/svelte/icons/git-branch';
	import Brain from '@lucide/svelte/icons/brain';
	import Paperclip from '@lucide/svelte/icons/paperclip';
	import Plug from '@lucide/svelte/icons/plug';
	import Coins from '@lucide/svelte/icons/coins';
	import KeyRound from '@lucide/svelte/icons/key-round';
	import RotateCw from '@lucide/svelte/icons/rotate-cw';
	import ScrollText from '@lucide/svelte/icons/scroll-text';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import Shot, { type ShotName } from '#lib/components/Shot.svelte';
	import ThemeSwitch from '#lib/components/ThemeSwitch.svelte';
	import HeroDemo from '#lib/demo/HeroDemo.svelte';
	import BrandIcon from '#lib/components/BrandIcon.svelte';
	import { REPO } from '#lib/releases.js';
	import { DESCRIPTION, FAQ, FEATURES, HIGHLIGHTS, LICENSE_URL, NAME, SUMMARY } from '#lib/content.js';
	import { absolute } from '#lib/site.js';
	import { reveal } from '#lib/reveal.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	// The release read at build time (+page.server.ts).
	const downloads = $derived(data.downloads);
	let mac = $state(false);
	onMount(() => {
		mac = /Mac/i.test(navigator.platform) || /Macintosh/.test(navigator.userAgent);
	});

	// The tour: one job, from asking Tomo to what its bot made.
	const tour: Array<{ id: string; label: string; shot: ShotName; alt: string; caption: string }> = [
		{
			id: 'ask',
			label: 'You and Tomo',
			shot: 'chat',
			alt: "Tomo's chat: the user asks for quiet cafés, Tomo hands it to Scout, and Scout's report comes back.",
			caption: 'Ask Tomo. Anything that takes steps goes to a bot, in a thread of its own, while you carry on.'
		},
		{
			id: 'work',
			label: "Scout's thread",
			shot: 'browser',
			alt: "Scout's thread on the job, with the built-in browser open beside it on a page of café reviews.",
			caption: 'Bots browse in a built-in browser you can watch, and you can talk to any of them in their thread.'
		},
		{
			id: 'made',
			label: 'What it made',
			shot: 'artifact',
			alt: 'The comparison card Scout made, open in the panel beside the thread.',
			caption: 'Pages and cards a bot makes open beside the chat, with every version kept.'
		}
	];
	let tab = $state('ask');

	const ICONS = {
		'git-branch': GitBranch,
		brain: Brain,
		paperclip: Paperclip,
		plug: Plug,
		coins: Coins,
		'key-round': KeyRound,
		'rotate-cw': RotateCw,
		'scroll-text': ScrollText
	};

	// What search and AI answer engines read about the page (the same facts it shows: lib/content.ts).
	const title = `${NAME}: a desktop app for Claude, with bots that browse and use your computer`;
	const home = absolute();
	const ogImage = absolute('og.png');
	const jsonLd = $derived(
		JSON.stringify([
			{
				'@context': 'https://schema.org',
				'@type': 'SoftwareApplication',
				name: NAME,
				description: SUMMARY,
				applicationCategory: 'ProductivityApplication',
				applicationSubCategory: 'AI assistant',
				operatingSystem: 'Windows, macOS',
				...(downloads.version ? { softwareVersion: downloads.version.replace(/^v/, '') } : {}),
				downloadUrl: [downloads.windows, downloads.mac],
				offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
				isAccessibleForFree: true,
				license: LICENSE_URL,
				featureList: HIGHLIGHTS,
				sameAs: [REPO],
				author: { '@type': 'Person', name: 'pandacover', url: 'https://github.com/pandacover' },
				...(home ? { url: home, screenshot: ['chat', 'browser', 'artifact'].map((n) => absolute(`shots/${n}-light.webp`)) } : {}),
				...(ogImage ? { image: ogImage } : {})
			},
			{
				'@context': 'https://schema.org',
				'@type': 'FAQPage',
				mainEntity: FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } }))
			}
		]).replace(/</g, '\\u003c')
	);
</script>

<svelte:head>
	<title>{title}</title>
	<meta name="description" content={DESCRIPTION} />
	{#if home}<link rel="canonical" href={home} />{/if}
	<link rel="alternate" type="text/plain" title="{NAME} for language models" href={resolve('/llms.txt')} />
	<meta property="og:type" content="website" />
	<meta property="og:site_name" content={NAME} />
	<meta property="og:title" content={title} />
	<meta property="og:description" content={DESCRIPTION} />
	{#if home}<meta property="og:url" content={home} />{/if}
	{#if ogImage}
		<meta property="og:image" content={ogImage} />
		<meta property="og:image:width" content="1200" />
		<meta property="og:image:height" content="630" />
		<meta property="og:image:alt" content="Tomo's chat, with its bots at work" />
	{/if}
	<meta name="twitter:card" content={ogImage ? 'summary_large_image' : 'summary'} />
	<meta name="twitter:title" content={title} />
	<meta name="twitter:description" content={DESCRIPTION} />
	{#if ogImage}<meta name="twitter:image" content={ogImage} />{/if}
	{@html `<script type="application/ld+json">${jsonLd}</script>`}
</svelte:head>

{#snippet downloadButtons(size: 'default' | 'lg')}
	{@const win = { href: downloads.windows, label: 'Download for Windows', os: 'windows' as const }}
	{@const mc = { href: downloads.mac, label: 'Download for Mac', os: 'apple' as const }}
	{#each mac ? [mc, win] : [win, mc] as d, i (d.label)}
		<Button href={d.href} {size} variant={i === 0 ? 'default' : 'outline'} data-download={d.os === 'apple' ? 'mac' : 'windows'}>
			<BrandIcon name={d.os} class={d.os === 'apple' ? 'size-[17px] -translate-y-px' : 'size-[15px]'} />
			{d.label}
		</Button>
	{/each}
{/snippet}

{#snippet feature(f: { span: string; title: string; text?: string; shot: ShotName; alt: string; narrow?: boolean; wide?: boolean })}
	<div class="flex {f.span}" use:reveal>
		<Card.Root class="w-full {f.wide ? 'lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.7fr)] lg:items-center' : ''}">
			<Card.Header>
				<h3 class="display text-[26px] !leading-[1.15]">{f.title}</h3>
				{#if f.text}<Card.Description class="text-[14.5px] leading-relaxed text-fg-3">{f.text}</Card.Description>{/if}
			</Card.Header>
			<Card.Content class="mt-auto pt-3 {f.wide ? 'lg:mt-0 lg:pt-0 lg:pl-0' : ''}">
				<div class="mx-auto overflow-hidden rounded-[14px] shadow-[0_0_0_1px_var(--ring)] {f.narrow ? 'max-w-[320px]' : ''}">
					<Shot name={f.shot} alt={f.alt} sizes={f.narrow ? '320px' : f.wide ? '(min-width: 1024px) 680px, 90vw' : '(min-width: 1024px) 720px, 90vw'} />
				</div>
			</Card.Content>
		</Card.Root>
	</div>
{/snippet}

<!-- The app bar: the strip of sidebar colour above the canvas, as in the app. -->
<header class="sticky top-0 z-40 bg-side/80 backdrop-blur-xl backdrop-saturate-150">
	<nav class="flex h-14 items-center gap-2 px-4 sm:px-5" aria-label="Main">
		<a href="#top" class="mr-auto flex items-center gap-2 rounded-full pr-2 text-[15px] font-medium">
			<img src={asset('logo-176.webp')} alt="" width="26" height="26" class="size-[26px]" />
			Tomo
		</a>
		<div class="hidden items-center gap-1 md:flex">
			<Button href="#tour" variant="ghost" size="sm">Tour</Button>
			<Button href="#features" variant="ghost" size="sm">Features</Button>
			<Button href={REPO} variant="ghost" size="sm">GitHub <ArrowUpRight class="size-3.5" /></Button>
		</div>
		<div class="hidden sm:block"><ThemeSwitch compact /></div>
		<Button href="#download" size="sm" class="ml-1">Download</Button>
	</nav>
</header>

<!-- The canvas: the white workspace inset on the sidebar colour, with its faint glow. -->
<main id="top" class="relative mx-2 overflow-hidden rounded-[20px] bg-canvas shadow-[0_0_0_1px_var(--ring),var(--shadow-sm)] sm:mx-3">
	<div class="pointer-events-none absolute inset-0" style="background: var(--canvas-glow)"></div>

	<!-- Home, as the app opens on it. -->
	<section class="relative flex flex-col items-center px-5 pt-14 pb-6 text-center sm:pt-20">
		<img src={asset('logo-176.webp')} alt="Tomo's fox" width="88" height="88" fetchpriority="high" class="size-[80px] sm:size-[88px]" />
		<h1 class="display mt-6 mb-4 text-[44px] sm:text-[64px] lg:text-[76px]">What are we working on?</h1>
		<p class="max-w-[560px] text-[16px] leading-relaxed text-fg-3 sm:text-[17px]">
			Tomo is a desktop app for Claude. Tell it what you need, typed or spoken. Its bots browse, use your computer, and report back.
		</p>
		<div class="mt-9 w-full"><HeroDemo /></div>
		<div class="mt-8 flex flex-wrap items-center justify-center gap-2.5">
			{@render downloadButtons('lg')}
		</div>
		<p class="mono-label mt-5">Free · MIT license{downloads.version ? ` · ${downloads.version}` : ''}</p>
	</section>

	<!-- Tomo at work: a job from start to finish, in the real app. -->
	<section id="tour" class="relative mx-auto max-w-[1180px] px-4 pt-12 pb-24 sm:px-8">
		<div class="mb-8 flex flex-col items-center text-center" use:reveal>
			<h2 class="display text-[34px] sm:text-[48px]">One chat. A team behind it.</h2>
		</div>
		<Tabs.Root bind:value={tab} class="flex flex-col items-center">
			<Tabs.List class="mb-6">
				{#each tour as t (t.id)}
					<Tabs.Trigger value={t.id}>{t.label}</Tabs.Trigger>
				{/each}
			</Tabs.List>
			{#each tour as t (t.id)}
				<Tabs.Content value={t.id} class="w-full">
					<figure>
						<div class="overflow-hidden rounded-[18px] shadow-[var(--shadow-shot)]">
							<Shot name={t.shot} alt={t.alt} />
						</div>
						<figcaption class="mx-auto mt-6 max-w-[560px] text-center text-[15px] leading-relaxed text-fg-3">{t.caption}</figcaption>
					</figure>
				</Tabs.Content>
			{/each}
		</Tabs.Root>
	</section>

	<!-- What it does, shown rather than told. -->
	<section id="features" class="relative mx-auto max-w-[1180px] px-4 pb-24 sm:px-8">
		<div class="mb-10 flex flex-col items-center text-center" use:reveal>
			<h2 class="display text-[34px] sm:text-[48px]">It does it, or shows you how.</h2>
		</div>

		<div class="grid gap-4 lg:grid-cols-6">
			{@render feature({
				span: 'lg:col-span-3',
				title: "Asks before anything you can't take back.",
				text: 'Deleting, sending, buying, installing. One key approves; Esc says no.',
				shot: 'approval',
				alt: "Otto's thread: an approval card, Delete 3 installers from Downloads, with Approve and Deny."
			})}
			{@render feature({
				span: 'lg:col-span-3',
				title: 'Or walks you through it.',
				text: 'Say "show me how". It highlights each control on your screen and waits while you do it.',
				shot: 'teach',
				alt: 'A Show me step: Open Settings, System, Display. Step 1 of 2, with Done.'
			})}
			{@render feature({
				span: 'lg:col-span-2',
				title: "See who's working, and what needs you.",
				shot: 'sidebar',
				alt: 'The sidebar: Tomo, Scout, Otto and Quill with their status, and three jobs.',
				narrow: true
			})}
			{@render feature({
				span: 'lg:col-span-4',
				title: 'Make your own bots.',
				text: "A name, a model, what it's for, and which tools it may use.",
				shot: 'bots',
				alt: "Settings, Bots: Scout's avatar, model and thinking level."
			})}
			{@render feature({
				span: 'lg:col-span-6',
				title: 'Talk instead of typing.',
				text: 'Hold the mic, or press Ctrl M. The fox listens.',
				shot: 'voice',
				alt: 'The composer while listening, with the fox in place of the mic.',
				wide: true
			})}
		</div>
	</section>

	<!-- The rest, in a line each. -->
	<section class="relative mx-auto max-w-[1180px] px-4 pb-24 sm:px-8">
		<div class="mb-10 flex flex-col items-center text-center" use:reveal>
			<h2 class="display text-[34px] sm:text-[48px]">The details are done.</h2>
		</div>
		<div class="grid gap-x-8 gap-y-8 sm:grid-cols-2 lg:grid-cols-4">
			{#each FEATURES as e, i (e.title)}
				{@const Icon = ICONS[e.icon as keyof typeof ICONS]}
				<div use:reveal={(i % 4) * 60}>
					<span class="glass mb-3.5 grid size-9 place-items-center rounded-[11px] text-fg-2"><Icon class="size-[17px]" /></span>
					<h3 class="text-[15px] font-medium">{e.title}</h3>
					<p class="mt-1 text-[14px] leading-relaxed text-fg-3">{e.text}</p>
				</div>
			{/each}
		</div>
	</section>

	<!-- Questions, answered plainly: the same text is in the page's structured data and /llms.txt. -->
	<section id="faq" class="relative mx-auto max-w-[820px] px-4 pb-24 sm:px-8">
		<h2 class="display mb-8 text-center text-[34px] sm:text-[48px]" use:reveal>Questions</h2>
		<div class="border-t border-line">
			{#each FAQ as f (f.q)}
				<details class="group border-b border-line">
					<summary class="flex cursor-pointer list-none items-center gap-4 rounded-none py-4 [&::-webkit-details-marker]:hidden">
						<h3 class="flex-1 text-[16px] font-medium text-fg">{f.q}</h3>
						<Plus class="size-4 shrink-0 text-fg-3 transition-transform duration-200 group-open:rotate-45" />
					</summary>
					<p class="pb-5 text-[15px] leading-relaxed text-fg-3">{f.a}</p>
				</details>
			{/each}
		</div>
	</section>

	<!-- Download. -->
	<section id="download" class="relative flex flex-col items-center px-5 pt-8 pb-24 text-center">
		<img src={asset('logo-176.webp')} alt="" width="72" height="72" loading="lazy" class="size-[72px]" />
		<h2 class="display mt-6 mb-3 text-[38px] sm:text-[56px]">Say hi to Tomo.</h2>
		<p class="max-w-[520px] text-[15.5px] leading-relaxed text-fg-3">
			For Windows, and macOS on Apple silicon. It runs on your Claude sign-in or an Anthropic API key, and updates itself.
		</p>
		<div class="mt-8 flex flex-wrap items-center justify-center gap-2.5">
			{@render downloadButtons('lg')}
		</div>
		<p class="mt-5 max-w-[460px] text-[12.5px] leading-relaxed text-fg-3">
			The Mac app isn't notarized yet: the first time you open it, choose <span class="text-fg-2">Open Anyway</span> in Privacy & Security.
		</p>
	</section>
</main>

<footer class="flex flex-wrap items-center gap-x-5 gap-y-3 px-5 py-7 text-[13px] text-fg-3 sm:px-6">
	<span class="flex items-center gap-2 text-fg-2"><img src={asset('logo-176.webp')} alt="" width="18" height="18" loading="lazy" class="size-[18px]" />Tomo</span>
	<span>Built on the Claude Agent SDK</span>
	<a href={LICENSE_URL} class="hover:text-fg">MIT license</a>
	<a href={REPO} class="hover:text-fg">GitHub</a>
	<!-- The bar has the theme switch on wider screens. -->
	<span class="ml-auto sm:hidden"><ThemeSwitch /></span>
</footer>
