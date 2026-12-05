// Waits that could never end (docs/concurrency.md): each test here hung or wedged a thread before
// its fix. A thread is wedged when a row says `streaming` with no generation behind it (every later
// message is held behind it until a restart), or when a turn is held with nothing left to answer it.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Layer, ManagedRuntime } from 'effect'
import type { StreamEvent } from '../src/shared/types'
import { AppPaths } from '../src/main/services/AppPaths'
import { Attachments } from '../src/main/services/Attachments'
import { Broadcaster, Chat } from '../src/main/services/Chat'
import { Db, type DbApi } from '../src/main/services/Db'
import { Browser } from '../src/main/services/Browser'
import { SettingsStore } from '../src/main/services/SettingsStore'
import { Agent } from '../src/main/agent/driver'
import { ComputerUse, noOverlay } from '../src/main/computer'
import { type Script, fakeQuery } from './fakeQuery'
import { createSdkMcpServer } from '../src/main/agent/runtime'

setDefaultTimeout(20_000)

const dirs: string[] = []
const runtimes: Array<{ dispose: () => Promise<void> }> = []
afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.dispose().catch(() => {})
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

type Run = <A, E>(eff: Effect.Effect<A, E, Chat | Db>) => Promise<A>

export const chatSetup = (
  script: Script,
  opts: {
    /** Called for every event windows get, with a way to run effects (inside the `done` of a reply, say). */
    onEvent?: (e: StreamEvent, run: Run, fork: (eff: Effect.Effect<unknown, unknown, Chat | Db>) => void) => void
    /** Changes the database every service sees (to make a write fail). */
    wrapDb?: (api: DbApi) => DbApi
    /** Overrides for the agent driver's deps. */
    agent?: { moduleEndMs?: number }
  } = {}
) => {
  const dir = mkdtempSync(join(tmpdir(), 'tomo-deadlock-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ titleModel: '', memoryModel: '' }))
  const events: StreamEvent[] = []
  const fake = fakeQuery(script)
  const paths = AppPaths.layer(dir)
  const rawDb = Db.layer(join(dir, 'chat.db'))
  const db = opts.wrapDb
    ? Layer.effect(
        Db,
        Effect.gen(function* () {
          const inner = yield* Db
          return Db.of({
            use: (f) => inner.use((api) => f(opts.wrapDb!(api))),
            require: (what, f) => inner.require(what, (api) => f(opts.wrapDb!(api)))
          })
        })
      ).pipe(Layer.provide(rawDb))
    : rawDb
  const base = Layer.mergeAll(db, SettingsStore.layer({ encrypt: (s) => s, decrypt: (s) => s }).pipe(Layer.provide(paths)), paths)
  const agent = Agent.layer({ query: fake.query, sessionsDir: join(dir, 'sessions'), chatgptToken: async () => 'chatgpt-token', cwd: dir, clientApp: 'tomo/test', ...opts.agent })
  const computer = ComputerUse.layer({ platform: null, overlay: noOverlay, remember: async () => {} })
  const providers = Layer.mergeAll(agent, Attachments.layer, computer).pipe(Layer.provideMerge(base))
  let runtime: ManagedRuntime.ManagedRuntime<Chat | Db, unknown>
  const run: Run = (eff) => runtime.runPromise(eff)
  const fork = (eff: Effect.Effect<unknown, unknown, Chat | Db>) => void runtime.runFork(eff)
  const broadcaster = Broadcaster.of({
    send: (e) => {
      events.push(e)
      opts.onEvent?.(e, run, fork)
    }
  })
  runtime = ManagedRuntime.make(
    Layer.mergeAll(Chat.layer.pipe(Layer.provide(providers), Layer.provide(Layer.succeed(Broadcaster, broadcaster)), Layer.provide(Layer.succeed(Browser, {} as never))), providers)
  ) as never
  runtimes.push(runtime)
  const d = <A>(f: (d: DbApi) => A) => run(Db.use((x) => x.use(f)))
  const until = async (ok: () => boolean | Promise<boolean>, what: string, ms = 5000) => {
    const t0 = Date.now()
    while (!(await ok())) {
      if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`)
      await new Promise((r) => setTimeout(r, 5))
    }
  }
  const newSession = () => d((x) => x.createSession({ title: 'New chat', model: null, systemPrompt: null, forkedFromSessionId: null }))
  const replies = () => fake.calls.filter((c) => c.options.persistSession !== false)
  return { dir, run, fork, d, until, events, newSession, replies, calls: fake.calls, runtime: () => runtime }
}

/** The thread has no reply running and every turn in it is answered: nothing is wedged. */
const settled = (t: ReturnType<typeof chatSetup>, sessionId: string) =>
  t.d((x) => {
    const s = x.getSession(sessionId)!
    const path = x.activePath(s)
    return x.streamingIds(sessionId).length === 0 && path.at(-1)?.message.role === 'assistant'
  })

describe('a reply that ends', () => {
  test('Continue pressed the moment a reply ends still runs (no streaming row left with no fiber)', async () => {
    const gate = Promise.withResolvers<void>()
    let first = ''
    const t = chatSetup(
      async function* (turn) {
        if (turn.call.prompt.some((b) => b.text?.includes('Continue'))) {
          yield* turn.text('the rest')
          yield turn.result()
          return
        }
        yield* turn.text('part one\n')
        await turn.wait(gate.promise)
        yield turn.result()
      },
      {
        // The window's `done` arrives while the old generation is still finishing: Continue right then.
        onEvent: (e, _run, fork) => {
          if (e.type === 'done' && e.messageId === first && e.status === 'stopped') {
            const sessionId = e.messageId
            fork(
              Effect.gen(function* () {
                const sid = yield* (yield* Db).use((x) => x.getMessage(sessionId)!.sessionId)
                yield* Chat.use((c) => c.continue({ sessionId: sid, assistantId: first }))
              }).pipe(Effect.tapCause((c) => Effect.sync(() => console.log('continue failed', c))))
            )
          }
        }
      }
    )
    const session = await t.newSession()
    const view = await t.run(Chat.use((c) => c.send({ sessionId: session.id, parentId: session.rootId, text: 'Write a lot', attachmentIds: [] })))
    first = view.path.at(-1)!.message.id
    await t.until(() => t.replies().length === 1, 'the first reply')
    await t.until(async () => (await t.d((x) => x.getMessage(first)!.content)).includes('part one'), 'the first line')
    await t.run(Chat.use((c) => c.stop(first)))
    // The continuation ran and ended: before the fix the row stayed `streaming` with nothing behind it.
    await t.until(async () => (await t.d((x) => x.getMessage(first)!.status)) === 'complete', 'the continuation to finish').catch(async (e) => {
      console.log('status', await t.d((x) => x.getMessage(first)!.status), 'replies', t.replies().length, t.events.filter((x) => x.type === 'done'))
      throw e
    })
    expect(t.replies().length).toBe(2)
    expect(await settled(t, session.id)).toBe(true)
  })

  test('two Continues at once start the reply once', async () => {
    const gate = Promise.withResolvers<void>()
    const t = chatSetup(async function* (turn) {
      if (turn.call.prompt.some((b) => b.text?.includes('Continue'))) {
        await turn.wait(gate.promise)
        yield* turn.text('the rest')
        yield turn.result()
        return
      }
      yield* turn.text('part one\n')
      yield* turn.apiError('overloaded_error', 'Overloaded')
    })
    const session = await t.newSession()
    const view = await t.run(Chat.use((c) => c.send({ sessionId: session.id, parentId: session.rootId, text: 'Go', attachmentIds: [] })))
    const id = view.path.at(-1)!.message.id
    await t.until(async () => (await t.d((x) => x.getMessage(id)!.status)) === 'error', 'the error')
    const go = () => t.run(Chat.use((c) => c.continue({ sessionId: session.id, assistantId: id })))
    await Promise.all([go(), go(), go()])
    await t.until(() => t.replies().length >= 2, 'the continuation')
    gate.resolve()
    await t.until(async () => (await t.d((x) => x.getMessage(id)!.status)) === 'complete', 'the continuation to finish')
    expect(t.replies().length).toBe(2)
  })

  test('a reply whose end could not be saved in full still tells windows and listeners it ended', async () => {
    let failUsage = false
    const t = chatSetup(
      async function* (turn) {
        yield* turn.text('done')
        yield turn.result({ cost: 0.01 })
      },
      {
        wrapDb: (api) =>
          new Proxy(api, {
            get: (target, key) => {
              if (key === 'setUsage' && failUsage) return () => { throw new Error('disk I/O error') }
              return (target as unknown as Record<string | symbol, unknown>)[key]
            }
          })
      }
    )
    const ended: string[] = []
    await t.run(Chat.use((c) => Effect.sync(() => c.onReplyEnd((e) => void ended.push(e.status)))))
    failUsage = true
    const session = await t.newSession()
    const view = await t.run(Chat.use((c) => c.send({ sessionId: session.id, parentId: session.rootId, text: 'Hi', attachmentIds: [] })))
    const id = view.path.at(-1)!.message.id
    await t.until(() => ended.length === 1, 'the reply-end listeners')
    expect(t.events.some((e) => e.type === 'done' && e.messageId === id)).toBe(true)
    expect(await t.d((x) => x.getMessage(id)!.status)).toBe('complete')
  })

  test('a reply-end listener that throws does not keep the others from hearing', async () => {
    const t = chatSetup(async function* (turn) {
      yield* turn.text('ok')
      yield turn.result()
    })
    const heard: string[] = []
    await t.run(
      Chat.use((c) =>
        Effect.sync(() => {
          c.onReplyEnd(() => {
            throw new Error('a broken listener')
          })
          c.onReplyEnd((e) => void heard.push(e.status))
        })
      )
    )
    const session = await t.newSession()
    await t.run(Chat.use((c) => c.send({ sessionId: session.id, parentId: session.rootId, text: 'Hi', attachmentIds: [] })))
    await t.until(() => heard.length === 1, 'the second listener')
    expect(heard).toEqual(['complete'])
  })
  test('a tool set whose cleanup never returns does not keep its reply from ending', async () => {
    const t = chatSetup(
      async function* (turn) {
        yield* turn.text('ok')
        yield turn.result()
      },
      { agent: { moduleEndMs: 100 } }
    )
    await t.run(
      Chat.use((c) =>
        Effect.sync(() =>
          c.provideTools(() => [
            () => ({
              name: 'stuck',
              instructions: '',
              server: createSdkMcpServer({ name: 'stuck', version: '1', tools: [] }),
              // A page that never answers its release, say.
              end: () => new Promise<void>(() => {})
            })
          ])
        )
      )
    )
    const session = await t.newSession()
    const view = await t.run(Chat.use((c) => c.send({ sessionId: session.id, parentId: session.rootId, text: 'Hi', attachmentIds: [] })))
    const id = view.path.at(-1)!.message.id
    await t.until(async () => (await t.d((x) => x.getMessage(id)!.status)) === 'complete', 'the reply to end', 3000)
  })
})

describe('held turns', () => {
  test('cancelling a usage pause answers what was held behind it and tells whoever waits', async () => {
    const gate = Promise.withResolvers<void>()
    const t = chatSetup(async function* (turn) {
      if (turn.call.prompt.some((b) => b.text?.includes('Second'))) {
        yield* turn.text('answered')
        yield turn.result()
        return
      }
      yield* turn.text('working\n')
      await turn.wait(gate.promise)
      yield turn.result()
    })
    const ended: string[] = []
    await t.run(Chat.use((c) => Effect.sync(() => c.onReplyEnd((e) => void ended.push(e.status)))))
    const session = await t.newSession()
    const view = await t.run(Chat.use((c) => c.send({ sessionId: session.id, parentId: session.rootId, text: 'First', attachmentIds: [] })))
    const id = view.path.at(-1)!.message.id
    await t.until(() => t.replies().length === 1, 'the first reply')
    // Held while the first reply runs.
    await t.run(Chat.use((c) => c.send({ sessionId: session.id, parentId: id, text: 'Second', attachmentIds: [] })))
    // The reply stops as a usage pause leaves it: stopped, with nothing drained after it.
    await t.run(Chat.use((c) => c.stop(id)))
    await t.until(() => ended.length === 1, 'the stop')
    expect(await settled(t, session.id)).toBe(false)
    await t.run(Chat.use((c) => c.pauseCancelled(id)))
    expect(ended).toEqual(['stopped', 'stopped'])
    await t.until(() => settled(t, session.id), 'the held turn answered')
    expect(t.replies().length).toBe(2)
  })
})

describe('SQLite across processes', () => {
  test('a write waits for another process to let go of chat.db instead of failing at once', async () => {
    const { makeDb } = await import('../src/main/services/Db')
    const dir = mkdtempSync(join(tmpdir(), 'tomo-busy-'))
    dirs.push(dir)
    const file = join(dir, 'chat.db')
    const db = makeDb(file)
    // Another process takes the write lock and holds it for 400 ms (a second copy of the app, say).
    const holder = Bun.spawn(
      [
        process.execPath,
        '-e',
        `const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(${JSON.stringify(file)}); d.exec('begin immediate'); d.exec("insert into sessions (id, title, root_id, created_at, updated_at) values ('x', 'x', 'r', 0, 0)"); console.log('held'); setTimeout(() => { d.exec('rollback'); d.close() }, 400)`
      ],
      { stdout: 'pipe' }
    )
    const reader = holder.stdout.getReader()
    let out = ''
    while (!out.includes('held')) {
      const { value, done } = await reader.read()
      if (done) break
      out += new TextDecoder().decode(value)
    }
    const t0 = Date.now()
    // Before the fix this threw "database is locked" at once.
    const s = db.createSession({ title: 'Mine', model: null, systemPrompt: null, forkedFromSessionId: null })
    expect(s.title).toBe('Mine')
    expect(Date.now() - t0).toBeGreaterThan(100)
    await holder.exited
    db.close()
  })

  test('a transaction that fails leaves none open, so later writes still commit', async () => {
    const { makeDb } = await import('../src/main/services/Db')
    const dir = mkdtempSync(join(tmpdir(), 'tomo-tx-'))
    dirs.push(dir)
    const file = join(dir, 'chat.db')
    const db = makeDb(file)
    expect(() => db.createSession({ title: null as never, model: null, systemPrompt: null, forkedFromSessionId: null })).toThrow()
    db.createSession({ title: 'After', model: null, systemPrompt: null, forkedFromSessionId: null })
    db.close()
    // Read from a fresh connection: it was committed, not left in an open transaction.
    const again = makeDb(file)
    expect(again.listSessions().some((x) => x.title === 'After')).toBe(true)
    again.close()
  })
})

describe('child processes', () => {
  test("reading the login shell's PATH ends even when the profile leaves a process holding its output", async () => {
    if (process.platform === 'win32') return
    const { readLoginPath } = await import('../src/main/agent/mcp')
    const dir = mkdtempSync(join(tmpdir(), 'tomo-shell-'))
    dirs.push(dir)
    // A "shell" whose profile starts a daemon that inherits stdout, then runs the command and exits.
    const shell = join(dir, 'fake-shell')
    writeFileSync(shell, '#!/bin/sh\nsleep 5 &\nexec /bin/sh -c "$2"\n', { mode: 0o755 })
    const before = process.env.SHELL
    process.env.SHELL = shell
    try {
      const t0 = Date.now()
      const path = await Promise.race([readLoginPath(3000), new Promise<string>((r) => setTimeout(() => r('hung'), 2500))])
      // Before the fix it waited for the daemon to exit ('close' needs every holder of the pipe).
      expect(path).not.toBe('hung')
      expect(path).toBe(process.env.PATH ?? null)
      expect(Date.now() - t0).toBeLessThan(2000)
    } finally {
      process.env.SHELL = before
    }
  })
})

describe('computer use waits', () => {
  test("a window listener that throws doesn't strand another chat's approval queued behind the first", async () => {
    const { makeInteraction } = await import('../src/main/computer/interaction')
    const ix = makeInteraction({ spotlight: () => {}, notActing: () => {} })
    ix.subscribe(() => {
      throw new Error('a window that went away')
    })
    const first = Effect.runPromise(ix.requestApproval({ sessionId: 's1', messageId: 'm1' }, 'Click Buy?', ''))
    await new Promise((r) => setTimeout(r, 5))
    const second = Effect.runPromise(ix.requestApproval({ sessionId: 's2', messageId: 'm2' }, 'Open Mail?', ''))
    await new Promise((r) => setTimeout(r, 5))
    const id = ix.current()!.id
    await Effect.runPromise(ix.resolveApproval(id, true))
    expect(await first).toBe(true)
    // The second chat's approval now shows; before the fix it never woke up.
    await new Promise((r) => setTimeout(r, 20))
    const now = ix.current()
    expect(now?.kind === 'approval' && now.title).toBe('Open Mail?')
    await Effect.runPromise(ix.resolveApproval(now!.id, false))
    expect(await second).toBe(false)
  })
})

describe('the Windows control host', () => {
  test('a host that never says it is ready fails its calls and is restarted, instead of holding them for good', async () => {
    const { makeHostChannel, HostTimeout } = await import('../src/main/computer/platform/windows')
    const restarted: string[] = []
    const ch = makeHostChannel(() => {}, { readyTimeoutMs: 50, onTimeout: (m) => void restarted.push(m) })
    const result = await Promise.race([
      ch.call('click', { x: 1, y: 1 }).then(
        () => 'answered',
        (e: unknown) => e
      ),
      new Promise((r) => setTimeout(() => r('hung'), 1000))
    ])
    expect(result).toBeInstanceOf(HostTimeout)
    expect(restarted).toEqual(['start'])
  })
})

describe('desktop tools that ignore their timeout', () => {
  // A tool that ignores SIGTERM and leaves a child holding its output pipe. Before the fix, Linux
  // only sent SIGTERM and both platforms settled only on 'close', so the call held the reply.
  const stubborn = (dir: string, name: string) => {
    const f = join(dir, name)
    writeFileSync(f, "#!/bin/sh\nsleep 3 &\ntrap '' TERM\nsleep 3\n", { mode: 0o755 })
    return f
  }

  test('Linux: a stuck tool is killed and the call ends', async () => {
    if (process.platform === 'win32') return
    const { makeLinuxPlatform } = await import('../src/main/computer/platform/linux')
    const dir = mkdtempSync(join(tmpdir(), 'tomo-xdotool-'))
    dirs.push(dir)
    stubborn(dir, 'xdotool')
    const before = process.env.PATH
    process.env.PATH = `${dir}:${before}`
    try {
      const linux = makeLinuxPlatform({ ownerPid: process.pid, timeoutMs: 100, killGraceMs: 100 })
      const t0 = Date.now()
      const result = await Promise.race([
        linux.cursor().then(
          () => 'answered',
          (e: unknown) => (e as Error).message
        ),
        new Promise((r) => setTimeout(() => r('hung'), 2000))
      ])
      expect(result).toBe('xdotool timed out')
      expect(Date.now() - t0).toBeLessThan(1500)
    } finally {
      process.env.PATH = before
    }
  })

  test('macOS: a killed tool whose child holds the pipe still ends the call', async () => {
    if (process.platform === 'win32') return
    const { runMacTool } = await import('../src/main/computer/platform/macos')
    const dir = mkdtempSync(join(tmpdir(), 'tomo-osascript-'))
    dirs.push(dir)
    const tool = stubborn(dir, 'osascript')
    const t0 = Date.now()
    const result = await Promise.race([
      runMacTool(tool, [], undefined, 100).then(
        () => 'answered',
        (e: unknown) => (e as Error).message
      ),
      new Promise((r) => setTimeout(() => r('hung'), 2800))
    ])
    expect(String(result)).toContain("didn't finish within")
    expect(Date.now() - t0).toBeLessThan(2600)
  })
})

describe('the browser panel', () => {
  // A page stuck in a loop (or behind a dialog) never answers a script or a debugger command.
  const frozenPage = () =>
    ({
      getType: () => 'webview',
      isDestroyed: () => false,
      isLoading: () => false,
      isWaitingForResponse: () => false,
      once: () => {},
      mainFrame: { executeJavaScript: () => new Promise(() => {}) },
      capturePage: () => new Promise(() => {}),
      debugger: { on: () => {}, isAttached: () => true, attach: () => {}, sendCommand: () => new Promise(() => {}) }
    }) as unknown as import('electron').WebContents

  const browserOn = async (wc: import('electron').WebContents) => {
    const rt = ManagedRuntime.make(Browser.layer(() => {}, () => wc, { scriptMs: 50, evaluateMs: 80, commandMs: 50 }))
    runtimes.push(rt)
    const b = await rt.runPromise(Effect.gen(function* () { return yield* Browser }))
    await rt.runPromise(b.attach(1))
    return { rt, b }
  }

  const outcome = <A>(p: Promise<A>, ms = 1500) =>
    Promise.race([p.then(() => 'answered', (e: unknown) => `failed: ${String((e as Error)?.message ?? e)}`), new Promise((r) => setTimeout(() => r('hung'), ms))])

  test("the assistant's page code on a frozen page fails instead of holding the reply", async () => {
    const { rt, b } = await browserOn(frozenPage())
    const r = await outcome(rt.runPromise(b.evaluate('return 1')))
    expect(String(r)).toContain('took longer than')
  })

  test('scrolling and screenshots on a frozen page fail instead of holding the reply', async () => {
    const { rt, b } = await browserOn(frozenPage())
    expect(String(await outcome(rt.runPromise(b.scroll(300))))).toContain('took longer than')
    expect(String(await outcome(rt.runPromise(b.screenshot())))).toContain('took longer than')
  })
})

describe('stress', () => {
  test('many chats at once: sends, held turns, tool calls, stops and continues all end, and nothing is left streaming', async () => {
    // Seeded, so a failure replays the same way.
    let seed = Number(process.env.TOMO_STRESS_SEED ?? 7)
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
    const SESSIONS = Number(process.env.TOMO_STRESS_SESSIONS ?? 6)
    const OPS = Number(process.env.TOMO_STRESS_OPS ?? 40)
    const t = chatSetup(async function* (turn) {
      const r = rand()
      yield* turn.text('working ')
      if (r < 0.4) yield* turn.tool('mcp__busy__wait', { ms: Math.floor(rand() * 10) })
      await turn.wait(sleep(Math.floor(rand() * 15)))
      if (r > 0.85) {
        yield* turn.apiError('overloaded_error', 'Overloaded')
        return
      }
      yield* turn.text('done')
      yield turn.result()
    })
    let tools = 0
    const { tool } = await import('../src/main/agent/runtime')
    const { z } = await import('zod')
    const wait = tool(
      'wait',
      'Waits a little.',
      { ms: z.number() },
      async (a) => {
        tools++
        await sleep(a.ms)
        return { content: [{ type: 'text' as const, text: 'waited' }] }
      },
      { annotations: { readOnlyHint: true } }
    )
    await t.run(Chat.use((c) => Effect.sync(() => c.provideTools(() => [() => ({ name: 'busy', instructions: '', server: createSdkMcpServer({ name: 'busy', version: '1', tools: [wait] }) })]))))
    let ended = 0
    await t.run(Chat.use((c) => Effect.sync(() => c.onReplyEnd(() => void ended++))))
    const primary = await t.d((x) => x.primaryBot().id)
    const sessions = await Promise.all(Array.from({ length: SESSIONS }, () => t.newSession()))

    // A row that streams with no reply running behind it, for longer than a reply takes to start, is wedged.
    const wedged = new Set<string>()
    const seen = new Map<string, number>()
    let watching = true
    const watcher = (async () => {
      while (watching) {
        const running = new Set(await t.run(Chat.use((c) => Effect.sync(() => c.running().map((r) => r.messageId)))))
        for (const s of sessions)
          for (const id of await t.d((x) => x.streamingIds(s.id))) {
            if (running.has(id)) seen.delete(id)
            else if (!seen.has(id)) seen.set(id, Date.now())
            else if (Date.now() - seen.get(id)! > 1500) wedged.add(id)
          }
        await sleep(20)
      }
    })()

    const counts = { send: 0, queue: 0, stop: 0, continue: 0, refused: 0 }
    const chat = <A, E>(f: (c: Chat['Service']) => Effect.Effect<A, E>) => t.run(Chat.use(f)).catch(() => void counts.refused++)
    const t0 = Date.now()
    await Promise.all(
      sessions.map(async (s) => {
        for (let i = 0; i < OPS; i++) {
          const view = await t.run(Chat.use((c) => c.view(s.id)))
          const last = view.path.at(-1)?.message ?? { id: s.rootId, role: 'system', status: 'complete' }
          const r = rand()
          if (r < 0.45) {
            counts.send++
            await chat((c) => c.send({ sessionId: s.id, parentId: last.id, text: `message ${i}`, attachmentIds: [] }))
          } else if (r < 0.6) {
            counts.queue++
            await chat((c) => c.queue({ sessionId: s.id, text: `note ${i}`, from: primary }))
          } else if (r < 0.7) {
            counts.stop++
            if (last.role === 'assistant') await chat((c) => c.stop(last.id))
          } else if (r < 0.8 && last.role === 'assistant') {
            // Stop and press Continue right away, twice: the window does this when a user double-clicks.
            counts.stop++
            counts.continue += 2
            const go = () => chat((c) => c.continue({ sessionId: s.id, assistantId: last.id }))
            await Promise.all([chat((c) => c.stop(last.id)), go(), sleep(1).then(go)])
          } else if (last.role === 'assistant' && (last.status === 'error' || last.status === 'stopped')) {
            counts.continue++
            await chat((c) => c.continue({ sessionId: s.id, assistantId: last.id }))
          }
          await sleep(Math.floor(rand() * 8))
        }
      })
    )
    // A stopped reply leaves what was held for later (startup or the next reply drains it): drain now.
    for (const s of sessions) {
      await t.until(async () => (await t.d((x) => x.streamingIds(s.id))).length === 0, `${s.id} to stop streaming`, 10_000)
      await chat((c) => c.drain(s.id))
      await t.until(() => settled(t, s.id), `${s.id} to settle`, 10_000)
    }
    watching = false
    await watcher
    const replies = t.replies().length
    console.log(`stress: ${SESSIONS} chats, ${SESSIONS * OPS} actions ${JSON.stringify(counts)}, ${replies} replies, ${tools} tool calls, ${ended} ended, ${Date.now() - t0} ms`)
    expect([...wedged]).toEqual([])
    expect(tools).toBeGreaterThan(0)
    // Every reply that started ended (a reply-end fires once per run).
    await t.until(() => ended >= replies, 'every reply to end')
    expect(await t.run(Chat.use((c) => Effect.sync(() => c.running().length)))).toBe(0)
  }, 60_000)
})
