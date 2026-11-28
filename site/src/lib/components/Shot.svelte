<script lang="ts" module>
	/** Each screenshot's full size in pixels (both themes are the same size; -sm files are half). */
	export const SHOTS = {
		home: [2400, 1500],
		chat: [2400, 1500],
		browser: [2400, 1500],
		artifact: [2400, 1500],
		approval: [1443, 662],
		teach: [1434, 490],
		voice: [1561, 239],
		bots: [1760, 1201],
		sidebar: [507, 828]
	} as const;
	export type ShotName = keyof typeof SHOTS;
</script>

<script lang="ts">
	import { asset } from '$app/paths';
	import { cn } from '#lib/utils.js';

	// A screenshot of the real app in the page's theme: both are in the page, and CSS shows one (a
	// lazy image that isn't shown is never fetched). `sizes` is how wide it shows, for the srcset.
	let {
		name,
		alt,
		sizes = '(min-width: 1200px) 1120px, 94vw',
		class: className = ''
	}: { name: ShotName; alt: string; sizes?: string; class?: string } = $props();
	const size = $derived(SHOTS[name]);
	const THEMES = ['light', 'dark'] as const;
</script>

{#each THEMES as t (t)}
	<img
		src={asset(`shots/${name}-${t}.webp`)}
		srcset="{asset(`shots/${name}-${t}-sm.webp`)} {Math.floor(size[0] / 2)}w, {asset(`shots/${name}-${t}.webp`)} {size[0]}w"
		{sizes}
		{alt}
		width={size[0]}
		height={size[1]}
		loading="lazy"
		decoding="async"
		class={cn('block h-auto w-full', t === 'light' ? 'only-light' : 'only-dark', className)}
	/>
{/each}
