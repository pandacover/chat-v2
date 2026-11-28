<script lang="ts">
	import { asset } from '$app/paths';
	import { BOTS, type Presence } from './demo.svelte.js';
	import type { BotId } from './intent.js';

	// A bot's avatar as the app draws it (BotAvatar.svelte): Tomo's fox, or an initial on a tint,
	// with a presence dot at its foot.
	let { bot, size = 20, presence }: { bot: BotId; size?: number; presence?: Presence } = $props();
	const b = $derived(BOTS[bot]);
	const dot = $derived(Math.max(6, Math.round(size * 0.36)));
</script>

<span class="relative inline-grid shrink-0" style="width: {size}px; height: {size}px">
	{#if b.tint === 'mascot'}
		<span class="avatar grid size-full place-items-center rounded-full bg-bubble"><img src={asset('logo-176.webp')} alt="" class="size-[82%]" /></span>
	{:else}
		<span class="avatar tint-{b.tint} grid size-full place-items-center rounded-full font-medium select-none" style="font-size: {Math.round(size * 0.48)}px"
			>{b.name[0]}</span
		>
	{/if}
	{#if presence && presence !== 'idle'}
		<i class="presence {presence}" style="width: {dot}px; height: {dot}px"></i>
	{/if}
</span>

<style>
	.avatar {
		box-shadow: 0 0 0 1px var(--ring);
	}
	.tint-blue {
		background: color-mix(in srgb, var(--blue) 16%, var(--card));
		color: var(--blue-fg);
	}
	.tint-green {
		background: color-mix(in srgb, var(--ok) 15%, var(--card));
		color: var(--ok);
	}
	.tint-warm {
		background: var(--thumb);
		color: var(--fg-2);
	}
	.presence {
		position: absolute;
		right: -1px;
		bottom: -1px;
		border-radius: 9999px;
		box-shadow: 0 0 0 1.5px var(--card);
	}
	.presence.working {
		background: var(--blue);
		animation: breathe 1.6s ease-in-out infinite;
	}
	.presence.waiting {
		background: var(--danger);
	}
	.presence.done {
		background: var(--ok);
	}
	@keyframes breathe {
		50% {
			opacity: 0.35;
		}
	}
</style>
