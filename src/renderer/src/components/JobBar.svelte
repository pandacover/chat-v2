<script lang="ts">
  // The job view's strip under the top bar, once there are several bots (or the job has schedules):
  // the bots on the job (each with its presence; a click opens its own thread, where you can talk to
  // it), the job's status and what it has used, what its bots scheduled (each can be cancelled), and
  // its notes. Shown on the job's shared thread and on its bots' threads.
  import { tip } from '@/lib/tooltip'
  import { pop } from '@/lib/motion'
  import { app } from '@/lib/store.svelte'
  import { meter } from '@/lib/meter.svelte'
  import { jobUsageLine, sharesLine } from '@shared/usage'
  import { everyText, nextRunText, readingsOf, ruleText, watchAddress } from '@shared/schedules'
  import BotAvatar, { PRESENCE_LABELS } from './BotAvatar.svelte'
  import Icon from './Icon.svelte'

  const detail = $derived(app.jobDetail)
  const job = $derived(detail ? (app.jobs.find((j) => j.id === detail.job.id) ?? detail.job) : null)
  const openId = $derived(app.view?.session.id ?? '')

  let notesOpen = $state(false)
  let scheduledOpen = $state(false)
  const schedules = $derived(detail?.schedules ?? [])
  let root: HTMLDivElement | undefined = $state()

  $effect(() => {
    if (job) void meter.loadJob(job.id)
  })
  const used = $derived.by(() => {
    if (!job) return ''
    const parts = [job.usage && job.usage.replies > 0 ? jobUsageLine(job.usage) : '', sharesLine((meter.shares.get(job.id) ?? []).filter((s) => s.percent > 0))]
    return parts.filter(Boolean).join(' · ')
  })

  const KIND_LABELS: Record<string, string> = { state: 'Where things stand', left: "What's left", files: 'Files touched', decision: 'Decision', progress: 'Progress' }

  /** A bot's chip opens its own thread; the primary's (it has none) the job's shared thread. */
  const openBot = (threadId: string | null) => {
    if (threadId) void app.open(threadId)
    else if (job) void app.openJob(job)
  }
</script>

<svelte:window
  onpointerdown={(e) => {
    if ((notesOpen || scheduledOpen) && root && !root.contains(e.target as Node)) notesOpen = scheduledOpen = false
  }}
/>

