<script lang="ts">
  // The composer's +: one place for what can be added to a message or started from it, as a menu
  // in the model picker's style (glass, a title and a note per row). Files still drop and paste in.
  import { tick } from 'svelte'
  import { pop } from '@/lib/motion'
  import { app } from '@/lib/store.svelte'
  import { tip } from '@/lib/tooltip'
  import Icon, { type IconName } from './Icon.svelte'

  let { onattach }: { onattach: () => void } = $props()

  let open = $state(false)
  let cursor = $state(0)
  let root: HTMLDivElement | undefined = $state()
  let list: HTMLUListElement | undefined = $state()

  const items = $derived<Array<{ id: string; icon: IconName; title: string; note: string; run: () => void }>>([
    { id: 'attach', icon: 'paperclip', title: 'Attach files', note: 'Images, PDFs, text, code or video', run: onattach },
    {
      id: 'record',
      icon: 'record',
      title: 'Record a skill',
      note: app.recording && !app.recordingHere ? 'Stops the recording in the other chat' : "Save a task's steps for bots to reuse",
      run: () => app.startRecording()
    }
  ])

  const choose = (i: number) => {
    open = false
    items[i]?.run()
  }

  const toggle = async () => {
    open = !open
    cursor = 0
    await tick()
    list?.focus()
  }

  const onkeydown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      cursor = (cursor + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      choose(cursor)
    } else if (e.key === 'Escape') {
      e.stopPropagation()
      open = false
    }
  }
</script>

<svelte:window
  onpointerdown={(e) => {
    if (open && root && !root.contains(e.target as Node)) open = false
  }}
/>

<div class="relative" bind:this={root} data-add-menu>
  <button
    class="icon-btn size-8 {open ? '!bg-wash !text-fg' : ''}"
    aria-label="Add"
    aria-haspopup="menu"
    aria-expanded={open}
    data-tip-no-label
    use:tip={open ? null : 'Attach files or record a skill'}
    onclick={toggle}
  >
    <Icon name="plus" size={17} class="transition-transform duration-200 {open ? 'rotate-45' : ''}" />
  </button>
  {#if open}
    <div class="glass-float absolute bottom-full left-0 z-50 mb-2 w-[288px] origin-bottom-left overflow-hidden rounded-[14px]" transition:pop={{ duration: 150 }}>
      <ul bind:this={list} class="p-1 outline-none" role="menu" tabindex="-1" {onkeydown}>
        {#each items as item, i (item.id)}
          <li role="none">
            <button
              type="button"
              role="menuitem"
              tabindex="-1"
              class="flex w-full items-center gap-3 rounded-[10px] px-2.5 py-2 text-left {i === cursor ? 'bg-wash' : ''}"
              data-add={item.id}
              onmouseenter={() => (cursor = i)}
              onclick={() => choose(i)}
            >
              <span class="grid size-8 shrink-0 place-items-center rounded-[9px] bg-[var(--wash)] text-fg-2"><Icon name={item.icon} size={16} /></span>
              <span class="min-w-0 flex-1">
                <span class="block truncate text-[13.5px] font-medium text-fg">{item.title}</span>
                <span class="block truncate text-[12px] text-fg-3">{item.note}</span>
              </span>
            </button>
          </li>
        {/each}
      </ul>
    </div>
  {/if}
</div>
