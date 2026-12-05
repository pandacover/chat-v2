<script lang="ts">
  // A card a bot waits on (shared/asks.ts), in the reply that asked: a pick between options, each
  // with its line and an optional preview to compare by, or a private box for a secret. It looks
  // like the approval card (ComputerWaitCard) but in the assistant's blue, since nothing risky waits:
  // the bot needs the user's say. Escape never answers it; typing in the composer answers a choice.
  import type { Ask } from '@shared/asks'
  import { fly, slide } from '@/lib/motion'
  import { app } from '@/lib/store.svelte'
  import Icon from './Icon.svelte'

  let { ask, from = null, focus = false }: { ask: Ask; from?: string | null; focus?: boolean } = $props()

  const bot = $derived(ask.botId ? (app.bots.find((b) => b.id === ask.botId) ?? null) : null)
  const who = $derived(bot?.name ?? 'Tomo')

  // Choice
  let picked = $state<string[]>([])
  let note = $state('')
  /** The option whose preview shows: the one under the pointer, else the last picked, else the first. */
  let hovered = $state<string | null>(null)
  const options = $derived(ask.kind === 'choice' ? ask.options : [])
  const withPreviews = $derived(options.some((o) => o.preview))
  const previewOf = $derived(options.find((o) => o.label === (hovered ?? picked.at(-1) ?? options[0]?.label)) ?? null)
  const canSend = $derived(picked.length > 0 || note.trim().length > 0)

  const pick = (label: string) => {
    if (ask.kind !== 'choice') return
    if (ask.multiple) picked = picked.includes(label) ? picked.filter((l) => l !== label) : [...picked, label]
    else picked = picked[0] === label ? [] : [label]
  }

  // Secret
  let value = $state('')
  let shown = $state(false)
  let input: HTMLInputElement | undefined = $state()
  $effect(() => {
    if (focus && ask.kind === 'secret') input?.focus()
  })

  let sending = $state(false)
  const send = async () => {
    if (sending) return
    sending = true
    try {
      if (ask.kind === 'secret') {
        if (value.trim()) await app.answerAsk(ask.id, { kind: 'secret', value })
      } else if (canSend) await app.answerAsk(ask.id, { kind: 'chose', labels: [...picked], ...(note.trim() ? { note: note.trim() } : {}) })
    } finally {
      sending = false
    }
  }
  const decline = () => void app.answerAsk(ask.id, { kind: 'declined' })

  /** Number keys pick (1–6) with focus in the card but not in a text box; Ctrl/⌘+Enter sends from anywhere in it. */
  const onkeydown = (e: KeyboardEvent) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement
    if (ask.kind === 'choice' && !typing && /^[1-9]$/.test(e.key)) {
      const o = options[Number(e.key) - 1]
      if (o) {
        e.preventDefault()
        pick(o.label)
      }
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (ask.kind === 'secret' && typing) || (ask.kind === 'choice' && !typing && canSend))) {
      e.preventDefault()
      void send()
    }
  }
</script>

<div
  class="ask @container rounded-[var(--r-card)] bg-card px-4 pt-3.5 pb-4 shadow-[0_0_0_1px_color-mix(in_srgb,var(--blue)_30%,transparent),var(--shadow-sm)]"
  role="dialog"
  aria-labelledby="ask-{ask.id}"
  data-ask={ask.kind}
  tabindex="-1"
  {onkeydown}
  in:fly={{ y: 4, duration: 220 }}
  out:slide={{ duration: 200 }}
