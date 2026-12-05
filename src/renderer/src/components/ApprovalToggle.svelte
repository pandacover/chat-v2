<script lang="ts">
  // Tomo approving for the user (main/agent/deputy.ts), as a switch in the composer. It shows where
  // the deputy would answer this chat's approvals, as services/Chat.ts decides it: the job's own words
  // first, else the primary's for everything (Tomo's own chat and new chats included). On in a job's
  // thread, it covers that job; anywhere else, everywhere. Irreversible actions always ask the user.
  import { app } from '@/lib/store.svelte'
  import { tip } from '@/lib/tooltip'
  import Icon from './Icon.svelte'

  const job = $derived(app.view?.session.jobId ? (app.jobs.find((j) => j.id === app.view!.session.jobId) ?? null) : null)
  const everywhere = $derived(app.primaryBot?.approvesForUser ?? null)
  const words = $derived(job?.approvesForUser ?? everywhere)
  const on = $derived(!!words)
  /** What turning it off would end: the job's own grant, or the standing one. */
  const scope = $derived(job?.approvesForUser ? 'job' : 'everywhere')
  const name = $derived(app.primaryBot?.name ?? 'Tomo')

  const label = $derived(on ? `${name} approves` : 'Auto-approve')
  const tipText = $derived(
    on
      ? `${name} answers approvals for you ${scope === 'job' ? 'on this job' : 'everywhere'}, by your words: “${words}”. Irreversible actions still ask you.${
          scope === 'everywhere' && job ? ' Turning it off stops it everywhere.' : ''
        }`
      : `Let ${name} answer approvals for you ${job ? 'on this job' : 'everywhere'}: what the task needs. Irreversible actions still ask you.`
  )

  const toggle = () => {
    if (on) void (scope === 'job' && job ? app.stopApproving(job.id) : app.stopApprovingEverywhere())
    else void (job ? app.approveOnJob(job.id) : app.approveEverywhere())
  }
</script>

{#if app.primaryBot}
  <button
    class="approve"
    role="switch"
    aria-checked={on}
    aria-label="{name} approves for you"
    data-approver
    data-tip-no-label
    use:tip={tipText}
    onclick={toggle}
  >
    <Icon name={on ? 'shieldCheck' : 'shield'} size={15} />
    <span class="approve-label">{label}</span>
    <i class="knob" aria-hidden="true"></i>
  </button>
{/if}

<style>
  /* A quiet pill like the tools beside it; on, it turns the blue of "the assistant is acting". */
  .approve {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 7px;
    height: 28px;
    padding: 0 7px 0 9px;
    border-radius: 999px;
    color: var(--fg-3);
    font-size: 12.5px;
    font-weight: 500;
    white-space: nowrap;
    transition:
      background-color 160ms,
      color 160ms;
  }
  .approve:hover {
    background: var(--wash);
    color: var(--fg-2);
  }
  .approve[aria-checked='true'] {
    background: var(--blue-wash);
    color: var(--blue-fg);
  }
  .approve[aria-checked='true']:hover {
    background: color-mix(in srgb, var(--blue) 16%, transparent);
  }
  .approve:focus-visible {
    outline: 2px solid var(--blue);
    outline-offset: 1px;
  }
  /* The label goes first when the composer is narrow; the shield and the switch stay. */
  @container (max-width: 600px) {
    .approve-label {
      display: none;
    }
  }
  /* A small switch, the app's switch at composer scale. */
  .knob {
    position: relative;
    width: 22px;
    height: 13px;
    border-radius: 999px;
    background: var(--line-2);
    transition: background-color 200ms;
  }
  .knob::after {
    content: '';
    position: absolute;
    left: 2px;
    top: 2px;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 1px rgb(0 0 0 / 0.2);
    transition: transform 220ms var(--ease-studio);
  }
  .approve[aria-checked='true'] .knob {
    background: var(--blue);
  }
  .approve[aria-checked='true'] .knob::after {
    transform: translateX(9px);
  }
  @media (prefers-reduced-motion: reduce) {
    .knob,
    .knob::after {
      transition: none;
    }
  }
</style>
