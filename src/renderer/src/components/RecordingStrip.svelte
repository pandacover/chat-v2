<script lang="ts">
  // Recording a skill (shared/skills.ts), as the composer's top line while it runs: what is asked
  // and done in this chat from here on, how long, how many actions so far, and the two ways out.
  // While Tomo drafts the skill from it, the line says so; the review opens when the draft is ready.
  import { onDestroy } from 'svelte'
  import { app } from '@/lib/store.svelte'
  import { clock } from '@/lib/voice.svelte'
  import { tip } from '@/lib/tooltip'

  let now = $state(Date.now())
  const timer = setInterval(() => (now = Date.now()), 1000)
  onDestroy(() => clearInterval(timer))

  const elapsed = $derived(app.recording ? Math.max(0, Math.floor((now - app.recording.startedAt) / 1000)) : 0)
  const actions = $derived(app.recordedActions)
</script>

<div class="strip" data-recording aria-live="polite">
  {#if app.draftingSkill}
    <span class="dot drafting" aria-hidden="true"></span>
    <span class="thinking font-medium">Writing up the steps</span>
  {:else}
    <span class="dot" aria-hidden="true"></span>
    <span class="font-medium text-fg">Recording a skill</span>
    <span class="meta">
      <span class="tabular-nums">{clock(elapsed)}</span>
      <span class="count"><span aria-hidden="true">·</span> {actions === 0 ? 'No actions yet' : `${actions} action${actions === 1 ? '' : 's'}`}</span>
    </span>
    <span class="ml-auto flex shrink-0 items-center gap-1">
      <button class="btn quiet sm" data-recording-cancel use:tip={'Stop recording and keep nothing'} onclick={() => app.cancelRecording()}>Discard</button>
      <button class="btn solid sm" data-recording-save use:tip={'Stop, and draft the steps for you to check'} onclick={() => void app.finishRecording()}>Save skill</button>
    </span>
  {/if}
</div>

<style>
  .strip {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 44px;
    margin: 0 6px;
    padding: 6px 4px 6px 12px;
    border-bottom: 1px solid var(--line);
    font-size: 13px;
    white-space: nowrap;
  }
  .meta {
    display: inline-flex;
    flex: 0 1 auto;
    min-width: 0;
    gap: 6px;
    color: var(--fg-3);
    font-size: 12.5px;
  }
  .count {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* The record light: a red dot with a soft ring that breathes. */
  .dot {
    position: relative;
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--danger);
  }
  .dot::after {
    content: '';
    position: absolute;
    inset: -4px;
    border-radius: 50%;
    background: var(--danger);
    opacity: 0.18;
    animation: breathe 1.8s ease-in-out infinite;
  }
  .dot.drafting {
    background: var(--fg-4);
  }
  .dot.drafting::after {
    background: var(--fg-4);
  }
  @keyframes breathe {
    50% {
      transform: scale(1.5);
      opacity: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .dot::after {
      animation: none;
    }
  }
  /* Narrow: the action count gives way before the buttons do. */
  @container (max-width: 560px) {
    .count {
      display: none;
    }
  }
</style>
