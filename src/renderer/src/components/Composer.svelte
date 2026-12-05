<script lang="ts">
  import { tip } from '@/lib/tooltip'
  import { untrack } from 'svelte'
  import { stopShortcutLabel } from '@shared/computer'
  import type { Attachment } from '@shared/types'
  import { isMac, modKey, shortcut } from '@/lib/keys'
  import { fade, pop } from '@/lib/motion'
  import { app } from '@/lib/store.svelte'
  import { clock, voice } from '@/lib/voice.svelte'
  import { applyEdit, listEditing } from '@/lib/textarea'
  import AttachmentChip from './AttachmentChip.svelte'
  import Icon from './Icon.svelte'
  import Mascot from './Mascot.svelte'
  import ModelPicker from './ModelPicker.svelte'
  import PointButton from './PointButton.svelte'
  import { openSettingsAt } from '@/lib/settingsNav'

  let {
    placeholder = 'Message',
    tall = false,
    inChat = true,
    model,
    onmodel
  }: {
    placeholder?: string
    /** Home: a taller box. */
    tall?: boolean
    /** In a chat the mascot takes the mic's place while it listens; on Home the mascot is in the middle. */
    inChat?: boolean
    model: string
    onmodel: (id: string) => void
  } = $props()

  let text = $state('')
  /** Files on their way in: each shows as a chip at once, until it is stored (or fails). */
  let uploads = $state<Array<{ key: number; name: string; size: number }>>([])
  let uploadSeq = 0
  const uploading = $derived(uploads.length)
  let dragging = $state(false)
  let focused = $state(false)
  let textarea: HTMLTextAreaElement | undefined = $state()
  let fileInput: HTMLInputElement | undefined = $state()

  // Push-to-talk (lib/voice.svelte.ts): hold the mic to talk, or click once to start and again to stop.
  let pressedAt = 0
  let micButton: HTMLButtonElement | undefined = $state()
  const listening = $derived(voice.phase === 'recording' || voice.phase === 'starting' || voice.phase === 'transcribing')
  /** The composer shows the listening line in place of the text (in a chat; Home has the stage). */
  const listenLine = $derived(inChat && listening)

  const busy = $derived(app.streaming)
  // A test, not text.trim(): that copied the whole draft on every key, and a paste can be megabytes.
  const hasText = $derived(/\S/.test(text))
  // Nothing waits on a reply: a message sent while one runs (to Tomo, in a job or a bot's own
  // thread) is queued and answered as soon as it ends.
  const sendsWhileBusy = $derived((app.isPrimary || !!app.view?.session.jobId) && (hasText || app.draftAttachments.length > 0))
  const canSend = $derived((hasText || app.draftAttachments.length > 0) && uploading === 0 && app.analyzing.size === 0 && (!busy || sendsWhileBusy))
  // While a Show-me step waits, a message answers it (the reply goes on); attachments stay in the draft.
  const answering = $derived(app.teaching && hasText)
  const computerOn = $derived(app.chat.computerEnabled && app.computerSupported)
  // The bot's tools, shown, not switched: they are set in Settings › Bots.
  const botName = $derived(app.currentBot?.name ?? 'Tomo')
  const tools = $derived([
    ...(app.chat.browserEnabled ? [{ id: 'browser', icon: 'globe' as const, label: 'the browser' }] : []),
    ...(computerOn ? [{ id: 'computer', icon: 'monitor' as const, label: 'your computer' }] : [])
  ])
  const toolsTip = $derived(
    tools.length > 0
      ? `${botName} can use ${tools.map((t) => t.label).join(' and ')}. Change in Settings › Bots`
      : `${botName} has no tools on. Turn on the browser or computer in Settings › Bots`
  )
  const stopping = $derived(busy && !answering && !sendsWhileBusy)

  // Tomo approving for the user (main/agent/deputy.ts): where the deputy would answer this chat's
  // approvals, as services/Chat.ts decides it: the job's words first, else the primary's for
  // everything (Tomo's own chat and new chats included).
  const approvalJob = $derived(app.view?.session.jobId ? (app.jobs.find((j) => j.id === app.view!.session.jobId) ?? null) : null)
  const approverWords = $derived(approvalJob?.approvesForUser ?? app.primaryBot?.approvesForUser ?? null)
  const approverOnJob = $derived(!!approvalJob?.approvesForUser)
  const approverName = $derived(app.primaryBot?.name ?? 'Tomo')
  const approverTip = $derived(
    approverWords
      ? `${approverName} approves for you ${approverOnJob ? 'on this job' : 'everywhere'}. You said: “${approverWords}”. It approves what that and the task cover; anything else, and anything irreversible, still asks you.`
      : ''
  )
  const stopApproving = () =>
    void (approverOnJob && approvalJob ? app.stopApproving(approvalJob.id) : app.stopApprovingEverywhere())

  export const focus = () => textarea?.focus()

  /** Adds a block (such as a quoted reply) after the draft, as one undoable step. */
  export const append = (block: string) => {
    if (!textarea) return
    const head = text.trimEnd()
    const value = head ? `${head}\n\n${block}` : block
    applyEdit(textarea, { value, start: value.length, end: value.length })
    textarea.scrollTop = textarea.scrollHeight
  }

  // Each chat keeps its own unsent text and attachments ('' is the new chat).
  const key = $derived(app.view?.session.id ?? '')
  let loaded: string | null = null
  $effect.pre(() => {
    const next = key
    untrack(() => {
      if (next === loaded) return
      if (loaded !== null) app.parkAttachments(loaded)
      loaded = next
      text = app.draftText(next)
      app.unparkAttachments(next)
    })
  })
  $effect(() => {
    const value = text
    untrack(() => loaded !== null && app.setDraft(loaded, value))
  })
  // The draft was thrown away from the sidebar (or its chat deleted).
  $effect(() => {
    const stored = app.drafts.get(key)
    untrack(() => {
      if (!stored && loaded === key && hasText) text = ''
    })
  })

  const VIDEO_FILE = /\.(mp4|m4v|mov|qt|webm|mkv|avi|wmv|mpe?g|3gp|ogv|flv|m2ts)$/i
  const isVideo = (f: File) => VIDEO_FILE.test(f.name) || (f.type.startsWith('video/') && !/\.m?ts$/i.test(f.name))

  const addFiles = async (files: Iterable<File>) => {
    // Every file shows at once, by name, before any of them is read.
    const queued = [...files].map((file) => ({ file, key: ++uploadSeq }))
    uploads.push(...queued.map(({ file, key }) => ({ key, name: file.name || 'pasted-image.png', size: file.size })))
    for (const { file, key } of queued) {
      try {
        // A video on disk is copied by the main process: it may be far too big to pass through here.
        // Undefined: it failed (and said why); null: it isn't on disk, so it is read here like any file.
        const onDisk = isVideo(file) ? await app.attempt(() => window.api.attachments.addVideoFile(file)) : null
        if (onDisk === undefined) continue
        const data = onDisk ? null : await file.arrayBuffer()
        const added =
          onDisk ??
          (await app.attempt(() => window.api.attachments.add({ name: file.name || 'pasted-image.png', mime: file.type, data: data! })))
        if (added) {
          app.addDraftAttachment(added)
          if (added.kind === 'audio' && data) void app.analyzeDraft(added, data)
        }
      } finally {
        uploads = uploads.filter((u) => u.key !== key)
      }
    }
    textarea?.focus()
  }

  const removeAttachment = (a: Attachment) => {
    // A Point's image and note go together.
    const gone = new Set([a.id, app.pointPartner(a.id)].filter((id): id is string => !!id && app.draftAttachments.some((x) => x.id === id)))
    app.draftAttachments = app.draftAttachments.filter((x) => !gone.has(x.id))
    for (const id of gone) void window.api.attachments.discard(id)
  }

  const answer = async () => {
    const body = text
    text = ''
    if (!(await app.send(body, []))) text = body
  }

  const submit = async () => {
    if (answering) return answer()
    if (!canSend) return
    const body = text
    const files = app.draftAttachments
    text = ''
    app.draftAttachments = []
    const ok = await app.send(body, files)
    if (!ok) {
      // Put the draft back so nothing is lost.
      text = body
      app.draftAttachments = files
    }
  }

  const onkeydown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      void submit()
    }
  }

  const onpaste = (e: ClipboardEvent) => {
    const files = [...(e.clipboardData?.files ?? [])]
    if (files.length > 0) {
      e.preventDefault()
      void addFiles(files)
    }
  }

  // The transcript joins the draft; the voice stage can also clear it (Esc to start over).
  voice.onTranscript = (transcript) => {
    text = hasText ? `${text.trimEnd()} ${transcript}` : transcript
    queueMicrotask(() => textarea?.focus())
  }
  voice.onClear = () => {
    text = ''
  }
  voice.hasText = () => hasText

  const micDown = async (e: PointerEvent) => {
    if (e.button !== 0) return
    if (voice.recording) {
      void voice.finish()
      pressedAt = 0
      return
    }
    pressedAt = Date.now()
    await voice.start()
    // Still pressed once the mic opened: this is push-to-talk.
    if (pressedAt && voice.recording) voice.held = true
  }

  const micUp = () => {
    if (pressedAt && voice.recording && Date.now() - pressedAt > 400) void voice.finish()
    else voice.held = false
    pressedAt = 0
  }

  const onWindowKey = (e: KeyboardEvent) => {
    if (app.settingsOpen || app.findOpen) return
    // Cmd+M on a Mac, Ctrl+M elsewhere.
    if (modKey(e) && e.key.toLowerCase() === 'm') {
      e.preventDefault()
      // Holding the keys down must not flip the mic on and off.
      if (e.repeat) return
      voice.toggle()
    }
    if (e.key === 'Escape' && !e.defaultPrevented) {
      if (voice.recording || voice.phase === 'starting') {
        e.preventDefault()
        voice.cancel()
      } else if (voice.home === 'ready' && voice.phase === 'idle') {
        e.preventDefault()
        voice.startOver()
      }
    }
  }

  // A ring leaves the mic's mascot on each spike in the voice.
  $effect(() => {
    void voice.spikes
    const host = untrack(() => micButton)
    if (!host || !untrack(() => listenLine) || untrack(() => voice.spikes) === 0) return
    const ring = document.createElement('span')
    ring.className = 'ripple'
    ring.style.setProperty('--rs', '30px')
    ring.style.setProperty('--rg', '1.9')
    host.append(ring)
    ring.addEventListener('animationend', () => ring.remove())
  })

  const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files')
