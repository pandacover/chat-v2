<script lang="ts">
  // Reviewing a skill before it is saved (shared/skills.ts): the draft Tomo made from a recording,
  // an edit from Settings › Skills, or one written by hand. Nothing is saved until Save: a draft is
  // made from what the chat showed (pages, tool output), and a saved skill returns in bots' prompts.
  import { untrack } from 'svelte'
  import { SKILL_NAME_CHARS, SKILL_STEPS_CHARS, SKILL_WHEN_CHARS, type SkillDraft } from '@shared/skills'
  import { app } from '@/lib/store.svelte'
  import { fade, pop } from '@/lib/motion'
  import { dimsBar } from '@/lib/theme.svelte'

  let { draft }: { draft: SkillDraft } = $props()

  // A copy to edit; the store's draft stays as it came until saved (App.svelte keys this on the draft).
  const start = untrack(() => draft)
  let name = $state(start.name)
  let when = $state(start.when)
  let steps = $state(start.steps)
  let botId = $state<string>(start.botId ?? '')
  let saving = $state(false)

  const canSave = $derived(!!name.trim() && !!steps.trim() && !saving)
  const close = () => (app.skillDraft = null)

  const save = async () => {
    if (!canSave) return
    saving = true
    try {
      await app.saveSkill({ ...draft, name, when, steps, botId: botId || null })
    } finally {
      saving = false
    }
  }

  const focusFirst = (el: HTMLInputElement) => {
    el.focus()
    if (!draft.id && el.value) el.select()
  }

  // Capture, before Settings' own Escape closes it too.
  $effect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      e.stopImmediatePropagation()
      close()
    }
    addEventListener('keydown', onKey, true)
    return () => removeEventListener('keydown', onKey, true)
  })

  const field = 'w-full rounded-[10px] bg-[var(--glass-bg)] px-3 py-2 text-[13.5px] shadow-[inset_0_0_0_1px_var(--line)] outline-none focus:shadow-[inset_0_0_0_1px_var(--line-2)]'
</script>

<div class="fixed inset-0 z-[80] grid place-items-center p-6" role="dialog" aria-modal="true" aria-labelledby="skill-review-title" data-skill-review>
  <button use:dimsBar class="absolute inset-0 bg-scrim backdrop-blur-[4px]" aria-label="Close" tabindex="-1" transition:fade={{ duration: 150 }} onclick={close}></button>
  <div class="glass-strong relative flex max-h-[88vh] w-full max-w-[620px] flex-col rounded-[20px] p-6" transition:pop>
    <h2 id="skill-review-title" class="font-display text-[22px] leading-tight font-normal tracking-[-0.02em]">
      {draft.id ? 'Edit skill' : draft.sourceSessionId ? 'Save as a skill' : 'New skill'}
    </h2>
    <p class="mt-1 text-[13.5px] text-fg-3">
      {draft.sourceSessionId && !draft.id
        ? 'Drafted from what you recorded. Check the steps: bots follow them for similar tasks.'
        : 'Bots follow these steps when a task like this comes up.'}
    </p>
    <div class="mt-4 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-0.5 pb-0.5">
      <label class="block">
        <span class="mono-label mb-1 block">Name</span>
        <input use:focusFirst bind:value={name} maxlength={SKILL_NAME_CHARS} placeholder="Book a meeting room" class={field} data-skill-name />
      </label>
      <label class="block">
        <span class="mono-label mb-1 block">When to use it</span>
        <input bind:value={when} maxlength={SKILL_WHEN_CHARS} placeholder="When I ask to book a room for a meeting" class={field} />
      </label>
      <label class="flex min-h-0 flex-1 flex-col">
        <span class="mono-label mb-1 block">Steps</span>
        <textarea bind:value={steps} maxlength={SKILL_STEPS_CHARS} rows="12" class="{field} min-h-[180px] flex-1 resize-y font-mono text-[12.5px] leading-relaxed" data-skill-steps></textarea>
      </label>
      <label class="block">
        <span class="mono-label mb-1 block">For</span>
        <select bind:value={botId} class="{field} h-9 py-0">
          <option value="">Every bot</option>
          {#each app.bots as b (b.id)}<option value={b.id}>{b.name}{b.isPrimary ? ' (primary)' : ''}</option>{/each}
        </select>
      </label>
    </div>
    <div class="mt-5 flex items-center gap-2">
      <span class="text-[12px] text-fg-4">Never keep passwords or codes in a skill.</span>
      <button class="btn ml-auto" onclick={close}>{draft.id ? 'Cancel' : 'Discard'}</button>
      <button class="btn solid" disabled={!canSave} onclick={save} data-skill-save>{saving ? 'Saving…' : 'Save skill'}</button>
    </div>
  </div>
</div>
