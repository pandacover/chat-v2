<script lang="ts">
  // Tomo approving for the user (main/agent/deputy.ts), as a shield in the composer that is itself the toggle. It shows where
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
  <!-- The shield is the switch: outlined when the user answers approvals, blue and checked when Tomo does. -->
  <button
    class="icon-btn approve size-8"
    aria-pressed={on}
    aria-label="{name} approves for you"
    data-approver
    data-tip-no-label
    use:tip={tipText}
    onclick={toggle}
  >
    <Icon name={on ? 'shieldCheck' : 'shield'} size={16} />
  </button>
{/if}

<style>
  /* On, it takes the blue of "the assistant is acting", as a pressed icon button. */
  .approve[aria-pressed='true'] {
    background: var(--blue-wash);
    color: var(--blue-fg);
  }
  .approve[aria-pressed='true']:hover {
    background: color-mix(in srgb, var(--blue) 16%, transparent);
    color: var(--blue-fg);
  }
</style>
