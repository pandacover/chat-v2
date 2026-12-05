<script lang="ts">
  // Settings › Skills: the ways of doing tasks the user recorded and saved (shared/skills.ts), which
  // bots follow for similar tasks. Each can be edited or deleted; a new one can be written by hand.
  import { onMount } from 'svelte'
  import { app } from '@/lib/store.svelte'
  import { confirmAction } from '@/lib/confirm.svelte'
  import { tip } from '@/lib/tooltip'
  import BotAvatar from './BotAvatar.svelte'
  import Icon from './Icon.svelte'

  onMount(() => void app.loadSkills())

  const remove = async (id: string, name: string) => {
    if (await confirmAction({ title: `Delete “${name}”?`, body: 'Bots stop using it. This can’t be undone.', confirm: 'Delete', danger: true })) await app.removeSkill(id)
  }
</script>

<section id="settings-skills">
  <div class="mt-1.5 mb-1 flex items-center gap-3">
    <h3 class="font-display text-[22px] leading-[1.2] font-normal tracking-[-0.02em]">Skills</h3>
    <button class="btn sm ml-auto" onclick={() => app.newSkill()} data-skill-new><Icon name="plus" size={13} />New skill</button>
  </div>
  <p class="mb-5 max-w-[60ch] text-fg-3">
    Ways of doing a task, for bots to follow when a similar one comes up. To record one, press <Icon name="record" size={12} class="inline align-[-1px]" /> in the composer,
    have the task done, then save it: Tomo drafts the steps and you check them.
  </p>
  {#if app.skills.length === 0}
    <div class="group-card"><div class="srow"><div class="l"><b>No skills yet</b><span>Record one from a chat, or write one with New skill.</span></div></div></div>
  {:else}
    <div class="group-card" data-skills>
      {#each app.skills as s (s.id)}
        {@const bot = s.botId ? app.bots.find((b) => b.id === s.botId) : null}
        <div class="srow !items-start" data-skill={s.id}>
          <div class="flex min-w-0 flex-1 gap-2.5">
            {#if bot}<span class="mt-0.5 shrink-0"><BotAvatar {bot} size={22} /></span>{/if}
            <div class="l min-w-0">
              <b>{s.name}</b>
              <span>{bot ? bot.name : 'Every bot'}{s.uses ? ` · used ${s.uses}×` : ' · not used yet'}</span>
              {#if s.when}<span class="!mt-1 line-clamp-2 !text-fg-2">{s.when}</span>{/if}
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-1">
            <button class="icon-btn size-8" use:tip={'Edit'} onclick={() => app.editSkill(s)}><Icon name="edit" size={14} /></button>
            <button class="icon-btn size-8 hover:!text-danger" use:tip={'Delete'} onclick={() => remove(s.id, s.name)}><Icon name="trash" size={14} /></button>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</section>
