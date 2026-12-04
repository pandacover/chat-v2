// The renderer's store (lib/store.svelte.ts), loaded as the app builds it, with the main process
// replaced by a fake `window.api`: each action shows at once, and is taken back when its call fails.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import './svelteModules'
import type { Bot, Job, ListedSession, Message, PathNode, SessionView } from '../../src/shared/types'
import type { McpServerView } from '../../src/shared/mcp'

type Handler = (...args: any[]) => unknown
/** What each call of the fake main process does, by 'namespace.method'; anything else resolves to undefined. */
const handlers = new Map<string, Handler>()
const calls: string[] = []
const fakeApi = new Proxy(
  {},
  {
    get: (_, ns) =>
      new Proxy(
        {},
        {
          get: (_, fn) => {
            const name = `${String(ns)}.${String(fn)}`
            return (...args: unknown[]) => {
              calls.push(name)
              const h = handlers.get(name)
              return h ? h(...args) : Promise.resolve(undefined)
            }
          }
        }
      )
  }
)

const saved = { window: (globalThis as any).window, localStorage: (globalThis as any).localStorage }
// The store is typed for the renderer (DOM, runes), so the Node typecheck doesn't follow it: it is
// loaded by a path held in a variable, and used untyped here.
const storeModule = '../../src/renderer/src/lib/store.svelte'
let app: Store

/** What these tests use of the store. */
interface Store {
  toasts: { kind: string; text: string }[]
  sessions: ListedSession[]
  jobs: Job[]
  bots: Bot[]
  view: SessionView | null
  outbox: unknown[]
  pending: { text: string }[]
  opening: string | null
  shownId: string | null
  streaming: boolean
  stoppingHere: boolean
  stopping: Set<string>
  retrying: Map<string, number>
  drafts: Map<string, unknown>
  computerWait: unknown
  mcpServers: McpServerView[]
  schedules: { id: string }[]
  settings: any
  chat: { model: string | null }
  primaryBot: Bot | undefined
  setView(view: SessionView): void
  setDraft(key: string, text: string): void
  draftText(key: string): string
  rename(id: string, title: string): Promise<void>
  renameJob(id: string, title: string): Promise<void>
  pin(id: string, on: boolean): Promise<void>
  setJobStatus(id: string, status: Job['status']): Promise<void>
  stopApproving(id: string): Promise<void>
  stopApprovingEverywhere(): Promise<void>
  approve(id: string, approved: boolean): Promise<void>
  setPinned(on: boolean): Promise<void>
  removeJob(id: string): Promise<void>
  cancelSchedule(id: string): Promise<void>
  send(text: string, attachments: unknown[]): Promise<boolean>
  open(id: string): Promise<void>
  regenerate(id: string): Promise<void>
  edit(id: string, text: string, attachmentIds: string[]): Promise<void>
  continueReply(id: string): Promise<void>
  stop(): Promise<void>
  updateBot(id: string, patch: Partial<Bot>): Promise<boolean>
  updateSession(patch: { model?: string }): Promise<void>
  changeMcp(f: () => Promise<McpServerView[]>, predict?: (s: McpServerView[]) => McpServerView[]): Promise<boolean>
  mcpWith(id: string, input: { enabled?: boolean }): (s: McpServerView[]) => McpServerView[]
  mcpWithBot(id: string, botId: string, on: boolean): (s: McpServerView[]) => McpServerView[]
}

beforeAll(async () => {
  const kept = new Map<string, string>()
  ;(globalThis as any).localStorage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) }
  ;(globalThis as any).window = { api: fakeApi }
  ;({ app } = await import(storeModule))
})

afterAll(() => {
  ;(globalThis as any).window = saved.window
  ;(globalThis as any).localStorage = saved.localStorage
})

const deferred = <A = unknown>() => {
  let resolve!: (a: A) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<A>((res, rej) => ((resolve = res), (reject = rej)))
  return { promise, resolve, reject }
}
const tick = () => new Promise((r) => setTimeout(r, 0))
const fails = (message: string) => () => Promise.reject(new Error(message))

