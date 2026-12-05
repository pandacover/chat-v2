import { SvelteMap, SvelteSet } from 'svelte/reactivity'
import { parseContentCached, type ArtifactBlock } from '@shared/artifacts'
import { Latest, Optimist } from './optimistic'
import type { ComputerDoing, ComputerMode, ComputerWait } from '@shared/computer'
import type { UpdateState } from '@shared/types'
import type { McpServerInput, McpServerView } from '@shared/mcp'
import type { Schedule } from '@shared/schedules'
import type { Skill, SkillDraft } from '@shared/skills'
import type { Ask, AskAnswer, SecretInfo } from '@shared/asks'
import { settleable } from '@shared/settle'
import type {
  Attachment,
  Bot,
  BotPatch,
  BrowserEvent,
  BrowserOwner,
  Job,
  JobDetail,
  JobStatus,
  ListedSession,
  MemoryView,
  Message,
  PathNode,
  Presence,
  SessionPatch,
  SessionView,
  SettingsView,
  StreamEvent
} from '@shared/types'

const api = window.api

export interface Toast {
  id: number
  kind: 'error' | 'info'
  text: string
}

export interface OpenArtifact {
  identifier: string
  /** Which message's version is shown. */
  messageId: string
}

/** A tab of the right panel: the built-in browser, or an artifact of the open chat at a version. */
export type PanelTab = { kind: 'browser' } | ({ kind: 'artifact' } & OpenArtifact)
export const tabKey = (t: PanelTab) => (t.kind === 'browser' ? 'browser' : `artifact:${t.identifier}`)

/** A chat's panel: its tabs, the one picked, and whether it shows. Each chat has its own. */
export interface PanelState {
  tabs: PanelTab[]
  active: string | null
  shown: boolean
}

/** An artifact of the open chat, with every complete version of it along the visible branch. */
export interface ChatArtifact {
  identifier: string
  /** Its newest title. */
  title: string
  versions: Array<{ messageId: string; block: ArtifactBlock }>
}

/** Unsent composer text, keyed by chat id ('' is the new chat). `at` orders drafts in the sidebar. */
export interface Draft {
  text: string
  at: number
}

const DRAFTS_KEY = 'chat-v2.drafts'

/** A message the user sent that the main process hasn't taken yet. */
export interface Outgoing {
  id: number
  /** The chat it was sent in ('' is the new chat). */
  sessionId: string
  text: string
  attachments: Attachment[]
}

/** A message that stands in on the page until the real one comes back. */
const standIn = (over: Partial<Message> & Pick<Message, 'id' | 'role'>): Message => ({
  sessionId: '',
  parentId: null,
  activeChildId: null,
  content: '',
  status: 'complete',
  lineCount: 0,
  model: null,
  error: null,
  createdAt: Date.now(),
  attachments: [],
  usage: null,
  authorBotId: null,
  post: null,
  ...over
})

/** Puts back what an optimistic change took out of a list, where it was, unless it is back already. */
const restoreInto = <T extends { id: string }>(list: T[], removed: Array<{ item: T; at: number }>) => {
  for (const { item, at } of removed) if (!list.some((x) => x.id === item.id)) list.splice(Math.min(at, list.length), 0, item)
}

const loadDrafts = (): Array<[string, Draft]> => {
  try {
    const raw = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? '{}') as Record<string, Draft>
    return Object.entries(raw).filter(([, d]) => typeof d?.text === 'string' && d.text.trim() !== '')
  } catch {
    return []
  }
}

/** The new chat has no title yet; its draft's first line stands in. */
const draftTitle = (text: string) => {
  // The start is enough for 60 characters: a pasted draft can be megabytes. (Only a start that is
  // mostly whitespace inside the text could make the title shorter than the whole would.)
  const line = text.trimStart().slice(0, 400).replace(/\s+/g, ' ').trim()
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line || 'New chat'
}

/** Cleans up the "Error invoking remote method" noise Electron sometimes adds. */
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')


/**
 * The words Tomo approves by when the user turns approving on with the composer's switch (rather
 * than saying it in words to Tomo): what the task needs, nothing risky (main/agent/deputy.ts).
 */
export const SWITCH_WORDS = 'Approve what my bots need to do the tasks I give them. Ask me about anything risky or outside the task.'

class AppState {
  /** Every thread but the primary's conversation, each with where it stands (running, unread…). */
  sessions = $state<ListedSession[]>([])
  /** The open conversation: the primary bot's (kind 'primary'), or a job's thread. */
  view = $state<SessionView | null>(null)
  /** The view's messages as the main process last sent them (not reactive), by id. */
  private sent = new Map<string, PathNode>()

  // Bots and jobs. The user talks to the primary bot, in its own conversation; a job (and its thread)
  // opens when work is handed off, to a worker or to the primary itself.
  bots = $state<Bot[]>([])
  jobs = $state<Job[]>([])
  primaryBot = $derived(this.bots.find((b) => b.isPrimary) ?? null)
  /** The bot of the open conversation (a new chat is the primary's): what it can use comes from it. */
  currentBot = $derived((this.view?.session.botId ? this.bots.find((b) => b.id === this.view!.session.botId) : undefined) ?? this.primaryBot)
  /** The id of the primary bot's conversation, once loaded. */
  primaryId = $state<string | null>(null)
  /** What each bot is doing (its avatar shows it), by bot id. */
  presence = $state<Record<string, Presence>>({})
  /** More than one bot: the roster, owners and the bots on each job show. */
  team = $derived(this.bots.length > 1)
  /** The open job's bots, threads, notes and schedules, when a job's thread (or a bot's own thread on it) is open. */
  jobDetail = $state<JobDetail | null>(null)
  /** Every active schedule (bots' own future work), soonest first. */
  schedules = $state<Schedule[]>([])
  /** Skills the user recorded and saved (Settings › Skills). */
  skills = $state<Skill[]>([])
  /** Cards bots wait on: a pick between options, or a secret (shared/asks.ts). Oldest first. */
  asks = $state<Ask[]>([])
  /** The secrets typed into those cards, by name (never values): Settings › Secrets. */
  secrets = $state<SecretInfo[]>([])
  /**
   * Recording a skill: in which chat (null: a new chat, bound when it becomes one), after which
   * message (null: from its start). Only on this device, until it is saved or dropped.
   */
  recording = $state<{ sessionId: string | null; fromMessageId: string | null; startedAt: number } | null>(null)
  /** The recording is being drafted into a skill. */
  draftingSkill = $state(false)
  /** A skill under review before it is saved: a fresh draft, an edit, or one being written by hand. */
  skillDraft = $state<SkillDraft | null>(null)
  /** The primary bot's conversation is open (rather than a job's thread). */
  isPrimary = $derived(this.view?.session.kind === 'primary')
  /** Each job by its thread, for labelling turns and finding a thread's job. */
  jobByThread = $derived(new Map(this.jobs.flatMap((j) => (j.threadId ? [[j.threadId, j] as const] : []))))
  /**
   * Messages on their way, shown in their chat the moment they are sent (with the reply starting
   * under the last), until the turn lands. Taken back if the send fails; the composer gets the
   * text and files back.
   */
  outbox = $state<Outgoing[]>([])
  /** The open chat's messages on their way. */
  pending = $derived(this.outbox.filter((o) => o.sessionId === (this.view?.session.id ?? '')))
  /** The chat being opened: the sidebar marks it at once, before its messages load. */
  opening = $state<string | null>(null)
  /** The chat the sidebar marks as open: the one being opened, else the one open. */
  shownId = $derived(this.opening ?? this.view?.session.id ?? '')
  /** The sidebar marks Tomo's conversation as open (it is, or it is being opened). */
  showingPrimary = $derived(this.opening !== null ? this.opening === this.primaryId : this.view?.session.kind === 'primary')
  /** Replies the user stopped, until they end: Stop shows that it was pressed. */
  stopping = new SvelteSet<string>()
  /** Replies whose model call dropped and is being retried, with the attempt: they show as reconnecting. */
  retrying = new SvelteMap<string, number>()
  /** The job the open thread is on (a job's thread, or a bot's own thread on it); none in the primary's conversation. */
  currentJob = $derived.by<Job | null>(() => {
    const view = this.view
    if (!view || this.isPrimary) return null
    return this.jobByThread.get(view.session.id) ?? this.jobs.find((j) => j.id === view.session.jobId) ?? null
  })
  settings = $state<SettingsView | null>(null)
  /** The user's MCP servers (Settings › Connections); loaded when Settings opens. */
  mcpServers = $state<McpServerView[]>([])
  /** Settings is a modal over the chat; the chat stays mounted so drafts and scroll survive. */
  page = $state<'chat' | 'settings'>('chat')