</script>

<svelte:window
  onkeydown={onWindowKey}
  ondragover={(e) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    dragging = true
  }}
  ondragleave={(e) => {
    if (!e.relatedTarget) dragging = false
  }}
  ondrop={(e) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    dragging = false
    void addFiles(e.dataTransfer?.files ?? [])
  }}
/>

{#if dragging}
  <div class="pointer-events-none fixed inset-3 z-40 grid place-items-center rounded-lg bg-bg/85 shadow-[inset_0_0_0_1.5px_var(--fg-2)]" transition:fade={{ duration: 120 }}>
    <div class="text-center">
      <div class="font-serif text-[22px]">Drop to attach</div>
      <div class="mt-1 text-[13px] text-muted">Images, PDFs, text and code</div>
    </div>
  </div>
{/if}

<div class="composer relative z-0 w-full rounded-[20px] text-left transition-shadow duration-200" class:focused>
  {#if app.draftAttachments.length > 0 || uploading > 0}
    <div class="flex flex-wrap items-center gap-1.5 px-3 pt-3">
      {#each app.draftAttachments as a (a.id)}<AttachmentChip attachment={a} onremove={() => removeAttachment(a)} />{/each}
      {#each uploads as u (u.key)}
        <!-- A file on its way in: its chip, by name, at once; the stored file takes its place. -->
        <div class="flex h-11 items-center gap-2.5 rounded-xl bg-card pr-3 pl-1.5 shadow-[0_0_0_1px_var(--ring)]" data-uploading in:pop>
          <div class="grid size-8 animate-pulse place-items-center rounded-lg bg-bubble text-fg-3" aria-hidden="true"><Icon name="paperclip" size={14} /></div>
          <div class="min-w-0 leading-tight">
            <div class="max-w-36 truncate text-[12.5px] text-fg-2">{u.name}</div>
            <div class="thinking text-[11px]">Uploading…</div>
          </div>
        </div>
      {/each}
      {#if app.analyzing.size > 0}<span class="thinking px-1 text-[12px]" in:fade>Finding the beat…</span>{/if}
    </div>
  {/if}

  <div class="relative">
    <textarea
      bind:this={textarea}
      bind:value={text}
      use:listEditing
      {onkeydown}
      {onpaste}
      onfocus={() => (focused = true)}
      onblur={() => (focused = false)}
      rows="1"
      placeholder={app.teaching ? 'Tell it what happened, or press Done' : placeholder}
      class="fit block max-h-[220px] w-full resize-none bg-transparent px-[18px] pt-[15px] pb-1 text-[15px] leading-normal outline-none placeholder:text-fg-4 {tall ? 'min-h-[78px]' : 'min-h-[52px]'} {listenLine
        ? 'invisible'
        : ''}"
    ></textarea>
    {#if listenLine}
      <!-- Voice in a chat: the mascot takes the mic's place, and this line the text's. -->
      <div class="absolute inset-0 flex items-start gap-2.5 px-[18px] pt-[15px] text-[15px]" in:fade={{ duration: 120 }}>
        <span class="thinking">{voice.phase === 'transcribing' ? 'Transcribing' : 'Listening'}</span>
        {#if voice.phase !== 'transcribing'}
          <span class="font-label text-[12.5px] leading-[22px] font-medium text-fg-3 tabular-nums">{clock(voice.elapsed)}</span>
          <kbd class="studio-kbd ml-auto leading-[22px]">{voice.held ? 'Release to transcribe' : 'Esc to cancel'}</kbd>
        {/if}
      </div>
    {/if}
  </div>

  <!-- A container, so the row can drop labels when the composer itself is narrow. -->
  <div class="@container flex items-center gap-1 pt-1.5 pr-2 pb-2 pl-2.5">
    <input
      bind:this={fileInput}
      type="file"
      multiple
      class="hidden"
      onchange={(e) => {
        const input = e.currentTarget
        void addFiles([...(input.files ?? [])]).then(() => (input.value = ''))
      }}
    />
    <button class="icon-btn size-8" use:tip={'Attach files'} onclick={() => fileInput?.click()}><Icon name="paperclip" size={16} /></button>
    {#if app.recordingHere || app.draftingSkill}
      <!-- Recording a skill (shared/skills.ts): what is said and done from here on, until Save. -->
      <span class="recorder" data-recording transition:fade={{ duration: 140 }}>
        {#if app.draftingSkill}
          <span class="thinking px-1">Drafting skill…</span>
        {:else}
          <i class="rec-dot" aria-hidden="true"></i>
          <span class="hidden @[460px]:inline" use:tip={'Recording what is asked and done here. Save it as a skill bots can follow for similar tasks.'}>Recording</span>
          <button class="recorder-btn" data-recording-save use:tip={'Stop and draft a skill from it'} onclick={() => void app.finishRecording()}>Save as skill</button>
          <button class="recorder-x" aria-label="Stop recording" data-recording-cancel use:tip={'Stop recording, save nothing'} onclick={() => app.cancelRecording()}><Icon name="x" size={12} /></button>
        {/if}
      </span>
    {:else}
      <button class="icon-btn size-8" data-record use:tip={'Record steps as a skill'} onclick={() => app.startRecording()}><Icon name="record" size={16} /></button>
    {/if}

    <!-- What the chat's bot can use: its tools, set in Settings › Bots, not switched per chat. -->
    <button class="tools" aria-label="{botName}'s tools" data-tools={tools.map((t) => t.id).join(' ') || 'none'} use:tip={toolsTip} onclick={() => openSettingsAt('bots')}>
      {#each tools as t (t.id)}<Icon name={t.icon} size={14} />{:else}<Icon name="sliders" size={14} />{/each}
    </button>
    {#if computerOn}<PointButton onadded={() => textarea?.focus()} />{/if}
    {#if approverWords}
      <!-- Approvals here go to Tomo first: the words it acts on are on hover, and × hands them back. -->
      <span class="approver" data-approver transition:fade={{ duration: 140 }}>
        <span class="flex min-w-0 items-center gap-1.5" use:tip={approverTip}>
          <Icon name="shieldCheck" size={14} />
          <span class="hidden truncate @[460px]:inline">{approverName} approves for you</span>
          <span class="sr-only @[460px]:hidden">{approverName} approves for you</span>
        </span>
        <button class="approver-x" aria-label="Ask me instead" data-approver-stop use:tip={'Ask me instead'} onclick={stopApproving}><Icon name="x" size={12} /></button>
      </span>
    {/if}
    <span class="ml-auto"></span>
    <ModelPicker placement="up" value={model} onchange={onmodel} />
    <button
      bind:this={micButton}
      class="relative grid size-[34px] shrink-0 place-items-center rounded-full text-fg-2 transition-colors select-none hover:bg-wash {!inChat && listening
        ? '!bg-solid !text-on-solid'
        : ''}"
      aria-label={voice.recording ? 'Finish talking' : 'Talk'}
      data-tip-no-label
      use:tip={{ text: 'Voice: hold to talk, or click to start and stop', kbd: shortcut('M') }}
      disabled={voice.phase === 'transcribing'}
      onpointerdown={micDown}
      onpointerup={micUp}
      onpointerleave={micUp}
    >
      {#if listenLine}
        <Mascot size={30} state={voice.phase === 'transcribing' ? 'thinking' : 'listening'} level={voice.recording ? voice.level : undefined} />
      {:else}
        <Icon name="mic" size={18} />
      {/if}
    </button>
    <button
      class="ml-0.5 grid size-[34px] shrink-0 place-items-center rounded-full transition-[background-color,color,transform] duration-150 active:scale-[0.94] {(stopping && !app.stoppingHere) || canSend || answering
        ? 'bg-solid text-on-solid hover:bg-solid-hover'
        : 'bg-wash text-fg-4'}"
      aria-busy={stopping && app.stoppingHere}
      use:tip={stopping
        ? app.stoppingHere
          ? 'Stopping…'
          : computerOn
          ? { text: 'Stop. Works from any app too', kbd: stopShortcutLabel(isMac) }
          : 'Stop generating'
        : { text: answering ? 'Answer the step' : 'Send', kbd: 'Enter' }}
      disabled={stopping ? app.stoppingHere : !canSend && !answering}
      onclick={() => (stopping ? app.stop() : submit())}
    >
      {#key stopping}
        <span in:pop={{ duration: 160 }} class={stopping && app.stoppingHere ? 'animate-pulse' : ''}><Icon name={stopping ? 'stop' : 'arrowUp'} size={17} stroke={2} /></span>
      {/key}
      <span class="sr-only">{stopping ? 'Stop' : 'Send'}</span>
    </button>
  </div>
</div>

<style>
  /*
   * Glass, as app.css .glass-float, but the frosting is on a layer behind the content rather than on
   * the box itself: a box with a backdrop filter stops its children's own backdrop filters seeing
   * past it, and the model list (glass too) opens outside the composer.
   */
  .composer {
    box-shadow:
      inset 0 1px 0 var(--glass-edge),
      0 0 0 1px var(--glass-ring),
      var(--shadow-float);
  }
  .composer::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    border-radius: inherit;
    background: var(--glass-bg);
    -webkit-backdrop-filter: blur(24px) saturate(180%);
    backdrop-filter: blur(24px) saturate(180%);
  }
  /* Focused, its ring firms up and a soft halo joins it. */
  .composer.focused {
    box-shadow:
      inset 0 1px 0 var(--glass-edge),
      0 0 0 1px var(--ring-2),
      0 0 0 4px var(--wash),
      var(--shadow-float);
  }
  /*
   * The box grows with its text up to its max-height. Script measured it on every key (height
   * auto, then read scrollHeight), a forced layout of the window each time.
   */
  .fit {
    field-sizing: content;
  }
  /* The bot's tools: quiet icons, read-only here. */
  .tools {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    height: 28px;
    margin-left: 2px;
    padding: 0 9px;
    border-radius: 999px;
    color: var(--fg-4);
    transition:
      background-color 150ms,
      color 150ms;
  }
  .tools:hover {
    background: var(--wash);
    color: var(--fg-2);
  }
  /* Recording a skill: a red dot that breathes, and its Save. */
  .recorder {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 4px 0 10px;
    border-radius: 999px;
    background: var(--danger-wash);
    color: var(--danger);
    font-size: 12.5px;
    font-weight: 500;
    white-space: nowrap;
  }
  .rec-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: currentColor;
    animation: rec-pulse 1.4s ease-in-out infinite;
  }
  .recorder-btn {
    height: 22px;
    padding: 0 9px;
    border-radius: 999px;
    background: var(--solid);
    color: var(--on-solid);
    font-size: 12px;
  }
  .recorder-btn:hover {
    background: var(--solid-hover);
  }
  .recorder-x {
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border-radius: 999px;
    opacity: 0.7;
  }
  .recorder-x:hover {
    opacity: 1;
  }
  /* Approvals go to Tomo first: a blue pill, as for "the assistant is driving". */
  .approver {
    display: inline-flex;
    flex: 0 1 auto;
    min-width: 0;
    align-items: center;
    gap: 4px;
    height: 28px;
    margin-left: 2px;
    padding: 0 4px 0 9px;
    border-radius: 999px;
    background: var(--blue-wash);
    color: var(--blue-fg);
    font-size: 12.5px;
    font-weight: 500;
    white-space: nowrap;
  }
  .approver-x {
    display: grid;
    flex: none;
    place-items: center;
    width: 20px;
    height: 20px;
    border-radius: 999px;
    opacity: 0.7;
    transition:
      background-color 150ms,
      opacity 150ms;
  }
  .approver-x:hover {
    opacity: 1;
    background: color-mix(in srgb, var(--blue) 16%, transparent);
  }
</style>