const thread = (id: string, over: Partial<ListedSession> = {}): ListedSession => ({
  id,
  title: `Title ${id}`,
  model: null,
  systemPrompt: null,
  rootId: `${id}-root`,
  forkedFromSessionId: null,
  computerMode: 'do',
  pinnedAt: null,
  createdAt: 0,
  updatedAt: 0,
  botId: 'tomo',
  jobId: `job-${id}`,
  kind: 'shared',
  state: { readAt: 0, activityAt: null, streaming: false, lastReply: 'complete', limitPaused: false },
  ...over
})
const job = (id: string, over: Partial<Job> = {}): Job => ({
  id: `job-${id}`,
  title: `Title ${id}`,
  status: 'open',
  ownerBotId: 'tomo',
  parentJobId: null,
  summary: null,
  approvesForUser: null,
  usage: null,
  createdAt: 0,
  updatedAt: 0,
  threadId: id,
  ...over
})
const message = (id: string, role: 'user' | 'assistant', over: Partial<Message> = {}): Message => ({
  id,
  sessionId: 'a',
  parentId: null,
  activeChildId: null,
  role,
  content: `${role} ${id}`,
  status: 'complete',
  lineCount: 1,
  model: null,
  error: null,
  createdAt: 0,
  attachments: [],
  usage: null,
  authorBotId: role === 'assistant' ? 'tomo' : null,
  post: null,
  ...over
})
const node = (m: Message): PathNode => ({ message: m, siblingIds: [m.id], siblingIndex: 0 })
const viewOf = (id: string, path: Message[] = [message('u1', 'user'), message('r1', 'assistant')]): SessionView => {
  const { state: _state, ...session } = thread(id)
  return { session, path: path.map((m) => node({ ...m, sessionId: id })) }
}
const bot = (over: Partial<Bot> = {}): Bot => ({
  id: 'tomo',
  name: 'Tomo',
  avatar: 'mascot',
  instructions: null,
  model: 'gpt-a',
  effort: null,
  modules: [],
  rules: {} as Bot['rules'],
  playbook: null,
  isPrimary: true,
  approvesForUser: null,
  createdAt: 0,
  updatedAt: 0,
  ...over
})

beforeEach(() => {
  handlers.clear()
  calls.length = 0
  app.toasts = []
  app.bots = [bot()]
  app.sessions = [thread('a'), thread('b'), thread('c')]
  app.jobs = [job('a'), job('b'), job('c')]
  app.view = null
  app.outbox = []
  app.opening = null
  app.computerWait = null
  app.mcpServers = []
  app.schedules = []
  app.stopping.clear()
  app.retrying.clear()
  app.drafts.clear()
  app.setView(viewOf('a'))
})

const errors = () => app.toasts.filter((t) => t.kind === 'error').map((t) => t.text)

describe('renaming', () => {
  test('the new title shows on the thread, its job and the open chat before the call ends', async () => {
    const call = deferred()
    handlers.set('sessions.rename', () => call.promise)
    const done = app.rename('a', 'Groceries')
    expect(app.sessions.find((s) => s.id === 'a')!.title).toBe('Groceries')
    expect(app.jobs.find((j) => j.threadId === 'a')!.title).toBe('Groceries')
    expect(app.view!.session.title).toBe('Groceries')
    call.resolve(undefined)
    await done
    expect(app.view!.session.title).toBe('Groceries')
    expect(errors()).toEqual([])
  })

  test('a failed rename puts the old title back and says why', async () => {
    handlers.set('sessions.rename', fails('database is locked'))
    await app.rename('a', 'Groceries')
    expect(app.sessions.find((s) => s.id === 'a')!.title).toBe('Title a')
    expect(app.jobs.find((j) => j.threadId === 'a')!.title).toBe('Title a')
    expect(app.view!.session.title).toBe('Title a')
    expect(errors()).toEqual(['database is locked'])
  })

  test('two renames in a row: the first failing late leaves the second on show, then reloads', async () => {
    const first = deferred()
    const second = deferred()
    const pending = [first, second]
    handlers.set('sessions.rename', () => pending.shift()!.promise)
    handlers.set('sessions.list', async () => [thread('a', { title: 'Second' }), thread('b'), thread('c')])
    const one = app.rename('a', 'First')
    const two = app.rename('a', 'Second')
    second.resolve(undefined)
    await tick()
    first.reject(new Error('timed out'))
    await Promise.all([one, two])
    await tick()
    expect(app.sessions.find((s) => s.id === 'a')!.title).toBe('Second')
    expect(calls.filter((c) => c === 'sessions.list').length).toBeGreaterThan(0)
  })

  test('renaming a job from its id shows at once and rolls back on failure', async () => {
    handlers.set('jobs.rename', fails('nope'))
    const done = app.renameJob('job-b', 'Taxes')
    expect(app.jobs.find((j) => j.id === 'job-b')!.title).toBe('Taxes')
    await done
    expect(app.jobs.find((j) => j.id === 'job-b')!.title).toBe('Title b')
  })
})

