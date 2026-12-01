<script lang="ts">
  // Settings › Scheduled: every schedule the bots set for their own later work (services/Scheduler.ts),
  // soonest first, each with its bot, its job and its message. The user can open the job or cancel
  // one. Nothing runs between runs, so a schedule costs nothing until it wakes its bot.
  import { onMount } from 'svelte'
  import { MAX_ACTIVE_PER_BOT, MIN_INTERVAL_MINUTES, nextRunText, ruleText } from '@shared/schedules'
  import { app } from '@/lib/store.svelte'
  import { tip } from '@/lib/tooltip'
  import BotAvatar from './BotAvatar.svelte'
  import Icon from './Icon.svelte'

  onMount(() => void app.loadSchedules())

  const jobOf = (id: string | null) => (id ? (app.jobs.find((j) => j.id === id) ?? null) : null)
  const openJob = (id: string | null) => {
    const job = jobOf(id)
    if (!job) return
    app.settingsOpen = false
    void app.openJob(job)
  }
</script>

<section id="settings-scheduled">
  <h3 class="mt-1.5 mb-1 font-display text-[22px] leading-[1.2] font-normal tracking-[-0.02em]">Scheduled</h3>
  <p class="mb-5 max-w-[60ch] text-fg-3">
    Work your bots set for later: a wake-up on a job, once or on a rule, or a new job on each run. Nothing runs in between, so a schedule uses nothing until it wakes its bot. Runs are at least {MIN_INTERVAL_MINUTES} minutes apart, a bot has at most {MAX_ACTIVE_PER_BOT}, and finishing a job cancels its schedules.
  </p>
  {#if app.schedules.length === 0}
    <div class="group-card"><div class="srow"><div class="l"><b>Nothing scheduled</b><span>When a bot schedules its own later work, it shows here.</span></div></div></div>
  {:else}
    <div class="group-card" data-schedules>
      {#each app.schedules as s (s.id)}
        {@const bot = app.bots.find((b) => b.id === s.botId)}
        {@const job = jobOf(s.jobId ?? s.lastJobId)}
        <div class="srow !items-start" data-schedule={s.id}>
          <div class="flex min-w-0 flex-1 gap-2.5">
            {#if bot}<span class="mt-0.5 shrink-0"><BotAvatar {bot} size={22} /></span>{/if}
            <div class="l min-w-0">
              <b>{bot?.name ?? 'A bot'} · {nextRunText(s.nextRunAt, app.minute)}</b>
              <span>
                {ruleText(s)}{s.runs ? ` · ran ${s.runs}×` : ''} ·
                {#if s.newJob}a new job each run{#if s.title} (“{s.title}”){/if}{:else if job}
                  <button class="underline decoration-line-2 underline-offset-2 hover:text-fg" onclick={() => openJob(job.id)}>{job.title}</button>{:else}its job{/if}
              </span>
              <span class="!mt-1 line-clamp-3 whitespace-pre-wrap !text-fg-2">{s.message}</span>
              {#if s.lastError}<span class="!text-danger">Last run failed: {s.lastError}</span>{/if}
            </div>
          </div>
          <button class="btn quiet shrink-0 hover:!text-danger" use:tip={'Stop it: it won’t run again'} data-schedule-cancel onclick={() => void app.cancelSchedule(s.id)}>
            <Icon name="x" size={13} />Cancel
          </button>
        </div>
      {/each}
    </div>
  {/if}
</section>

<style>
  /* As SettingsPage's: frosted panes on the frosted modal. */
  .group-card {
    margin-bottom: 16px;
    border-radius: var(--r-card);
    background: var(--glass-bg);
    box-shadow:
      inset 0 1px 0 var(--glass-edge),
      0 0 0 1px var(--glass-ring),
      var(--shadow-sm);
  }
  .srow {
    display: flex;
    align-items: center;
    gap: 24px;
    padding: 13px 16px;
    border-top: 1px solid var(--line);
  }
  .srow:first-child {
    border-top: 0;
  }
  .l {
    display: block;
    flex: 1;
    min-width: 0;
  }
  .l :global(b) {
    display: block;
    font-weight: 500;
  }
  .l > span {
    display: block;
    margin-top: 1px;
    font-size: 12.5px;
    color: var(--fg-3);
  }
</style>
