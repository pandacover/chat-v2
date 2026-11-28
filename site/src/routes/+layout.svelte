<script lang="ts">
	import './layout.css';
	import { onMount } from 'svelte';
	import { asset } from '$app/paths';
	import { theme } from '#lib/theme.svelte.js';
	import type { LayoutProps } from './$types';
	// The fonts the first screen is set in, fetched with the page rather than after its CSS (the same
	// files the CSS names, so they load once).
	import inter from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url';
	import geist from '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url';

	let { children }: LayoutProps = $props();
	onMount(() => theme.init());
</script>

<svelte:head>
	<link rel="preload" as="font" type="font/woff2" href={inter} crossorigin="anonymous" />
	<link rel="preload" as="font" type="font/woff2" href={geist} crossorigin="anonymous" />
	<link rel="icon" type="image/png" sizes="32x32" href={asset('favicon-32.png')} />
	<link rel="apple-touch-icon" href={asset('apple-touch-icon.png')} />
	<meta name="theme-color" content="#f5f3f1" media="(prefers-color-scheme: light)" />
	<meta name="theme-color" content="#09090a" media="(prefers-color-scheme: dark)" />
</svelte:head>

{@render children()}
