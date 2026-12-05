<script lang="ts">
  // Settings › Secrets: the passwords, keys and tokens the user typed into a bot's private card
  // (shared/asks.ts), by name. Values never come to the window; each can be deleted, and a bot asks
  // again when it next needs one.
  import { onMount } from 'svelte'
  import { app } from '@/lib/store.svelte'
  import { confirmAction } from '@/lib/confirm.svelte'
  import { tip } from '@/lib/tooltip'
  import { ago } from '@/lib/time'
  import Icon from './Icon.svelte'

  onMount(() => void app.loadSecrets())

  const remove = async (name: string, label: string) => {
    if (await confirmAction({ title: `Delete “${label}”?`, body: 'Bots can’t use it any more, and ask you for it again when a task needs it.', confirm: 'Delete', danger: true }))
      await app.removeSecret(name)
  }
</script>

<section id="settings-secrets">
  <h3 class="mt-1.5 mb-1 font-display text-[22px] leading-[1.2] font-normal tracking-[-0.02em]">Secrets</h3>
  <p class="mb-5 max-w-[60ch] text-fg-3">
    Passwords, keys and tokens you typed into a bot's private card. They're kept encrypted on this computer. Bots type them by name, so they stay out of chats and what bots read back (a screenshot of a field that shows one would still show it).
  </p>
  {#if app.secrets.length === 0}
    <div class="group-card"><div class="srow"><div class="l"><b>No secrets yet</b><span>When a task needs a password or key, the bot asks for it on a private card.</span></div></div></div>
  {:else}
    <div class="group-card" data-secrets>
      {#each app.secrets as s (s.name)}
        <div class="srow" data-secret={s.name}>
          <div class="flex min-w-0 flex-1 items-center gap-2.5">
            <span class="grid size-[22px] shrink-0 place-items-center text-fg-3"><Icon name="lock" size={14} /></span>
            <div class="l min-w-0">
              <b>{s.label}</b>
              <span><span class="font-mono">{s.name}</span> · {s.usedAt ? `used ${ago(s.usedAt)}` : 'not used yet'}</span>
            </div>
          </div>
          <button class="icon-btn size-8 hover:!text-danger" use:tip={'Delete'} aria-label="Delete {s.label}" onclick={() => remove(s.name, s.label)}><Icon name="trash" size={14} /></button>
        </div>
      {/each}
    </div>
  {/if}
</section>