  get settingsOpen(): boolean {
    return this.page === 'settings'
  }

  set settingsOpen(open: boolean) {
    this.page = open ? 'settings' : 'chat'
  }
  toasts = $state<Toast[]>([])
  /** The search modal (Ctrl K). */
  findOpen = $state(false)
  /** Message ids whose replies started streaming in this window (artifacts auto-open for these). */
  liveIds = new SvelteSet<string>()
  sidebarOpen = $state(true)
  /** Dragged by the sidebar's edge; kept across launches. */
  sidebarWidth = $state(Number(localStorage.getItem('chat-v2:sidebar-width')) || 252)

  update = $state<UpdateState | null>(null)
  /** The time, to the minute: what reads it (the sidebar's sections) is worked out again each minute. */
  minute = $state(Date.now())

  /** Pending composer attachments of the open chat. Shared so the browser panel can add captures. */
  draftAttachments = $state<Attachment[]>([])

  /** Unsent text per chat, saved on this device so it survives a restart. */
  drafts = new SvelteMap<string, Draft>(loadDrafts())
  /** Pending attachments of chats that aren't open (kept for this run only). */
  private parked = new SvelteMap<string, Attachment[]>()
  private draftsTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * Model, instructions and browser access picked for the new chat before its first message.
   * A new chat has no database row until then, so these wait here.
   */
  fresh = $state<SessionPatch>({})

  /** Learned facts, loaded when Settings shows them. */
  memory = $state<MemoryView | null>(null)

  // The right panel: tabs, each the built-in browser (there is one) or an artifact of the open chat,
  // and whether it shows. Its toggle at the right of the app bar hides it with its tabs kept; the
  // + in its tab strip opens the browser or any of the chat's artifacts. Each chat has a panel of
  // its own: these are the open chat's, and the others wait in `panels` until their chat opens.
  panelTabs = $state<PanelTab[]>([])
  /** The tab picked, by its key (tabKey). */
  panelActive = $state<string | null>(null)
  panelShown = $state(false)
  /** The panels of the chats that aren't open, by chat id. */
  private panels = new Map<string, PanelState>()
  /**
   * The chat whose panel has the browser, or null while it is closed. There is one browser: it
   * opens in the chat it was opened in, or that the reply driving it runs in, and stays there
   * (running out of sight while another chat is open) until it is closed or moves to another.
   */
  browserSession = $state<string | null>(null)
  /** The browser is open in some chat's panel, so its page stays loaded (App.svelte keeps it mounted). */
  browserAlive = $derived(this.browserSession !== null)
  browser = $state({ url: '', title: '', loading: false, canBack: false, canForward: false })
  /** Set while the model is driving the browser; `by` is the reply driving it. */
  control = $state<{ active: boolean; label: string; by: BrowserOwner | null }>({ active: false, label: '', by: null })
  /** A reply of the open chat drives the browser, which is in this chat's panel. */
  browsingHere = $derived(this.control.active && this.browserSession !== null && this.browserSession === (this.view?.session.id ?? ''))
  /** What the browser is doing for reply `messageId`, if it is the one driving it. */
  browsingFor(messageId: string): string | null {
    return this.control.active && this.control.by?.messageId === messageId ? this.control.label || 'Working' : null
  }
  /** Where the agent's pointer is, in page pixels; `clicks` increments per click for the ripple. */
  cursor = $state({ x: 0, y: 0, visible: false, clicks: 0 })

  /** Whether this computer has computer use (Windows and macOS). */
  computerSupported = $state(false)
  /** What computer use waits on the user for, in whichever chat. */
  computerWait = $state<ComputerWait>(null)
  /** The computer tool each running reply is using now, by message id (live only; never saved). */
  computerDoing = new SvelteMap<string, ComputerDoing>()
  /** The mode each running computer reply works in, by message id: doing it, or showing how. */
  computerModes = new SvelteMap<string, ComputerMode>()
  /** A Show-me step of the open chat waits: a message sent now answers it. */
  teaching = $derived(
    this.computerWait?.kind === 'teach' &&
      (this.computerWait.sessionId === this.view?.session.id ||
        // Talking to Tomo, a message answers a Show-me step waiting in any thread (Jobs.send).
        this.isPrimary)
  )
  /** Point is under way: the user is marking part of the screen for their next message. */
  pointing = $state(false)
  /** Bumped each time a finished Point adds its attachments, so the composer can take focus. */
  pointAdded = $state(0)
  /** Point's image and note belong together: removing one from the draft removes the other. */
  private pointPairs = new Map<string, string>()
  /** The attachment that came with `id` from the same Point, if any. */
  pointPartner(id: string): string | undefined {
    return this.pointPairs.get(id)
  }

  private toastSeq = 0
  private backfilling = new Map<string, Promise<void>>()
  /** Optimistic changes in flight, newest first per thing they change (lib/optimistic.ts). */
  private optimist = new Optimist()
  /** Opening a chat: only the newest open shows (a slow first click can't win over a second). */
  private nav = new Latest()
  private outSeq = 0
  private standInSeq = 0

  /**
   * Runs an optimistic action: `apply` shows it now and returns what takes it back; a failure takes
   * it back and shows why. Resolves to the call's result, or undefined when it failed.
   */
  private optimistic<A>(key: string, apply: () => (() => void) | void, call: () => Promise<A>, settle?: (result: A) => void, resync?: () => void) {
    return this.optimist.run({ key, apply, call, settle, resync, fail: (e) => this.toast(describe(e)) })
  }

  // Derived rather than getters: these are read all over the layout, and a getter would
  // re-scan (and for artifacts, re-parse) the whole conversation on every streamed line.
  streaming = $derived(this.view?.path.some((n) => n.message.status === 'streaming') ?? false)

  private lastArtifacts: ChatArtifact[] = []
  /**
   * The artifacts along the open chat's visible branch, in the order each first appeared, each with
   * its complete versions, oldest first: what the panel's + offers, and what an artifact tab shows.
   */
  chatArtifacts = $derived.by((): ChatArtifact[] => {
    const byId = new Map<string, ChatArtifact>()
    for (const { message } of this.view?.path ?? []) {
      if (message.role !== 'assistant' || !/<artifact/i.test(message.content)) continue
      for (const b of parseContentCached(message.content, message.id)) {
        if (b.type !== 'artifact' || !b.complete) continue
        const a = byId.get(b.identifier) ?? { identifier: b.identifier, title: b.title, versions: [] }
        a.title = b.title
        a.versions.push({ messageId: message.id, block: b })
        byId.set(b.identifier, a)
      }
    }
    const out = [...byId.values()]
    // The same artifacts as before (a streamed line that changed none of them): the same array, so
    // nothing that shows them updates.
    const last = this.lastArtifacts
    const same =
      out.length === last.length &&
      out.every((a, i) => {
        const b = last[i]!
        return (
          a.identifier === b.identifier &&
          a.title === b.title &&
          a.versions.length === b.versions.length &&
          a.versions.every((v, j) => v.messageId === b.versions[j]!.messageId && v.block.content === b.versions[j]!.block.content)
        )
      })
    return same ? last : (this.lastArtifacts = out)
  })

  /** An artifact's complete versions along the open chat's visible branch, oldest first. */
  versionsOf(identifier: string): ChatArtifact['versions'] {
    return this.chatArtifacts.find((a) => a.identifier === identifier)?.versions ?? []
  }

  /** The open chat's settings, or what has been picked for the new chat. */
  chat = $derived({
    // The primary's conversation runs on its bot's model.
    model: this.view ? (this.isPrimary ? (this.primaryBot?.model ?? null) : this.view.session.model) : (this.fresh.model ?? null),
    systemPrompt: this.view ? this.view.session.systemPrompt : (this.fresh.systemPrompt ?? null),
    // What the chat's bot can use (Settings › Bots), not a switch of the chat's own.
    browserEnabled: this.currentBot?.modules.includes('browser') ?? false,
    computerEnabled: this.currentBot?.modules.includes('computer') ?? false
  })

  /** The panel's tabs that have something to show: an artifact not on this branch any more waits. */
  shownTabs = $derived(this.panelTabs.filter((t) => t.kind === 'browser' || this.versionsOf(t.identifier).length > 0))
  /** The tab on show: the one picked, or the first there is. */
  activeTab = $derived<PanelTab | null>(this.shownTabs.find((t) => tabKey(t) === this.panelActive) ?? this.shownTabs[0] ?? null)
  browserOpen = $derived(this.panelTabs.some((t) => t.kind === 'browser'))
  panelOpen = $derived(this.panelShown)
  /** The artifact on show in the panel, and which version: its card in the chat shows it open. */
  artifact = $derived<OpenArtifact | null>(
    this.panelShown && this.activeTab?.kind === 'artifact' ? { identifier: this.activeTab.identifier, messageId: this.activeTab.messageId } : null
  )