describe('pinning, finishing and approvals', () => {
  test('pin shows at once and comes off again when the call fails', async () => {
    const call = deferred()
    handlers.set('sessions.update', () => call.promise)
    const done = app.pin('b', true)
    expect(app.sessions.find((s) => s.id === 'b')!.pinnedAt).toBeNumber()
    call.reject(new Error('read-only'))
    await done
    expect(app.sessions.find((s) => s.id === 'b')!.pinnedAt).toBeNull()
  })

  test('marking a job finished shows at once, and rolls back on failure', async () => {
    const call = deferred()
    handlers.set('jobs.setStatus', () => call.promise)
    const done = app.setJobStatus('job-b', 'done')
    expect(app.jobs.find((j) => j.id === 'job-b')!.status).toBe('done')
    call.reject(new Error('no'))
    await done
    expect(app.jobs.find((j) => j.id === 'job-b')!.status).toBe('open')
  })

  test('"Ask me instead" hides the approver strip at once, and it is back if the call fails', async () => {
    app.jobs.find((j) => j.id === 'job-a')!.approvesForUser = 'approve git pushes'
    const call = deferred()
    handlers.set('jobs.stopApproving', () => call.promise)
    const done = app.stopApproving('job-a')
    expect(app.jobs.find((j) => j.id === 'job-a')!.approvesForUser).toBeNull()
    call.reject(new Error('no'))
    await done
    expect(app.jobs.find((j) => j.id === 'job-a')!.approvesForUser).toBe('approve git pushes')
  })

  test('"Ask me instead" on the standing approval hides it at once, and it is back if the call fails', async () => {
    app.bots[0]!.approvesForUser = 'approve things for me'
    const call = deferred()
    handlers.set('bots.stopApproving', () => call.promise)
    const done = app.stopApprovingEverywhere()
    expect(app.primaryBot!.approvesForUser).toBeNull()
    call.reject(new Error('no'))
    await done
    expect(app.primaryBot!.approvesForUser).toBe('approve things for me')
  })

  test('answering a computer approval hides its card at once; a failed answer brings it back', async () => {
    const wait = { kind: 'approval' as const, id: 'w1', title: 'Click Buy', detail: '', sessionId: 'a', messageId: 'r1' }
    app.computerWait = wait
    const call = deferred()
    handlers.set('computer.approve', () => call.promise)
    const done = app.approve('w1', true)
    expect(app.computerWait).toBeNull()
    call.reject(new Error('the reply ended'))
    await done
    expect(app.computerWait).toEqual(wait)
  })

  test('the window pin flips at once and back on failure', async () => {
    app.settings = { settings: { alwaysOnTop: false } } as any
    const call = deferred()
    handlers.set('settings.update', () => call.promise)
    const done = app.setPinned(true)
    expect(app.settings!.settings.alwaysOnTop).toBe(true)
    call.reject(new Error('no'))
    await done
    expect(app.settings!.settings.alwaysOnTop).toBe(false)
  })
})

describe('deleting', () => {
  test('a job leaves the list at once; its draft is only thrown away once the delete went through', async () => {
    app.setDraft('b', 'half a thought')
    const call = deferred()
    handlers.set('jobs.remove', () => call.promise)
    const done = app.removeJob('job-b')
    expect(app.jobs.map((j) => j.id)).toEqual(['job-a', 'job-c'])
    expect(app.sessions.map((s) => s.id)).toEqual(['a', 'c'])
    expect(app.draftText('b')).toBe('half a thought')
    call.resolve(undefined)
    await done
    expect(app.draftText('b')).toBe('')
  })

  test('a failed delete puts the job back where it was and keeps its draft', async () => {
    app.setDraft('b', 'half a thought')
    handlers.set('jobs.remove', fails('busy'))
    await app.removeJob('job-b')
    expect(app.jobs.map((j) => j.id)).toEqual(['job-a', 'job-b', 'job-c'])
    expect(app.sessions.map((s) => s.id)).toEqual(['a', 'b', 'c'])
    expect(app.draftText('b')).toBe('half a thought')
    expect(calls).not.toContain('attachments.discard')
  })

  test('cancelling a schedule hides it at once and brings it back on failure', async () => {
    app.schedules = [{ id: 's1' } as any, { id: 's2' } as any]
    handlers.set('schedules.cancel', fails('no'))
    handlers.set('schedules.list', async () => undefined)
    const done = app.cancelSchedule('s1')
    expect(app.schedules.map((s) => s.id)).toEqual(['s2'])
    await done
    expect(app.schedules.map((s) => s.id)).toEqual(['s1', 's2'])
  })
})

