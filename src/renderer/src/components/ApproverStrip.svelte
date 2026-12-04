<script lang="ts">
  // While Tomo approves for the user (they told it to, in their own words), on one job or everywhere:
  // a quiet line saying so, the words on hover, and a button that hands approvals back to the user.
  import { tip } from '@/lib/tooltip'
  import { app } from '@/lib/store.svelte'
  import Icon from './Icon.svelte'

  let { jobId }: { jobId: string | null } = $props()

  const job = $derived(jobId ? (app.jobs.find((j) => j.id === jobId) ?? null) : null)
  const name = $derived(app.primaryBot?.name ?? 'Tomo')
  // The job's own words first; else what the user let it approve everywhere.
  const words = $derived(job?.approvesForUser ?? app.primaryBot?.approvesForUser ?? null)
  const onJob = $derived(!!job?.approvesForUser)
</script>

{#if words}
  <div class="mx-auto flex w-full max-w-[760px] shrink-0 items-center gap-2 px-8 pt-2 text-[12.5px] text-fg-2" data-approver-strip>
    <Icon name="check" size={13} class="text-fg-3" />
    <span class="min-w-0 truncate" use:tip={`You said: “${words}”. ${name} approves what that and the task cover; anything else, and anything irreversible, still asks you.`}
      >{name} approves for you {onJob ? 'on this job' : 'everywhere'}</span
    >
    <button
      class="btn quiet sm shrink-0 !h-6 !px-2"
      data-approver-stop
      onclick={() => void (onJob && jobId ? app.stopApproving(jobId) : app.stopApprovingEverywhere())}>Ask me instead</button
    >
  </div>
{/if}