>
  <div class="mb-2.5 flex h-4 items-center gap-2">
    <span class="mono-label inline-flex items-center gap-1.5 !text-blue-fg">
      {#if ask.kind === 'secret'}<Icon name="lock" size={11} />Private{:else}<i class="size-1.5 rounded-full bg-blue"></i>{who} asks{/if}
    </span>
    {#if from}<span class="mono-label truncate">· {from}</span>{/if}
    {#if ask.kind === 'choice' && ask.multiple}<span class="mono-label ml-auto">Pick any</span>{/if}
  </div>

  {#if ask.kind === 'choice'}
    <p id="ask-{ask.id}" class="mb-3 font-display text-[18px] leading-[1.3] tracking-[-0.015em] text-pretty text-fg">{ask.question}</p>
    <div class="grid gap-3 {withPreviews ? '@[600px]:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]' : ''}">
      <div class="flex flex-col gap-1" role={ask.multiple ? 'group' : 'radiogroup'} aria-labelledby="ask-{ask.id}">
        {#each options as o, i (o.label)}
          {@const on = picked.includes(o.label)}
          <button
            type="button"
            class="opt flex w-full items-start gap-3 rounded-[12px] px-3 py-2.5 text-left"
            class:on
            role={ask.multiple ? 'checkbox' : 'radio'}
            aria-checked={on}
            data-option={o.label}
            onclick={() => pick(o.label)}
            onpointerenter={() => (hovered = o.label)}
            onpointerleave={() => (hovered = null)}
            onfocus={() => (hovered = o.label)}
            onblur={() => (hovered = null)}
          >
            <span class="mark mt-[1px] grid size-[18px] shrink-0 place-items-center {ask.multiple ? 'rounded-[5px]' : 'rounded-full'}" aria-hidden="true">
              {#if on}<Icon name="check" size={12} />{/if}
            </span>
            <span class="min-w-0 flex-1">
              <span class="block text-[14px] leading-[1.35] font-medium text-fg">{o.label}</span>
              {#if o.detail}<span class="mt-0.5 block text-[12.5px] leading-[1.4] text-fg-3">{o.detail}</span>{/if}
            </span>
            {#if i < 9}<kbd class="key mt-[1px] shrink-0" aria-hidden="true">{i + 1}</kbd>{/if}
          </button>
        {/each}
      </div>
      {#if withPreviews}
        <div class="preview min-h-[96px] rounded-[12px] bg-canvas shadow-[inset_0_0_0_1px_var(--line)]" aria-live="polite">
          {#if previewOf?.preview}
            <div class="mono-label px-3 pt-2.5">{previewOf.label}</div>
            <pre class="max-h-[260px] overflow-auto px-3 pt-1.5 pb-3 font-mono text-[12px] leading-[1.5] whitespace-pre text-fg-2">{previewOf.preview}</pre>
          {:else}
            <div class="grid h-full min-h-[96px] place-items-center px-3 text-[12.5px] text-fg-3">No preview for this one</div>
          {/if}
        </div>
      {/if}
    </div>
    <input
      class="field mt-3 h-9 w-full rounded-[10px] bg-canvas px-3 text-[13.5px] text-fg placeholder:text-fg-3"
      placeholder={picked.length ? 'Add a note (optional)' : 'Or answer in your own words'}
      bind:value={note}
      data-ask-note
    />
  {:else}
    <p id="ask-{ask.id}" class="font-display text-[18px] leading-[1.3] tracking-[-0.015em] text-fg">{ask.label}</p>
    {#if ask.reason}<p class="mt-1 text-[13.5px] leading-[1.45] text-pretty text-fg-2">{ask.reason}</p>{/if}
    <div class="field relative mt-3 flex h-10 items-center rounded-[10px] bg-canvas">
      <input
        bind:this={input}
        bind:value
        type={shown ? 'text' : 'password'}
        class="h-full min-w-0 flex-1 bg-transparent pr-2 pl-3 font-mono text-[13.5px] text-fg placeholder:font-sans placeholder:text-fg-3"
        placeholder="Paste or type it here"
        autocomplete="off"
        spellcheck="false"
        aria-label={ask.label}
        data-secret-input
      />
      <button type="button" class="icon-btn mr-1 size-8" aria-label={shown ? 'Hide' : 'Show'} aria-pressed={shown} onclick={() => (shown = !shown)}>
        <Icon name={shown ? 'eyeOff' : 'eye'} size={15} />
      </button>
    </div>
    <p class="mt-2 text-[12px] leading-[1.45] text-fg-3">
      Saved encrypted on this computer as <span class="font-mono text-fg-2">{ask.name}</span>{ask.replaces ? ', replacing the one saved before' : ''}. Bots type it by
      that name: it stays out of the chat and what they read back, though a screenshot of a field that shows it would show it. Settings › Secrets deletes it.
    </p>
  {/if}

  <div class="mt-3.5 flex items-center gap-2">
    {#if ask.kind === 'choice'}
      <button class="cu-btn primary" disabled={!canSend || sending} onclick={send} data-ask-send>
        {ask.multiple && picked.length > 1 ? `Send ${picked.length} picks` : 'Send'}
      </button>
      <button class="cu-btn" onclick={decline} data-ask-decline>Skip</button>
    {:else}
      <button class="cu-btn primary" disabled={!value.trim() || sending} onclick={send} data-ask-send><Icon name="lock" size={13} />Save privately</button>
      <button class="cu-btn" onclick={decline} data-ask-decline>Decline</button>
    {/if}
  </div>
</div>

<style>
  .opt {
    box-shadow: inset 0 0 0 1px var(--line);
    transition:
      background-color 120ms ease,
      box-shadow 120ms ease;
  }
  .opt:hover {
    background: var(--wash);
  }
  .opt.on {
    background: var(--blue-wash);
    box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--blue) 70%, transparent);
  }
  .opt:focus-visible,
  .field:focus-within {
    outline: 2px solid color-mix(in srgb, var(--blue) 60%, transparent);
    outline-offset: 1px;
  }
  .mark {
    box-shadow: inset 0 0 0 1.5px var(--line-2);
    color: var(--on-solid);
  }
  .opt.on .mark {
    background: var(--blue);
    box-shadow: none;
  }
  .key {
    display: grid;
    place-items: center;
    min-width: 18px;
    height: 18px;
    padding: 0 4px;
    border-radius: 5px;
    font: 500 10.5px/1 var(--font-mono, ui-monospace, monospace);
    color: var(--fg-3);
    box-shadow: inset 0 0 0 1px var(--line);
  }
  .field {
    box-shadow: inset 0 0 0 1px var(--line);
  }
  .field input,
  input.field {
    outline: none;
  }
</style>
