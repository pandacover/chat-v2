<script lang="ts">
  // Settings › Scheduled: every schedule the bots set for their own later work (services/Scheduler.ts),
  // soonest first, each with its bot, its job and its message. The user can open the job or cancel
  // one. Nothing runs between runs, so a schedule costs nothing until it wakes its bot. A watch
  // (main/watching.ts) shows what it watches, what it read last, and when it last checked.
  import { onMount } from 'svelte'
  import { MAX_ACTIVE_PER_BOT, MIN_INTERVAL_MINUTES, type Schedule, everyText, nextRunText, ruleText, watchAddress } from '@shared/schedules'
  import { app } from '@/lib/store.svelte'
  import { ago } from '@/lib/time'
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
  /** The page a watch looks at, to open in the browser. */
  const watchUrl = (s: Schedule) => (s.watch ? (s.watch.kind === 'url' ? s.watch.url : `https://${watchAddress(s.watch)}`) : '')
  /** What a watch read last, as name and value pairs (not the count of running checks, which `checks` says). */
  const readings = (s: Schedule) => Object.entries(s.watchState?.latest ?? {}).filter(([f]) => f !== 'running')
  const watchEvery = (s: Schedule) => (s.rule.kind === 'interval' ? everyText(s.rule.everyMs) : ruleText(s))
</script>

<section id="settings-scheduled">
  <h3 class="mt-1.5 mb-1 font-display text-[22px] leading-[1.2] font-normal tracking-[-0.02em]">Scheduled</h3>
  <p class="mb-5 max-w-[60ch] text-fg-3">
    Work your bots set for later: a wake-up on a job, once or on a rule, a new job on each run, or a watch on a pull request, CI run or web address. A watch is checked by the app itself, with no model, and wakes its bot only when what it watches changes. Runs and checks are at least {MIN_INTERVAL_MINUTES} minutes apart, a bot has at most {MAX_ACTIVE_PER_BOT}, and finishing a job cancels its schedules.
  </p>
  {#if app.schedules.length === 0}
    <div class="group-card"><div class="srow"><div class="l"><b>Nothing scheduled</b><span>When a bot schedules its own later work, it shows here.</span></div></div></div>
  {:else}
    <div class="group-card" data-schedules>
      {#each app.schedules as s (s.id)}
        {@const bot = app.bots.find((b) => b.id === s.botId)}
        {@const job = jobOf(s.jobId ?? s.lastJobId)}
        {#if s.watch}
          {@const state = s.watchState}
          <div class="srow !items-start" data-schedule={s.id} data-watch>
            <div class="flex min-w-0 flex-1 gap-2.5">
              {#if bot}<span class="mt-0.5 shrink-0"><BotAvatar {bot} size={22} /></span>{/if}
              <div class="l min-w-0">
                <b class="!flex min-w-0 items-center gap-1.5">
                  <Icon name="eye" size={13} class="shrink-0 text-fg-3" />
                  <span class="shrink-0">{bot?.name ?? 'A bot'} watches</span>
                  <a class="min-w-0 truncate font-normal underline decoration-line-2 underline-offset-2 hover:text-fg" href={watchUrl(s)} target="_blank" rel="noreferrer" use:tip={watchUrl(s)}>{watchAddress(s.watch)}</a>
                </b>
                <span>
                  Checked {watchEvery(s)}{state?.checkedAt ? ` · last ${ago(state.checkedAt, app.minute)}` : ''}{s.runs ? ` · woke ${s.runs}×` : ''} ·
                  {#if job}<button class="underline decoration-line-2 underline-offset-2 hover:text-fg" onclick={() => openJob(job.id)}>{job.title}</button>{:else}wakes {bot?.name ?? 'it'} in its chat{/if}
                </span>
                {#if readings(s).length}
                  <span class="!mt-1.5 !flex flex-wrap gap-1" data-watch-values>
                    {#each readings(s) as [field, value] (field)}
                      <span class="inline-flex max-w-full min-w-0 items-baseline gap-1 rounded-md bg-wash px-1.5 py-0.5 font-mono text-[11.5px] leading-[1.45]">
                        <span class="shrink-0 text-fg-3">{field}</span><span class="truncate text-fg-2">{value}</span>
                      </span>
                    {/each}
                  </span>
                {/if}
                <span class="!mt-1 line-clamp-2 whitespace-pre-wrap !text-fg-2"><span class="text-fg-3">Then:</span> {s.message}</span>
                {#if state?.error}<span class="!text-danger" data-watch-error>Last check failed: {state.error} · next {nextRunText(s.nextRunAt, app.minute)}</span>{/if}
                {#if s.lastError}<span class="!text-danger">Last wake failed: {s.lastError}</span>{/if}
              </div>
            </div>
            <button class="btn quiet shrink-0 hover:!text-danger" use:tip={'Stop watching: it won’t check again'} data-schedule-cancel onclick={() => void app.cancelSchedule(s.id)}>
              <Icon name="x" size={13} />Stop
            </button>
          </div>
        {:else}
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
        {/if}
      {/each}
    </div>
  {/if}
</section>