describe('sending', () => {
  test('a message in a job thread shows at once, with a reply starting, until the turn lands', async () => {
    const call = deferred<SessionView>()
    handlers.set('chat.send', () => call.promise)
    const sent = app.send('Hello there', [])
    expect(app.pending.map((p) => p.text)).toEqual(['Hello there'])
    const landed = viewOf('a', [message('u1', 'user'), message('r1', 'assistant'), message('u2', 'user', { content: 'Hello there' }), message('r2', 'assistant', { status: 'streaming', content: '', lineCount: 0 })])
    call.resolve(landed)
    expect(await sent).toBe(true)
    expect(app.pending).toEqual([])
    expect(app.view!.path.map((n) => n.message.id)).toEqual(['u1', 'r1', 'u2', 'r2'])
  })

  test('a send that fails takes the message off the page and returns false, so the composer gets it back', async () => {
    handlers.set('chat.send', fails('OpenAI key missing'))
    expect(await app.send('Hello there', [])).toBe(false)
    expect(app.pending).toEqual([])
    expect(errors()).toEqual(['OpenAI key missing'])
  })

  test('a message to Tomo shows at once in its conversation', async () => {
    const primary = viewOf('p')
    primary.session.kind = 'primary'
    app.setView(primary)
    const call = deferred<SessionView>()
    handlers.set('jobs.send', () => call.promise)
    const sent = app.send('Plan my week', [])
    expect(app.pending.map((p) => p.text)).toEqual(['Plan my week'])
    call.resolve(primary)
    await sent
    expect(app.pending).toEqual([])
  })

  test('a reply landing after the user opened another chat does not pull them back', async () => {
    const call = deferred<SessionView>()
    handlers.set('chat.send', () => call.promise)
    handlers.set('sessions.get', async (id: string) => viewOf(id))
    const sent = app.send('Hello', [])
    await app.open('b')
    call.resolve(viewOf('a'))
    await sent
    expect(app.view!.session.id).toBe('b')
  })
})

describe('opening chats', () => {
  test('the sidebar marks the chat being opened at once', async () => {
    const call = deferred<SessionView>()
    handlers.set('sessions.get', () => call.promise)
    const opened = app.open('b')
    expect(app.shownId).toBe('b')
    expect(app.view!.session.id).toBe('a')
    call.resolve(viewOf('b'))
    await opened
    expect(app.view!.session.id).toBe('b')
    expect(app.opening).toBeNull()
  })

  test('a slow first open does not win over a quicker second one', async () => {
    const slow = deferred<SessionView>()
    handlers.set('sessions.get', (id: string) => (id === 'b' ? slow.promise : Promise.resolve(viewOf(id))))
    const first = app.open('b')
    await app.open('c')
    slow.resolve(viewOf('b'))
    await first
    expect(app.view!.session.id).toBe('c')
    expect(app.shownId).toBe('c')
  })

  test('a failed open goes back to marking the chat that is open', async () => {
    handlers.set('sessions.get', fails('gone'))
    await app.open('b')
    expect(app.shownId).toBe('a')
  })
})