{#if detail && job}
  <div class="relative mx-auto flex w-full max-w-[760px] shrink-0 items-center gap-2 px-8 pt-3 pb-2" bind:this={root} data-job-bar>
    <div class="flex min-w-0 items-center gap-1 {app.team ? '' : 'hidden'}" aria-label="Bots on this job">
      {#each detail.bots as b (b.botId)}
        {@const bot = app.bots.find((x) => x.id === b.botId)}
        {#if bot}
          {@const presence = app.presence[bot.id] ?? 'idle'}
          {@const on = b.threadId ? openId === b.threadId : openId === job.threadId}
          <button

            class="flex h-7 shrink-0 items-center gap-1.5 rounded-full pr-2.5 pl-1 text-[12.5px] font-medium transition-colors {on ? 'glass text-fg' : 'text-fg-2 hover:bg-wash'}"
            use:tip={`${PRESENCE_LABELS[presence]} · ${b.threadId ? `Open ${bot.name}'s own thread on this job` : bot.isPrimary ? 'The job’s shared thread' : `${bot.name} has no thread of its own here yet`}`}
            data-job-bot={bot.name}
            onclick={() => openBot(b.threadId)}
          >
            <BotAvatar {bot} size={20} {presence} />{bot.name}
          </button>
        {/if}
      {/each}
    </div>
    <span class="flex-1"></span>
    <span class="mono-label shrink-0 !text-[10.5px]">{job.status === 'open' ? 'Open' : 'Finished'}</span>
    {#if used}<span class="mono-stat min-w-0 truncate" use:tip={'What this job has used (shares of your plan are estimates)'}>{used}</span>{/if}
    {#if schedules.length}
      <button
        class="btn quiet sm shrink-0 !h-7 !gap-1.5 !px-2.5 {scheduledOpen ? '!text-fg' : ''}"
        aria-expanded={scheduledOpen}
        use:tip={`Next: ${nextRunText(schedules[0]!.nextRunAt, app.minute)}`}
        data-job-schedules-toggle
        onclick={() => ((scheduledOpen = !scheduledOpen), (notesOpen = false))}
      >
        <Icon name="clock" size={13} />Scheduled<span class="text-fg-3 tabular-nums">{schedules.length}</span>
      </button>
    {/if}
    {#if scheduledOpen && schedules.length}
      <div class="glass-float absolute top-full right-8 z-40 mt-1 max-h-[min(420px,60vh)] w-[400px] max-w-[80vw] origin-top-right overflow-y-auto rounded-[14px] p-3" transition:pop={{ duration: 150 }} data-job-schedules>
        <p class="px-1 pb-1.5 text-[12px] text-fg-3">
          Work the bots set for later, and what they watch. Each run wakes the bot with its message; a watch wakes it only when what it watches changes. Nothing else runs in between.
        </p>
        {#each schedules as s (s.id)}
          {@const bot = app.bots.find((b) => b.id === s.botId)}
          <div class="flex items-start gap-2 px-1 py-2 [&+&]:border-t [&+&]:border-line" data-schedule={s.id}>
            {#if bot}<BotAvatar {bot} size={20} />{/if}
            <div class="min-w-0 flex-1">
              {#if s.watch}
                <div class="mono-label mb-0.5 flex min-w-0 items-center gap-1 !text-[10.5px]" data-job-watch>
                  <Icon name="eye" size={11} class="shrink-0" /><span class="shrink-0">Watching ·</span><span class="min-w-0 truncate normal-case">{watchAddress(s.watch)}</span>
                </div>
                {#if s.watchState?.latest}
                  <p class="mb-1 line-clamp-2 font-mono text-[11.5px] text-fg-3">
                    {readingsOf(s.watchState.latest).map(([f, v]) => `${f} ${v}`).join(' · ')}
                  </p>
                {/if}
                <p class="line-clamp-3 text-[13px] whitespace-pre-wrap text-fg-2">{s.message}</p>
                <p class="mt-0.5 text-[12px] text-fg-3">Checked {s.rule.kind === 'interval' ? everyText(s.rule.everyMs) : ruleText(s)}</p>
                {#if s.watchState?.error}<p class="mt-0.5 text-[12px] text-danger">Last check failed: {s.watchState.error}</p>{/if}
              {:else}
                <div class="mono-label mb-0.5 !text-[10.5px]">{nextRunText(s.nextRunAt, app.minute)} · {ruleText(s)}</div>
                <p class="line-clamp-3 text-[13px] whitespace-pre-wrap text-fg-2">{s.message}</p>
              {/if}
              {#if s.lastError}<p class="mt-0.5 text-[12px] text-danger">Last run failed: {s.lastError}</p>{/if}
            </div>
            <button class="icon-btn size-7 shrink-0 hover:!text-danger" use:tip={s.watch ? 'Stop watching' : 'Cancel this schedule'} aria-label={s.watch ? 'Stop watching' : 'Cancel this schedule'} data-schedule-cancel onclick={() => void app.cancelSchedule(s.id)}>
              <Icon name="x" size={14} />
            </button>
          </div>
        {/each}
      </div>
    {/if}
    <button
      class="btn quiet sm shrink-0 !h-7 !gap-1.5 !px-2.5 {notesOpen ? '!text-fg' : ''}"
      aria-expanded={notesOpen}
      data-job-notes-toggle
      onclick={() => ((notesOpen = !notesOpen), (scheduledOpen = false))}
    >
      <Icon name="note" size={13} />Notes{#if detail.notes.length}<span class="text-fg-3 tabular-nums">{detail.notes.length}</span>{/if}
    </button>
    {#if notesOpen}
      <div class="glass-float absolute top-full right-8 z-40 mt-1 max-h-[min(420px,60vh)] w-[380px] max-w-[80vw] origin-top-right overflow-y-auto rounded-[14px] p-3" transition:pop={{ duration: 150 }} data-job-notes>
        {#if detail.notes.length === 0}
          <p class="px-1 py-2 text-[13px] text-fg-3">No notes yet. The bots on this job write down decisions, where things stand and what's left as they go.</p>
        {:else}
          {#each detail.notes as n (n.id)}
            <div class="px-2 py-2 [&+&]:border-t [&+&]:border-line" data-note={n.type}>
              <div class="mono-label mb-0.5 !text-[10.5px]">{KIND_LABELS[n.type] ?? n.type}{n.title ? ` · ${n.title}` : ''}</div>
              <p class="text-[13px] whitespace-pre-wrap text-fg-2">{n.body}</p>
            </div>
          {/each}
        {/if}
      </div>
    {/if}
  </div>
{/if}