  /** Opens a tab (or goes to it, as given), on show in the panel. */
  private openTab(tab: PanelTab) {
    const key = tabKey(tab)
    const at = this.panelTabs.findIndex((t) => tabKey(t) === key)
    if (at === -1) this.panelTabs.push(tab)
    else this.panelTabs[at] = tab
    this.panelActive = key
    this.panelShown = true
    if (tab.kind === 'browser') this.browserSession = this.view?.session.id ?? ''
  }

  /**
   * Puts the browser in a chat's panel, on show there: the open chat's, or (a reply in another
   * chat drives it) that chat's, which shows it when the user opens it. It leaves the panel it
   * was in, so it never shows in a chat it has nothing to do with.
   */
  private placeBrowser(sessionId: string) {
    const here = this.view?.session.id ?? ''
    const was = this.browserSession
    if (was !== null && was !== sessionId) {
      if (was === here) this.closeTab('browser')
      else {
        const p = this.panels.get(was)
        if (p) {
          p.tabs = p.tabs.filter((t) => t.kind !== 'browser')
          if (p.active === 'browser') p.active = null
          if (p.tabs.length === 0) p.shown = false
        }
      }
    }
    if (sessionId === here) return this.openTab({ kind: 'browser' })
    const p = this.panels.get(sessionId) ?? { tabs: [], active: null, shown: false }
    if (!p.tabs.some((t) => t.kind === 'browser')) p.tabs.push({ kind: 'browser' })
    p.active = 'browser'
    p.shown = true
    this.panels.set(sessionId, p)
    this.browserSession = sessionId
  }

  /** Switches the panel to another chat's: the one open keeps its tabs for when it comes back. */
  private switchPanel(from: string, to: string) {
    if (from === to) return
    this.panels.set(from, { tabs: this.panelTabs, active: this.panelActive, shown: this.panelShown })
    const next = this.panels.get(to)
    this.panels.delete(to)
    this.panelTabs = next?.tabs ?? []
    this.panelActive = next?.active ?? null
    this.panelShown = next?.shown ?? false
  }

  /**
   * Forgets the panels of chats that were deleted; a browser left in one of them closes. Only
   * chats that were listed and aren't any more: a thread made a moment ago may not be listed yet.
   */
  private prunePanels(gone: ReadonlySet<string>) {
    for (const id of gone) this.panels.delete(id)
    const b = this.browserSession
    if (b !== null && gone.has(b) && b !== (this.view?.session.id ?? '')) this.browserSession = null
  }

  /** Opens an artifact of the open chat in a tab of its own, at the given version. */
  showArtifact(artifact: OpenArtifact) {
    this.openTab({ kind: 'artifact', identifier: artifact.identifier, messageId: artifact.messageId })
  }

  /** Which version of an open artifact its tab shows. */
  pickVersion(identifier: string, messageId: string) {
    const tab = this.panelTabs.find((t) => t.kind === 'artifact' && t.identifier === identifier)
    if (tab?.kind === 'artifact') tab.messageId = messageId
  }

  openBrowser() {
    this.openTab({ kind: 'browser' })
  }

  selectTab(key: string) {
    this.panelActive = key
  }

  /** Closes a tab; the one next to it shows, and with none left the panel goes. */
  closeTab(key: string) {
    const shown = this.shownTabs.map(tabKey)
    const at = shown.indexOf(key)
    this.panelTabs = this.panelTabs.filter((t) => tabKey(t) !== key)
    if (this.panelActive === key || this.panelActive === null) this.panelActive = shown[at + 1] ?? shown[at - 1] ?? null
    if (this.panelTabs.length === 0) this.panelShown = false
    if (key === 'browser' && this.browserSession === (this.view?.session.id ?? '')) this.browserSession = null
  }

  /** The bar's panel toggle: shows or hides the panel, its tabs kept. Empty, it offers what to open. */
  togglePanel() {
    this.panelShown = !this.panelShown
  }

  addDraftAttachment(attachment: Attachment) {
    this.draftAttachments.push(attachment)
  }

  /** Audio uploads being measured; sending waits for these. */
  analyzing = new SvelteSet<string>()

  /** Measures tempo and beats of an audio upload, then stores the result with it. */
  async analyzeDraft(attachment: Attachment, data: ArrayBuffer) {
    this.analyzing.add(attachment.id)
    try {
      const { analyzeAudio } = await import('./analyzeAudio')
      const analysis = await analyzeAudio(data)
      await api.attachments.setAnalysis(attachment.id, analysis)
      const draft = this.draftAttachments.find((a) => a.id === attachment.id)
      if (draft) draft.analysis = analysis
    } catch (e) {
      this.toast(`Couldn't analyse ${attachment.name}: ${describe(e)}`)
    } finally {
      this.analyzing.delete(attachment.id)
    }
  }

  draftText(key: string) {
    return this.drafts.get(key)?.text ?? ''
  }

  /** Whether a chat has anything unsent: text, or attachments waiting in its composer. */
  hasDraft(key: string) {
    if (this.drafts.has(key)) return true
    const open = (this.view?.session.id ?? '') === key
    return open ? this.draftAttachments.length > 0 : (this.parked.get(key)?.length ?? 0) > 0
  }

  setDraft(key: string, text: string) {
    const prev = this.drafts.get(key)
    if (prev?.text === text) return
    if (!/\S/.test(text)) {
      if (!prev) return
      this.drafts.delete(key)
    } else if (prev && this.newestDraft() === key && (key !== '' || draftTitle(prev.text) === draftTitle(text))) {
      // Typing on: the sidebar shows nothing new (the row is there, first among drafts, and the
      // new chat's title is the same), so the draft changes in place. Setting it re-rendered the
      // whole chat list on every key.
      prev.text = text
      prev.at = Date.now()
    } else {
      this.drafts.set(key, { text, at: Date.now() })
    }
    clearTimeout(this.draftsTimer)
    this.draftsTimer = setTimeout(() => this.saveDrafts(), 300)
  }

  /** The draft edited last, which the sidebar lists first. */
  private newestDraft(): string | null {
    let key: string | null = null
    let at = -Infinity
    for (const [k, d] of this.drafts) if (d.at > at) [key, at] = [k, d.at]
    return key
  }