describe('turns', () => {
  test('regenerate shows a new reply starting at once; failure puts the old reply back', async () => {
    const call = deferred<SessionView>()
    handlers.set('chat.regenerate', () => call.promise)
    const done = app.regenerate('r1')
    const now = app.view!.path.map((n) => n.message)
    expect(now[0]!.id).toBe('u1')
    expect(now[1]!.status).toBe('streaming')
    expect(now[1]!.content).toBe('')
    expect(app.streaming).toBe(true)
    call.reject(new Error('rate limited'))
    await done
    expect(app.view!.path.map((n) => n.message.id)).toEqual(['u1', 'r1'])
    expect(app.streaming).toBe(false)
  })

  test('an edit shows the edited message and a reply starting at once', async () => {
    const call = deferred<SessionView>()
    handlers.set('chat.edit', () => call.promise)
    const done = app.edit('u1', 'Try this instead', [])
    const now = app.view!.path.map((n) => n.message)
    expect(now[0]!.content).toBe('Try this instead')
    expect(now[1]!.status).toBe('streaming')
    call.reject(new Error('no'))
    await done
    expect(app.view!.path.map((n) => n.message.content)).toEqual(['user u1', 'assistant r1'])
  })

  test('continue shows the paused reply running again at once', async () => {
    app.setView(viewOf('a', [message('u1', 'user'), message('r1', 'assistant', { status: 'paused' as Message['status'] })]))
    handlers.set('chat.continue', fails('no'))
    const done = app.continueReply('r1')
    expect(app.view!.path[1]!.message.status).toBe('streaming')
    await done
    expect(app.view!.path[1]!.message.status).toBe('paused')
  })

  test('Stop shows as pressed at once, until the reply ends; a failed stop gives Stop back', async () => {
    app.setView(viewOf('a', [message('u1', 'user'), message('r1', 'assistant', { status: 'streaming' })]))
    const call = deferred()
    handlers.set('chat.stop', () => call.promise)
    const done = app.stop()
    expect(app.stoppingHere).toBe(true)
    call.reject(new Error('no'))
    await done
    expect(app.stoppingHere).toBe(false)
  })
})

describe('settings that show at once', () => {
  test("a bot's change shows at once and rolls back on failure", async () => {
    handlers.set('bots.update', fails('no'))
    const done = app.updateBot('tomo', { name: 'Kit', model: 'gpt-b' })
    expect(app.bots[0]!.name).toBe('Kit')
    expect(app.primaryBot!.model).toBe('gpt-b')
    expect(await done).toBe(false)
    expect(app.bots[0]!.name).toBe('Tomo')
  })

  test("a chat's model shows at once and rolls back on failure", async () => {
    handlers.set('sessions.update', fails('no'))
    const done = app.updateSession({ model: 'gpt-b' })
    expect(app.chat.model).toBe('gpt-b')
    await done
    expect(app.chat.model).toBeNull()
  })

  test('an MCP switch flips at once, and the list from the main process wins', async () => {
    const server = { id: 'm1', enabled: true, bots: 'all' } as McpServerView
    app.mcpServers = [server]
    const call = deferred<McpServerView[]>()
    handlers.set('mcp.update', () => call.promise)
    const done = app.changeMcp(() => (globalThis as any).window.api.mcp.update('m1', { enabled: false }), app.mcpWith('m1', { enabled: false }))
    expect(app.mcpServers[0]!.enabled).toBe(false)
    call.resolve([{ ...server, enabled: false }])
    expect(await done).toBe(true)
    expect(app.mcpServers[0]!.enabled).toBe(false)
  })

  test('a failed MCP switch flips back', async () => {
    app.mcpServers = [{ id: 'm1', enabled: true, bots: 'all' } as McpServerView]
    app.bots = [bot(), bot({ id: 'w', isPrimary: false })]
    handlers.set('mcp.setBot', fails('no'))
    const done = app.changeMcp(() => (globalThis as any).window.api.mcp.setBot('m1', 'w', false), app.mcpWithBot('m1', 'w', false))
    expect(app.mcpServers[0]!.bots).toEqual(['tomo'])
    await done
    expect(app.mcpServers[0]!.bots).toBe('all')
  })
})

describe('reconnecting', () => {
  const event = (e: unknown) => (app as unknown as { onEvent(e: unknown): void }).onEvent(e)

  test('a dropped model call shows as reconnecting, until lines stream in again', () => {
    app.setView(viewOf('a', [message('u1', 'user'), message('r1', 'assistant', { status: 'streaming', content: 'Half', lineCount: 1 })]))
    event({ type: 'retrying', messageId: 'r1', attempt: 2 })
    expect(app.retrying.get('r1')).toBe(2)
    event({ type: 'line', messageId: 'r1', index: 1, text: 'and the rest' })
    expect(app.retrying.has('r1')).toBe(false)
    expect(app.view!.path[1]!.message.content).toBe('Half\nand the rest')
  })

  test('a call that goes through again, or the reply ending, clears it', () => {
    event({ type: 'retrying', messageId: 'r1', attempt: 1 })
    event({ type: 'retrying', messageId: 'r1', attempt: 0 })
    expect(app.retrying.has('r1')).toBe(false)
    event({ type: 'retrying', messageId: 'r1', attempt: 1 })
    event({ type: 'done', messageId: 'r1', status: 'error', error: null, usage: null, model: null })
    expect(app.retrying.has('r1')).toBe(false)
  })
})
