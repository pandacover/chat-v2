<script lang="ts">
	import Sun from '@lucide/svelte/icons/sun';
	import Moon from '@lucide/svelte/icons/moon';
	import Monitor from '@lucide/svelte/icons/monitor';
	import { theme, type ThemePick } from '#lib/theme.svelte.js';

	// Light, Dark, System: the switch at the foot of Tomo's sidebar.
	const options: Array<{ id: ThemePick; label: string; icon: typeof Sun }> = [
		{ id: 'light', label: 'Light', icon: Sun },
		{ id: 'dark', label: 'Dark', icon: Moon },
		{ id: 'system', label: 'System', icon: Monitor }
	];
	let { compact = false }: { compact?: boolean } = $props();
</script>

<div class="inline-flex shrink-0 rounded-full bg-wash p-[3px]" role="radiogroup" aria-label="Theme">
	{#each options as o (o.id)}
		{@const on = theme.pick === o.id}
		<button
			role="radio"
			aria-checked={on}
			aria-label={o.label}
			title={o.label}
			class="inline-flex h-7 items-center gap-1.5 rounded-full text-[12.5px] font-medium transition-colors duration-150 {compact ? 'w-8 justify-center' : 'px-2.5'} {on
				? 'glass text-fg'
				: 'text-fg-3 hover:text-fg'}"
			onclick={() => theme.set(o.id)}
		>
			<o.icon class="size-3.5" />
			{#if !compact}{o.label}{/if}
		</button>
	{/each}
</div>