  saveDrafts() {
    clearTimeout(this.draftsTimer)
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(this.drafts)))
    } catch {
      // Storage full or unavailable: drafts still last until the app closes.
    }
  }

  /** Called when the composer leaves a chat: its attachments wait until it comes back. */
  parkAttachments(key: string) {
    if (this.draftAttachments.length > 0) this.parked.set(key, this.draftAttachments)
    else this.parked.delete(key)
    this.draftAttachments = []
  }

  unparkAttachments(key: string) {
    this.draftAttachments = this.parked.get(key) ?? []
    this.parked.delete(key)
  }

  /** Throws away a chat's unsent text and attachments. */
  discardDraft(key: string) {
    const open = (this.view?.session.id ?? '') === key
    const files = open ? this.draftAttachments : (this.parked.get(key) ?? [])
    for (const a of files) void api.attachments.discard(a.id).catch(() => {})
    if (open) this.draftAttachments = []
    this.parked.delete(key)
    this.setDraft(key, '')
  }

  private onBrowserEvent(e: BrowserEvent) {
    // The browser opens in the thread of the reply that needs it, not in whichever chat is open.
    if (e.type === 'open') this.placeBrowser(e.sessionId ?? this.view?.session.id ?? '')
    else if (e.type === 'control') {
      this.control = { active: e.active, label: e.label, by: e.by }
      if (e.active) this.placeBrowser(e.by?.sessionId ?? this.view?.session.id ?? '')
      else this.cursor.visible = false
    } else if (e.type === 'cursor') {
      this.cursor.x = e.x
      this.cursor.y = e.y
      this.cursor.visible = true
      if (e.click) this.cursor.clicks += 1
    }
  }

  async init() {
    api.chat.onEvent((e) => this.onEvent(e))
    api.browser.onEvent((e) => this.onBrowserEvent(e))
    api.updates.onEvent((s) => (this.update = s))
    void api.computer.supported().then((on) => (this.computerSupported = on))
    void api.computer.waiting().then((w) => (this.computerWait = w))
    void api.asks.list().then((a) => (this.asks = a)).catch(() => {})
    void api.updates.get().then((s) => (this.update = s))
    void api.bots.presence().then((p) => (this.presence = p)).catch(() => {})
    addEventListener('beforeunload', () => this.saveDrafts())
    setInterval(() => (this.minute = Date.now()), 60_000)
    void this.loadSchedules()
    void this.loadSkills()
    const [, , , primary] = await Promise.all([this.refreshSessions(), this.loadSettings(), this.loadBots(), this.attempt(() => api.jobs.primary())])
    // The new chat's unsent draft (from before bots) is now said to the primary.
    const loose = this.drafts.get('')
    if (loose && primary && !this.drafts.has(primary.session.id)) this.drafts.set(primary.session.id, loose)
    // Drafts of chats that are gone (deleted elsewhere, or empty ones cleared at startup).
    for (const key of [...this.drafts.keys()])
      if (key !== primary?.session.id && !this.sessions.some((s) => s.id === key)) this.setDraft(key, '')
    // Tomo opens on the primary bot's conversation, where everything is said to it.
    if (primary) this.setView(primary)
  }

  async loadMcp() {
    const servers = await this.attempt(() => api.mcp.list())
    if (servers) this.mcpServers = servers
  }

  /** The servers with one server's switches (on, access, its tools' access) changed, as a change will leave them. */
  mcpWith(id: string, input: Pick<McpServerInput, 'enabled' | 'access' | 'toolAccess'>) {
    return (servers: McpServerView[]) =>
      servers.map((s) =>
        s.id !== id
          ? s
          : {
              ...s,
              ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
              ...(input.access !== undefined ? { access: input.access } : {}),
              ...(input.toolAccess !== undefined ? { toolAccess: input.toolAccess } : {})
            }
      )
  }

  /** The servers with a bot given or taken a server, as setBot leaves them. */
  mcpWithBot(id: string, botId: string, on: boolean) {
    const all = this.bots.map((b) => b.id)
    return (servers: McpServerView[]) =>
      servers.map((s) => {
        if (s.id !== id) return s
        const had = s.bots === 'all' ? all : s.bots
        const bots = on ? (s.bots === 'all' || had.includes(botId) ? s.bots : [...had, botId]) : had.filter((b) => b !== botId)
        return { ...s, bots }
      })
  }

  /**
   * Runs a change to the MCP servers and keeps the list it returns; true when it went through.
   * `predict`, for a change whose outcome is plain (a switch), shows it at once, until the list comes back.
   */
  async changeMcp(f: () => Promise<McpServerView[]>, predict?: (servers: McpServerView[]) => McpServerView[]) {
    const servers = await this.optimistic(
      'mcp',
      () => {
        if (!predict) return
        const was = this.mcpServers
        this.mcpServers = predict($state.snapshot(was) as McpServerView[])
        return () => (this.mcpServers = was)
      },
      f,
      (list) => (this.mcpServers = list),
      () => void this.loadMcp()
    )
    return servers.ok
  }

  /** The card waiting in reply `messageId`, if any. */
  askIn(messageId: string) {
    return this.asks.find((a) => a.messageId === messageId) ?? null
  }

  /** Answers a card; the list comes back by event. False when it had already gone (answered elsewhere, or the reply stopped). */
  async answerAsk(id: string, answer: AskAnswer) {
    const ok = await this.attempt(() => api.asks.answer(id, answer))
    if (ok === false) this.asks = this.asks.filter((a) => a.id !== id)
    return ok === true
  }

  async loadSecrets() {
    const list = await this.attempt(() => api.asks.secrets())
    if (list) this.secrets = list
  }

  async removeSecret(name: string) {
    this.secrets = this.secrets.filter((s) => s.name !== name)
    await this.attempt(() => api.asks.removeSecret(name))
    void this.loadSecrets()
  }

  async loadSkills() {
    const list = await this.attempt(() => api.skills.list())
    if (list) this.skills = list
  }

  /** The actions taken in the recorded part of the open chat so far (its step lines). */
  get recordedActions() {
    const r = this.recording
    const path = this.view?.path
    if (!r || !path || !this.recordingHere) return 0
    const at = r.fromMessageId ? path.findIndex((n) => n.message.id === r.fromMessageId) : -1
    let n = 0
    for (const node of path.slice(at + 1)) if (node.message.role === 'assistant') n += node.message.content.match(/^::step /gm)?.length ?? 0
    return n
  }

  /** Whether the open chat is the one being recorded. */
  get recordingHere() {
    const r = this.recording
    return !!r && (r.sessionId === null ? this.view === null : r.sessionId === this.view?.session.id)
  }

  /** Starts recording in the open chat: what comes after the last message shown. */
  startRecording() {
    const view = this.view
    this.recording = { sessionId: view?.session.id ?? null, fromMessageId: view?.path.at(-1)?.message.id ?? null, startedAt: Date.now() }
  }

  cancelRecording() {
    this.recording = null
  }

  /** Stops recording and drafts a skill from it, for review (nothing is saved yet). */
  async finishRecording() {
    const r = this.recording
    if (!r || this.draftingSkill) return
    const sessionId = r.sessionId ?? this.view?.session.id ?? null
    if (!sessionId) return this.toast('Nothing recorded yet: ask for the task, let it run, then save.')
    this.draftingSkill = true
    try {
      const draft = await this.attempt(() => api.skills.draft({ sessionId, fromMessageId: r.fromMessageId }))
      if (!draft) return
      this.recording = null
      this.skillDraft = draft
    } finally {
      this.draftingSkill = false
    }
  }

  /** A blank skill to write by hand (Settings › Skills). */
  newSkill() {
    this.skillDraft = { name: '', when: '', steps: '', botId: null, sourceSessionId: null }
  }

  editSkill(s: Skill) {
    this.skillDraft = { id: s.id, name: s.name, when: s.when, steps: s.steps, botId: s.botId, sourceSessionId: s.sourceSessionId }
  }

  async saveSkill(draft: SkillDraft) {
    const saved = await this.attempt(() => api.skills.save(draft))
    if (!saved) return false
    this.skillDraft = null
    this.toast(draft.id ? 'Skill updated' : `Saved the skill “${saved.name}”`, 'info')
    await this.loadSkills()
    return true
  }

  async removeSkill(id: string) {
    const at = this.skills.findIndex((s) => s.id === id)
    const removed = at >= 0 ? this.skills.splice(at, 1) : []
    const ok = await this.attempt(() => api.skills.remove(id).then(() => true))
    if (!ok && removed[0]) this.skills.splice(at, 0, removed[0])
  }

  async loadSchedules() {
    const list = await this.attempt(() => api.schedules.list())
    if (list) this.schedules = list
  }

  /** The user cancels a schedule (from the job's bar, or Settings › Scheduled). */
  async cancelSchedule(id: string) {
    // Gone from the lists at once; it comes back if the main process couldn't cancel it.
    const ended = await this.optimistic(
      `schedule:${id}`,
      () => {
        const fromList = this.schedules.findIndex((x) => x.id === id)
        const removed = fromList >= 0 ? this.schedules.splice(fromList, 1).map((item) => ({ item, at: fromList })) : []
        const detail = this.jobDetail
        const fromDetail = detail ? detail.schedules.findIndex((x) => x.id === id) : -1
        const removedDetail = detail && fromDetail >= 0 ? detail.schedules.splice(fromDetail, 1).map((item) => ({ item, at: fromDetail })) : []
        return () => {
          restoreInto(this.schedules, removed)
          if (detail && this.jobDetail === detail) restoreInto(detail.schedules, removedDetail)
        }
      },
      () => api.schedules.cancel(id)
    )
    if (ended.ok) this.toast('Schedule cancelled', 'info')
    await this.loadSchedules()
    if (this.jobDetail) await this.loadJobDetail(this.jobDetail.job.id)
  }

  async loadBots() {
    const bots = await this.attempt(() => api.bots.list())
    if (bots) this.bots = bots
  }

  async updateBot(id: string, patch: BotPatch) {
    // A bot's fields are its patch's: they show at once (its avatar, name and model everywhere).
    const bots = await this.optimistic(
      `bot:${id}`,
      () => {
        const at = this.bots.findIndex((b) => b.id === id)
        const before = this.bots[at]
        if (!before) return
        const was = $state.snapshot(before) as Bot
        this.bots[at] = { ...was, ...patch }
        return () => {
          const now = this.bots.findIndex((b) => b.id === id)
          if (now >= 0) this.bots[now] = was
        }
      },
      () => api.bots.update(id, patch),
      (list) => (this.bots = list),
      () => void this.loadBots()
    )
    return bots.ok
  }

  /** A new worker bot; resolves to it. */
  async createBot(patch: BotPatch = {}) {
    const bots = await this.attempt(() => api.bots.create(patch))
    if (!bots) return null
    this.bots = bots
    return bots.at(-1) ?? null
  }

  async removeBot(id: string) {
    const bots = await this.attempt(() => api.bots.remove(id))
    if (bots) this.bots = bots
    await this.refreshSessions()
  }

  async setPrimary(id: string) {
    const bots = await this.attempt(() => api.bots.setPrimary(id))
    if (bots) this.bots = bots
    await this.refreshSessions()
    if (this.isPrimary) await this.reloadPrimary()
  }

  /** A bot's latest thread of its own (on its newest job), or null when it has none yet. */
  latestThreadOf(botId: string): ListedSession | null {
    return this.sessions.filter((s) => s.kind === 'worker' && s.botId === botId).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null
  }

  private jobsTimer: ReturnType<typeof setTimeout> | undefined
  private schedulesTimer: ReturnType<typeof setTimeout> | undefined
  async refreshJobs() {
    clearTimeout(this.jobsTimer)
    const jobs = await this.attempt(() => api.jobs.list())
    if (jobs) this.jobs = jobs
  }

  /** Opens the primary bot's conversation. */
  async openPrimary() {
    if (this.isPrimary) return void (await this.reloadPrimary())
    await this.navigate(this.primaryId, () => api.jobs.primary())
  }

  /**
   * Opens a chat: the sidebar marks it at once (`opening`), and its messages show when they load.
   * Only the newest open lands: one the user clicked away from before it loaded is dropped.
   */
  private async navigate(id: string | null, load: () => Promise<SessionView>) {
    const ticket = this.nav.take()
    this.opening = id
    const view = await this.attempt(load)
    if (!ticket.current()) return
    this.opening = null
    if (view) this.setView(view)
  }

  private async reloadPrimary() {
    const view = await this.attempt(() => api.jobs.primary())
    if (view && this.isPrimary) this.setView(view)
  }

  /**
   * The primary's own thread on a job it handed itself, where the work is: a job opens there. (A
   * job's shared thread then only holds the task and the report.)
   */
  ownThreadOf(job: Job): ListedSession | null {
    const primary = this.primaryBot
    if (!primary || job.ownerBotId !== primary.id) return null
    return this.sessions.find((s) => s.kind === 'worker' && s.jobId === job.id && s.botId === primary.id) ?? null
  }

  /** Opens a job: its thread, or the primary's own thread on it when it handed the job itself. */
  async openJob(job: Job) {
    const id = this.ownThreadOf(job)?.id ?? job.threadId
    if (id) await this.open(id)
  }

  /** Sets a field of a job on show, and returns what sets it back. */
  private patchJob<K extends keyof Job>(id: string, field: K, value: Job[K]) {
    const job = this.jobs.find((j) => j.id === id)
    if (!job) return
    const was = job[field]
    job[field] = value
    return () => {
      const now = this.jobs.find((j) => j.id === id)
      if (now) now[field] = was
    }
  }

  async setJobStatus(id: string, status: JobStatus) {
    await this.optimistic(
      `job-status:${id}`,
      () => this.patchJob(id, 'status', status),
      () => api.jobs.setStatus(id, status),
      () => void this.refreshJobs(),
      () => void this.refreshJobs()
    )
  }

  /** The open jobs that went quiet and can be finished in one go (shared/settle.ts). */
  get quietJobs() {
    return settleable({
      // A job with an unsent draft stays with the jobs that need the user.
      jobs: this.jobs.filter((j) => !j.threadId || !this.hasDraft(j.threadId)),
      threads: this.sessions,
      scheduled: new Set(this.schedules.flatMap((s) => (s.status === 'active' && s.jobId ? [s.jobId] : []))),
      waitingIn: new Set([...(this.computerWait ? [this.computerWait.sessionId] : []), ...this.asks.map((a) => a.sessionId)]),
      now: this.minute
    })
  }

  /** Finishes these jobs at once, as each row's Mark finished would. */
  async settleJobs(ids: string[]) {
    for (const id of ids) this.patchJob(id, 'status', 'done')
    await this.attempt(() => api.jobs.settle(ids))
    void this.refreshJobs()
  }

  /** Approvals on a job go to the user again: Tomo stops answering them. */
  async stopApproving(id: string) {
    await this.optimistic(
      `job-approver:${id}`,
      () => this.patchJob(id, 'approvesForUser', null),
      () => api.jobs.stopApproving(id),
      () => void this.refreshJobs(),
      () => void this.refreshJobs()
    )
  }

  /** The composer's switch, turned on: Tomo answers this job's approvals by the switch's words. */
  async approveOnJob(id: string) {
    await this.optimistic(
      `job-approver:${id}`,
      () => this.patchJob(id, 'approvesForUser', SWITCH_WORDS),
      () => api.jobs.approve(id, SWITCH_WORDS),
      () => void this.refreshJobs(),
      () => void this.refreshJobs()
    )
  }

  /** The composer's switch, turned on outside a job: Tomo answers approvals everywhere, new jobs and threads too. */
  async approveEverywhere() {
    const primary = this.primaryBot
    if (!primary) return
    await this.optimistic(
      `bot-approver`,
      () => {
        const at = this.bots.findIndex((b) => b.id === primary.id)
        const was = this.bots[at]?.approvesForUser ?? null
        if (at >= 0) this.bots[at]!.approvesForUser = SWITCH_WORDS
        return () => {
          const now = this.bots.findIndex((b) => b.id === primary.id)
          if (now >= 0) this.bots[now]!.approvesForUser = was
        }
      },
      () => api.bots.approve(SWITCH_WORDS),
      (list) => (this.bots = list),
      () => void this.loadBots()
    )
  }

  /** Approvals everywhere go to the user again: Tomo stops answering them on every job and thread. */
  async stopApprovingEverywhere() {
    const primary = this.primaryBot
    if (!primary) return
    await this.optimistic(
      `bot-approver`,
      () => {
        const at = this.bots.findIndex((b) => b.id === primary.id)
        const was = this.bots[at]?.approvesForUser ?? null
        if (at >= 0) this.bots[at]!.approvesForUser = null
        return () => {
          const now = this.bots.findIndex((b) => b.id === primary.id)
          if (now >= 0) this.bots[now]!.approvesForUser = was
        }
      },
      () => api.bots.stopApproving(),
      (list) => (this.bots = list),
      () => void this.loadBots()
    )
  }

  /** Shows a new title on a thread and its job (the sidebar, the open chat), and returns what puts the old one back. */
  private retitle(sessionId: string | null, jobId: string | null, title: string) {
    const session = sessionId ? this.sessions.find((s) => s.id === sessionId) : undefined
    const job = jobId ? this.jobs.find((j) => j.id === jobId) : sessionId ? this.jobByThread.get(sessionId) : undefined
    const threadId = sessionId ?? job?.threadId ?? null
    const open = threadId && this.view?.session.id === threadId ? this.view : null
    const was = { session: session?.title, job: job?.title, open: open?.session.title }
    if (session) session.title = title
    if (job) job.title = title
    if (open) open.session.title = title
    return () => {
      // Only what still shows this title goes back: a title the model set meanwhile stays.
      if (session && session.title === title && was.session !== undefined) session.title = was.session
      if (job && job.title === title && was.job !== undefined) job.title = was.job
      if (open && open.session.title === title && was.open !== undefined) open.session.title = was.open
    }
  }

  async renameJob(id: string, title: string) {
    const threadId = this.jobs.find((j) => j.id === id)?.threadId ?? null
    await this.optimistic(
      `title:${threadId ?? id}`,
      () => this.retitle(threadId, id, title),
      () => api.jobs.rename(id, title),
      () => void this.refreshSessions(),
      () => void this.refreshSessions()
    )
  }

  /**
   * Takes a job and its threads off the list, and returns what puts them back. Nothing is thrown
   * away here: the draft goes once the main process has deleted the job.
   */
  private hideJob(job: Job | undefined, threadId: string | null) {
    const sessionGone = (s: ListedSession) => s.id === threadId || (!!job && s.jobId === job.id)
    const sessions = this.sessions.flatMap((item, at) => (sessionGone(item) ? [{ item, at }] : []))
    const jobs = job ? this.jobs.flatMap((item, at) => (item.id === job.id ? [{ item, at }] : [])) : []
    if (sessions.length) this.sessions = this.sessions.filter((s) => !sessionGone(s))
    if (jobs.length) this.jobs = this.jobs.filter((j) => j.id !== job!.id)
    return () => {
      restoreInto(this.sessions, sessions)
      restoreInto(this.jobs, jobs)
    }
  }

  async removeJob(id: string) {
    const job = this.jobs.find((j) => j.id === id)
    const threadId = job?.threadId ?? null
    const open = !!threadId && this.view?.session.id === threadId
    const done = await this.optimistic(
      `remove:${id}`,
      () => this.hideJob(job, threadId),
      () => api.jobs.remove(id)
    )
    if (!done.ok) return void (await this.refreshSessions())
    if (threadId) this.discardDraft(threadId)
    await this.refreshSessions()
    if (open && this.view?.session.id === threadId) await this.openPrimary()
    else if (this.isPrimary) await this.reloadPrimary()
  }

  toast(text: string, kind: Toast['kind'] = 'error') {
    const id = ++this.toastSeq
    this.toasts.push({ id, kind, text })
    setTimeout(() => this.dismiss(id), kind === 'error' ? 8000 : 3500)
  }

  dismiss(id: number) {
    this.toasts = this.toasts.filter((t) => t.id !== id)
  }

  /** Runs an API call, surfacing failures as a toast. */
  async attempt<A>(f: () => Promise<A>): Promise<A | undefined> {
    try {
      return await f()
    } catch (e) {
      this.toast(describe(e))
      return undefined
    }
  }

  async refreshSessions() {
    clearTimeout(this.sessionsTimer)
    const [list] = await Promise.all([this.attempt(() => api.sessions.list()), this.refreshJobs()])
    if (!list) return
    const now = new Set(list.map((s) => s.id))
    const gone = new Set(this.sessions.flatMap((s) => (now.has(s.id) ? [] : [s.id])))
    this.sessions = list
    if (gone.size > 0) this.prunePanels(gone)
  }

  /** Replies start and end in bursts (a job's bots, a reply and its report): one reload for them all. */
  private sessionsTimer: ReturnType<typeof setTimeout> | undefined
  private refreshSessionsSoon() {
    clearTimeout(this.sessionsTimer)
    this.sessionsTimer = setTimeout(() => void this.refreshSessions(), 150)
  }

  /** The user has seen what is in a thread: it isn't unread any more. */
  markRead(id: string) {
    const s = this.sessions.find((x) => x.id === id)
    if (s) s.state.readAt = Date.now()
    void api.sessions.markRead(id).catch(() => {})
  }

  async loadSettings() {
    const s = await this.attempt(() => api.settings.get())
    if (s) this.settings = s
  }

  /** Keeps the window above other apps (saved, and applied by the main process). */
  async setPinned(on: boolean) {
    await this.optimistic(
      'always-on-top',
      () => {
        const settings = this.settings
        if (!settings) return
        const was = settings.settings.alwaysOnTop
        settings.settings.alwaysOnTop = on
        return () => {
          if (this.settings === settings) settings.settings.alwaysOnTop = was
        }
      },
      () => api.settings.update({ settings: { alwaysOnTop: on } }),
      (view) => (this.settings = view),
      () => void this.loadSettings()
    )
  }

  /** Installs a fresh view and catches up any replies that are still streaming. */
  setView(view: SessionView) {
    if (view.session.kind === 'primary') this.primaryId = view.session.id
    // A recording started on a new chat goes with the chat it became.
    if (this.recording?.sessionId === null && this.view === null) this.recording.sessionId = view.session.id
    // Another chat: its own panel shows, with the artifacts and the browser opened in it; this
    // chat's waits for it to come back.
    this.switchPanel(this.view?.session.id ?? '', view.session.id)
    const kept = this.view?.session.id === view.session.id ? keepUnchanged(this.view.path, this.sent, view.path) : view.path
    this.sent = new Map(view.path.map((n) => [n.message.id, n]))
    this.view = { ...view, path: kept }
    // A job's thread, or a bot's own thread on it: the job bar shows its bots, notes and schedules.
    const jobId = view.session.kind === 'primary' ? null : view.session.jobId
    if (jobId !== this.jobDetail?.job.id) this.jobDetail = null
    if (jobId) void this.loadJobDetail(jobId)
    // An open thread is read: whatever ended in it is in front of the user. The primary's own
    // thread on a job it handed itself stands for the job, so its shared thread is read with it.
    if (view.session.kind !== 'primary') this.markRead(view.session.id)
    const job = view.session.kind === 'worker' && view.session.botId === this.primaryBot?.id ? this.jobs.find((j) => j.id === view.session.jobId) : undefined
    if (job?.threadId && job.threadId !== view.session.id) this.markRead(job.threadId)
    for (const node of view.path) {
      if (node.message.status === 'streaming') void this.backfill(node.message.id)
    }
  }

  async open(sessionId: string) {
    await this.navigate(sessionId, () => api.sessions.get(sessionId))
  }

  /**
   * New topic: the primary's conversation, with a divider after which Tomo starts afresh (nothing
   * before it is resumed). Nothing happens to a conversation that is empty or just divided.
   */
  async newSession() {
    await this.navigate(this.primaryId, () => api.jobs.newTopic())
  }

  async rename(id: string, title: string) {
    await this.optimistic(
      `title:${id}`,
      () => this.retitle(id, null, title),
      () => api.sessions.rename(id, title),
      () => void this.refreshSessions(),
      () => void this.refreshSessions()
    )
  }

  /** The thread an Export log is being written for, so its button waits. */
  exporting = $state<string | null>(null)

  /** Export log: saves the thread's job, transcripts and files as a zip, for the user to send with an issue. */
  async exportLog(id: string) {
    if (this.exporting) return
    this.exporting = id
    try {
      const saved = await this.attempt(() => api.sessions.exportLog(id))
      if (!saved) return
      const left = saved.skipped ? ` ${saved.skipped} ${saved.skipped === 1 ? 'file was' : 'files were'} too big or gone, and left out.` : ''
      this.toast(`Saved the log to ${saved.path}.${left}`, 'info')
    } finally {
      this.exporting = null
    }
  }

  async pin(id: string, pinned: boolean) {
    await this.optimistic(
      `pin:${id}`,
      () => {
        const session = this.sessions.find((s) => s.id === id)
        if (!session) return
        const was = session.pinnedAt
        session.pinnedAt = pinned ? (was ?? Date.now()) : null
        return () => {
          const now = this.sessions.find((s) => s.id === id)
          if (now) now.pinnedAt = was
        }
      },
      () => api.sessions.update(id, { pinned }),
      () => void this.refreshSessions(),
      () => void this.refreshSessions()
    )
  }

  /** Deletes a thread's job (and so the thread). */
  async remove(id: string) {
    const job = this.jobByThread.get(id)
    if (job) return this.removeJob(job.id)
    const done = await this.optimistic(
      `remove:${id}`,
      () => this.hideJob(undefined, id),
      () => api.sessions.remove(id)
    )
    if (!done.ok) return void (await this.refreshSessions())
    this.discardDraft(id)
    await this.refreshSessions()
    if (this.view?.session.id === id) await this.openPrimary()
  }

  async updateSession(patch: SessionPatch) {
    const view = this.view
    // The new chat isn't saved yet; its settings are applied when it is.
    if (!view) {
      this.fresh = { ...this.fresh, ...patch }
      return
    }
    // In the primary's conversation the model is its bot's; its toggles are its own, and go with each message to its job.
    const { model, ...rest } = patch
    if (this.isPrimary && model !== undefined && this.primaryBot) {
      await this.updateBot(this.primaryBot.id, { model })
      if (Object.keys(rest).length === 0) return
      patch = rest
    }
    const id = view.session.id
    const changed = { ...patch }
    delete changed.pinned
    const ok = await this.optimistic(
      `session:${id}`,
      () => {
        // The chat's model and instructions show at once (the picker, the bar).
        const session = this.view?.session
        if (!session || session.id !== id) return
        const was = { model: session.model, systemPrompt: session.systemPrompt }
        Object.assign(session, changed)
        return () => {
          const now = this.view?.session
          if (now?.id === id) Object.assign(now, was)
        }
      },
      () => api.sessions.update(id, patch)
    )
    if (!ok.ok) return
    if (this.isPrimary) await this.reloadPrimary()
    else await this.reloadThread(id)
  }

  /** The thread a message is in: in the primary's conversation, each turn is in its job's. */
  private sessionOf(messageId: string) {
    return this.find(messageId)?.sessionId ?? this.view?.session.id ?? ''
  }

  /**
   * Shows a turn's result. `from` is the chat it was asked in: the user may have opened another
   * meanwhile, and then the result waits for them there (nothing pulls them back).
   */
  private async afterTurn(view: SessionView | undefined, from: string) {
    if (!view) return
    const last = view.path.at(-1)?.message
    if (last?.status === 'streaming') this.liveIds.add(last.id)
    for (const n of view.path) if (n.message.status === 'streaming') this.liveIds.add(n.message.id)
    const here = this.view?.session.id ?? ''
    // An action on a turn of the primary's conversation answers with its thread; the conversation stays open.
    if (this.isPrimary && view.session.kind !== 'primary') await this.reloadPrimary()
    else if (here === from || here === view.session.id) this.setView(view)
    await this.refreshSessions()
  }

  /**
   * Shows a message in its chat the moment it is sent, with the reply starting under it, until the
   * turn lands; returns what takes it back. The composer puts the text back if the send fails.
   */
  private enqueue(sessionId: string, text: string, attachments: Attachment[]) {
    const out: Outgoing = { id: ++this.outSeq, sessionId, text, attachments }
    this.outbox.push(out)
    return () => (this.outbox = this.outbox.filter((o) => o.id !== out.id))
  }

  /** A message to the primary bot, in its own conversation. */
  private async sendToPrimary(text: string, attachments: Attachment[]) {
    const from = this.view?.session.id ?? ''
    const done = this.enqueue(from, text, attachments)
    try {
      const view = await this.attempt(() => api.jobs.send({ text, attachmentIds: attachments.map((a) => a.id) }))
      if (!view) return false
      const reply = view.path.at(-1)?.message
      if (reply?.status === 'streaming') this.liveIds.add(reply.id)
      if (this.isPrimary) this.setView(view)
      await this.refreshSessions()
      return true
    } finally {
      // After the view that holds the real message, so it never blinks out in between.
      done()
    }
  }

  async send(text: string, attachments: Attachment[]) {
    if (this.isPrimary) return this.sendToPrimary(text, attachments)
    let view = this.view
    const from = view?.session.id ?? ''
    // It shows in the chat now; the main process takes it in the meantime.
    const done = this.enqueue(from, text, attachments)
    try {
      // The new chat gets its row now, with whatever was picked for it.
      const created = !view
      if (!view) {
        view = (await this.attempt(() => api.sessions.create())) ?? null
        if (!view) return false
        const fresh = $state.snapshot(this.fresh)
        const id = view.session.id
        if (Object.keys(fresh).length > 0) await this.attempt(() => api.sessions.update(id, fresh))
      }
      const parentId = view.path.at(-1)?.message.id ?? view.session.rootId
      const sessionId = view.session.id
      const result = await this.attempt(() => api.chat.send({ sessionId, parentId, text, attachmentIds: attachments.map((a) => a.id) }))
      if (created) {
        // Don't leave an empty chat behind when the first message didn't go through.
        if (!result) void api.sessions.remove(sessionId).catch(() => {})
        else this.fresh = {}
      }
      await this.afterTurn(result, from)
      return result !== undefined
    } finally {
      done()
    }
  }

  /**
   * Shows a turn's new branch at once: the path up to `index`, then `tail` (the message as edited,
   * a reply starting). Returns what puts the path back, unless something else replaced it meanwhile.
   */
  private branchAt(index: number, tail: Message[]) {
    const view = this.view
    if (!view || index < 0) return
    const was = view.path
    const next: PathNode[] = [...was.slice(0, index), ...tail.map((message) => ({ message, siblingIds: [], siblingIndex: 0 }))]
    view.path = next
    // The path as the view holds it (state wraps what it is given), to tell whether it is still on show.
    const shown = view.path
    return () => {
      if (this.view === view && view.path === shown) view.path = was
    }
  }

  /** A reply starting, until the real one comes back. */
  private replyStandIn(sessionId: string, authorBotId: string | null) {
    return standIn({ id: `stand-in-${++this.standInSeq}`, role: 'assistant', sessionId, status: 'streaming', authorBotId })
  }

  /** The bot answering in the open chat. */
  private get answeringBot() {
    return this.currentBot?.id ?? null
  }

  /** An action on a turn of the open chat: `apply` shows it at once, then the turn's result shows. */
  private async turn(apply: (view: SessionView) => (() => void) | void, call: () => Promise<SessionView>) {
    const view = this.view
    if (!view) return
    const from = view.session.id
    const result = await this.optimistic(`turn:${from}`, () => apply(view), call)
    await this.afterTurn(result.ok ? result.value : undefined, from)
  }

  async edit(messageId: string, text: string, attachmentIds: string[]) {
    const sessionId = this.sessionOf(messageId)
    await this.turn(
      (view) => {
        const index = view.path.findIndex((n) => n.message.id === messageId)
        const old = view.path[index]?.message
        if (!old) return
        const kept = old.attachments.filter((a) => attachmentIds.includes(a.id))
        const edited = standIn({ ...$state.snapshot(old), id: `stand-in-${++this.standInSeq}`, content: text, attachments: kept })
        return this.branchAt(index, [edited, this.replyStandIn(sessionId, this.answeringBot)])
      },
      () => api.chat.edit({ sessionId, messageId, text, attachmentIds })
    )
  }

  async regenerate(assistantId: string) {
    const sessionId = this.sessionOf(assistantId)
    await this.turn(
      (view) => {
        const index = view.path.findIndex((n) => n.message.id === assistantId)
        const old = view.path[index]?.message
        if (!old) return
        return this.branchAt(index, [this.replyStandIn(sessionId, old.authorBotId)])
      },
      () => api.chat.regenerate({ sessionId, assistantId })
    )
  }

  async continueReply(assistantId: string) {
    await this.turn(
      () => {
        // The paused reply picks up at once: it shows as running again.
        const message = this.find(assistantId)
        if (!message || message.status === 'streaming') return
        const was = message.status
        message.status = 'streaming'
        return () => {
          if (message.status === 'streaming') message.status = was
        }
      },
      () => api.chat.continue({ sessionId: this.sessionOf(assistantId), assistantId })
    )
  }

  /**
   * Stops a reply: Stop shows as pressed at once, and the reply ends when the main process says so
   * (its last lines still land). If the stop didn't go through, Stop is back.
   */
  private async stopReply(id: string) {
    await this.optimistic(
      `stop:${id}`,
      () => {
        this.stopping.add(id)
        return () => this.stopping.delete(id)
      },
      () => api.chat.stop(id)
    )
  }

  async stop() {
    const id = this.view?.path.findLast((n) => n.message.status === 'streaming')?.message.id
    if (id) await this.stopReply(id)
  }

  /** The open chat has a reply that the user stopped and that hasn't ended yet. */
  // A getter: a derived over the set can go stale when read outside a component.
  get stoppingHere() {
    return this.view?.path.some((n) => n.message.status === 'streaming' && this.stopping.has(n.message.id)) ?? false
  }

  /** Take over in the browser: the reply driving it stops, wherever it runs. */
  async takeOverBrowser() {
    const id = this.control.by?.messageId
    if (id) await this.stopReply(id)
    else await this.stop()
  }

  /**
   * Answers what computer use waits on: the card goes at once. Nothing on the computer happens
   * until the main process has the answer; if it didn't get there, the card is back.
   */
  private answerWait(id: string, call: () => Promise<unknown>) {
    return this.optimistic(
      `wait:${id}`,
      () => {
        const wait = this.computerWait
        if (!wait || wait.id !== id) return
        this.computerWait = null
        return () => {
          if (this.computerWait === null) this.computerWait = wait
        }
      },
      call
    )
  }

  async approve(id: string, approved: boolean) {
    await this.answerWait(id, () => api.computer.approve(id, approved))
  }

  async teachDone(id: string) {
    await this.answerWait(id, () => api.computer.teachDone(id))
  }

  /** Switches a running computer reply between doing it and showing how. */
  async setComputerMode(messageId: string, mode: ComputerMode) {
    const view = this.view
    if (!view) return
    await this.optimistic(
      `computer-mode:${messageId}`,
      () => {
        const was = this.computerModes.get(messageId)
        this.computerModes.set(messageId, mode)
        return () => {
          if (this.computerModes.get(messageId) !== mode) return
          if (was === undefined) this.computerModes.delete(messageId)
          else this.computerModes.set(messageId, was)
        }
      },
      () => api.computer.setMode(this.sessionOf(messageId), messageId, mode)
    )
  }

  async switchBranch(messageId: string) {
    const view = this.view
    if (!view) return
    const from = view.session.id
    const next = await this.attempt(() => api.chat.switchBranch({ sessionId: this.sessionOf(messageId), messageId }))
    if (next && this.view?.session.id === from) this.setView(next)
  }

  async fork(messageId: string) {
    const view = this.view
    if (!view) return
    const next = await this.attempt(() => api.sessions.fork(this.sessionOf(messageId), messageId))
    if (!next) return
    await this.refreshSessions()
    this.toast('Forked into a new job', 'info')
    // Opens the fork, unless the user went elsewhere meanwhile.
    if (this.view === view) this.setView(next)
  }

  private find(messageId: string): Message | undefined {
    return this.view?.path.find((n) => n.message.id === messageId)?.message
  }

  /**
   * Durable-stream reattach: fetch every persisted line past what this window has.
   * Called after loading a view and whenever a gap shows up in the event sequence.
   */
  async backfill(messageId: string): Promise<void> {
    const inFlight = this.backfilling.get(messageId)
    if (inFlight) {
      // Re-run once the current request lands, so lines persisted after it was sent are not missed.
      await inFlight
      return this.backfill(messageId)
    }
    const run = this.fetchMissing(messageId)
    this.backfilling.set(messageId, run)
    try {
      await run
    } finally {
      this.backfilling.delete(messageId)
    }
  }

  private async fetchMissing(messageId: string) {
    try {
      const message = this.find(messageId)
      if (!message) return
      // A number, not the message: the message is live state that events change meanwhile.
      const from = message.lineCount
      const { lines, status } = await api.chat.linesSince(messageId, from)
      const current = this.find(messageId)
      // A view set meanwhile holds fewer lines than were asked for; its own backfill runs next.
      if (!current || current.lineCount < from) return
      // Events may have advanced the message while the request was in flight.
      const fresh = lines.slice(current.lineCount - from)
      for (const line of fresh) this.appendLine(current, line)
      current.status = status
    } catch {
      // The next event or a reload will retry.
    }
  }

  private appendLine(message: Message, text: string) {
    message.content = message.lineCount === 0 ? text : `${message.content}\n${text}`
    message.lineCount += 1
  }

  async loadMemory() {
    const m = await this.attempt(() => api.memory.get())
    if (m) this.memory = m
  }

  /** Runs a change to memory from Settings and shows the result. */
  async editMemory(f: () => Promise<MemoryView>) {
    const m = await this.attempt(f)
    if (m) this.memory = m
    return m !== undefined
  }

  /** Threads a bot changed, reloaded together a moment later. */
  private touched = new Set<string>()
  private touchTimer: ReturnType<typeof setTimeout> | undefined
  private threadChanged(sessionId: string) {
    this.touched.add(sessionId)
    clearTimeout(this.touchTimer)
    this.touchTimer = setTimeout(() => {
      const ids = [...this.touched]
      this.touched.clear()
      const open = this.view?.session
      if (open?.kind === 'primary') void this.reloadPrimary()
      else if (open && ids.includes(open.id)) void this.reloadThread(open.id)
      if (this.jobDetail) void this.loadJobDetail(this.jobDetail.job.id)
      void this.refreshSessions()
    }, 80)
  }

  /** Reloads the open thread if it is still open, keeping replies that stream in it live. */
  private async reloadThread(id: string) {
    const view = await this.attempt(() => api.sessions.get(id))
    if (!view || this.view?.session.id !== id) return
    for (const n of view.path) if (n.message.status === 'streaming') this.liveIds.add(n.message.id)
    this.setView(view)
  }

  async loadJobDetail(jobId: string | null) {
    if (!jobId) return void (this.jobDetail = null)
    const detail = await this.attempt(() => api.jobs.detail(jobId))
    const open = this.view?.session
    if (detail && open && open.kind !== 'primary' && open.jobId === jobId) this.jobDetail = detail
  }

  private onEvent(e: StreamEvent) {
    if (e.type === 'presence') {
      this.presence = e.presence
      // A reply started or ended somewhere: what runs (Working) and what is new change with it.
      this.refreshSessionsSoon()
      return
    }
    if (e.type === 'thread') {
      this.threadChanged(e.sessionId)
      return
    }
    if (e.type === 'bots') {
      void this.loadBots()
      return
    }
    if (e.type === 'schedules') {
      clearTimeout(this.schedulesTimer)
      this.schedulesTimer = setTimeout(() => {
        void this.loadSchedules()
        if (this.jobDetail) void this.loadJobDetail(this.jobDetail.job.id)
      }, 120)
      return
    }
    if (e.type === 'skills') {
      void this.loadSkills()
      return
    }
    if (e.type === 'asks') {
      this.asks = e.asks
      return
    }
    if (e.type === 'secrets') {
      void this.loadSecrets()
      return
    }
    // A theme or text size Tomo changed: main.ts applies it (the store stays free of the window's media queries, for tests).
    if (e.type === 'appearance') return
    if (e.type === 'settings') {
      void this.loadSettings()
      void this.loadMcp()
      return
    }
    if (e.type === 'jobs') {
      // Summaries and usage land in bursts after each reply: one reload for them all.
      clearTimeout(this.jobsTimer)
      this.jobsTimer = setTimeout(() => void this.refreshJobs(), 120)
      return
    }
    if (e.type === 'memory') {
      if (this.memory) void this.loadMemory()
      const quote = (fact: string) => `“${fact.replace(/\.$/, '')}”`
      if (e.added.length > 0)
        this.toast(`Remembered ${e.added.length === 1 ? quote(e.added[0]!) : `${e.added.length} things about you`}`, 'info')
      else if (e.removed.length > 0)
        this.toast(`Forgot ${e.removed.length === 1 ? quote(e.removed[0]!) : `${e.removed.length} things about you`}`, 'info')
      return
    }
    if (e.type === 'computer') {
      this.computerWait = e.waiting
      return
    }
    if (e.type === 'computerDoing') {
      if (e.doing) this.computerDoing.set(e.messageId, e.doing)
      else this.computerDoing.delete(e.messageId)
      return
    }
    if (e.type === 'computerMode') {
      this.computerModes.set(e.messageId, e.mode)
      return
    }
    if (e.type === 'point') {
      this.pointing = e.active
      for (const a of e.attachments) this.addDraftAttachment(a)
      const [first, second] = e.attachments
      if (first && second) {
        this.pointPairs.set(first.id, second.id)
        this.pointPairs.set(second.id, first.id)
      }
      // A mark's own chips and the composer taking focus say it was added; a toast would sit over
      // the composer's controls meanwhile.
      if (e.error) this.toast(e.error)
      if (e.attachments.length) this.pointAdded++
      return
    }
    if (e.type === 'title') {
      const session = this.sessions.find((s) => s.id === e.sessionId)
      if (session) session.title = e.title
      const job = this.jobByThread.get(e.sessionId)
      if (job) job.title = e.title
      if (this.view?.session.id === e.sessionId) this.view.session.title = e.title
      return
    }
    if (e.type === 'retrying') {
      if (e.attempt > 0) this.retrying.set(e.messageId, e.attempt)
      else this.retrying.delete(e.messageId)
      return
    }
    // Anything streaming in again means the connection is back.
    if ((e.type === 'line' || e.type === 'done') && this.retrying.size > 0) this.retrying.delete(e.messageId)
    const message = this.find(e.messageId)
    if (e.type === 'done') {
      // A reply that ended where the user is looking (its thread, or Tomo's conversation it shows
      // in) is seen; one that ended elsewhere makes its thread unread.
      if (message) this.markRead(message.sessionId)
      this.refreshSessionsSoon()
    }
    if (!message) return
    if (e.type === 'line') {
      if (e.index < message.lineCount) return // already have it
      if (e.index > message.lineCount) return void this.backfill(e.messageId) // missed some
      this.appendLine(message, e.text)
      return
    }
    if (e.type === 'attachment') {
      if (!message.attachments.some((a) => a.id === e.attachment.id)) message.attachments.push(e.attachment)
      return
    }
    const end = () => {
      const m = this.find(e.messageId)
      if (!m) return
      m.status = e.status
      m.error = e.error
      if (e.usage) m.usage = e.usage
      if (e.model) m.model = e.model
      if (e.status === 'error' && e.error) this.toast(e.error)
      this.liveIds.delete(e.messageId)
      this.stopping.delete(e.messageId)
      this.computerDoing.delete(e.messageId)
      this.computerModes.delete(e.messageId)
    }
    // A window that has every line ends the reply at once; otherwise a final backfill picks up
    // anything flushed at the very end first.
    if (e.lines !== undefined && message.lineCount === e.lines && !this.backfilling.has(e.messageId)) end()
    else void this.backfill(e.messageId).then(end)
  }
}

/** Whether two JSON values (what the main process sends) hold the same data. */
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  if (ka.length !== Object.keys(b).length) return false
  return ka.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

/**
 * The new path, with each message the window already shows kept as the same object when the main
 * process sent it as before: a send hands back the whole conversation, and new objects for all of
 * it made every message on screen update again, so each send took longer the longer the chat. A
 * kept message also keeps what events added to it since (streamed lines, its end).
 */
const keepUnchanged = (shown: PathNode[], sent: Map<string, PathNode>, next: PathNode[]): PathNode[] => {
  const byId = new Map(shown.map((n) => [n.message.id, n]))
  return next.map((n) => {
    const was = byId.get(n.message.id)
    return was && same(sent.get(n.message.id), n) ? was : n
  })
}

export const app = new AppState()
