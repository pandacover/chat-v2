<script lang="ts">
  // The app's one confirmation dialog (lib/confirm.svelte.ts). It opens over everything, Settings
  // included: Escape and the scrim cancel only it, Enter confirms.
  import { confirmer } from '@/lib/confirm.svelte'
  import { fade, pop } from '@/lib/motion'
  import { dimsBar } from '@/lib/theme.svelte'

  const req = $derived(confirmer.open)

  const focusConfirm = (el: HTMLElement) => el.focus()

  // Capture, before Settings' own Escape on the window sees the key and closes itself too.
  $effect(() => {
    if (!req) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopImmediatePropagation()
      confirmer.answer(false)
    }
    addEventListener('keydown', onKey, true)
    return () => removeEventListener('keydown', onKey, true)
  })
</script>

{#if req}
  <div class="fixed inset-0 z-[90] grid place-items-center p-6" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby={req.body ? 'confirm-body' : undefined} data-confirm>
    <button use:dimsBar class="absolute inset-0 bg-scrim backdrop-blur-[4px]" aria-label={req.cancel ?? 'Cancel'} tabindex="-1" transition:fade={{ duration: 150 }} onclick={() => confirmer.answer(false)}></button>
    <div class="glass-strong relative w-full max-w-[400px] rounded-[20px] p-6" transition:pop>
      <h2 id="confirm-title" class="font-display text-[20px] leading-tight font-normal tracking-[-0.02em]">{req.title}</h2>
      {#if req.body}<p id="confirm-body" class="mt-2 text-[13.5px] leading-relaxed whitespace-pre-line text-fg-3">{req.body}</p>{/if}
      <div class="mt-5 flex items-center justify-end gap-2">
        <button class="btn" data-confirm-cancel onclick={() => confirmer.answer(false)}>{req.cancel ?? 'Cancel'}</button>
        <button
          use:focusConfirm
          class="btn solid {req.danger ? '!bg-danger !text-on-solid' : ''}"
          data-confirm-ok
          onclick={() => confirmer.answer(true)}>{req.confirm}</button
        >
      </div>
    </div>
  </div>
{/if}
