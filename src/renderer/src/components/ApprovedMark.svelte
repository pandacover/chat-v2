<script lang="ts">
  // Where an approval card would have asked the user, a bot answered it for them (they let it, in
  // their own words): while it decides (pending), then that it approved, what, and why. So nothing a
  // bot OKs for the user goes by unseen.
  import { fly } from '@/lib/motion'
  import { app } from '@/lib/store.svelte'
  import BotAvatar from './BotAvatar.svelte'
  import Icon from './Icon.svelte'

  let {
    by,
    action,
    why = null,
    pending = false,
    live = false
  }: { by: string; action: string; why?: string | null; pending?: boolean; live?: boolean } = $props()

  const bot = $derived(app.bots.find((b) => b.name === by) ?? null)
</script>

<div
  class="flex items-start gap-3 rounded-[var(--r-card)] bg-card px-4 py-3 {pending
    ? 'shadow-[0_0_0_1px_var(--ring),var(--shadow-sm)]'
    : 'shadow-[0_0_0_1px_color-mix(in_srgb,var(--ok)_35%,transparent),var(--shadow-sm)]'}"
  role={pending ? 'status' : 'note'}
  aria-live={pending ? 'polite' : undefined}
  data-approved-by={pending ? undefined : by}
  data-approving={pending ? by : undefined}
  in:fly={{ y: 4, duration: live ? 220 : 0 }}
>
  <span class="relative mt-0.5 shrink-0">
    {#if bot}<BotAvatar {bot} size={24} state={pending ? 'thinking' : ''} />{:else}<span class="grid size-6 place-items-center rounded-full bg-canvas text-fg-3"><Icon name="check" size={13} /></span>{/if}
    {#if bot && !pending}<span class="absolute -right-1 -bottom-1 grid size-3.5 place-items-center rounded-full bg-ok text-white shadow-[0_0_0_2px_var(--card)]"><Icon name="check" size={9} /></span>{/if}
  </span>
  <span class="min-w-0 flex-1">
    <span class="mono-label {pending ? '' : '!text-ok'}">{pending ? `${by} is checking this for you` : `Approved by ${by} for you`}</span>
    <span class="mt-0.5 block text-[14px] leading-snug break-words {pending ? 'text-fg-2' : 'text-fg'}">{action}</span>
    {#if why}<span class="mt-0.5 block text-[12.5px] leading-snug break-words text-fg-3">{why}</span>{/if}
  </span>
</div>
