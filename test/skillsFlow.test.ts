// Skills end to end (services/Skills.ts over Chat, Jobs and Team, on a fake model): the user records
// in Tomo's chat while Tomo hands a task to a bot, saves the draft, and a later, similar task reaches
// the working bot with the skill named in its turn and the skills tools in its reply.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Layer, ManagedRuntime } from 'effect'
import { AppPaths } from '../src/main/services/AppPaths'
import { Attachments } from '../src/main/services/Attachments'
import { Broadcaster, Chat } from '../src/main/services/Chat'
import { Db } from '../src/main/services/Db'
import { Jobs } from '../src/main/services/Jobs'
import { SettingsStore } from '../src/main/services/SettingsStore'
import { Skills } from '../src/main/services/Skills'
import { Team } from '../src/main/services/Team'
import { Agent } from '../src/main/agent/driver'
import { ComputerUse, noOverlay } from '../src/main/computer'
import { Browser } from '../src/main/services/Browser'
import { type Call, type Script, fakeQuery } from './fakeQuery'

setDefaultTimeout(30_000)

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

const isAsk = (c: Call) => c.options.persistSession === false
const systemOf = (c: Call) => JSON.stringify(c.options.systemPrompt ?? '')
const botOf = (c: Call) => /You are (\w+), one of the user's bots/.exec(systemOf(c))?.[1] ?? 'Tomo'
const promptText = (c: Call) => c.prompt.map((p) => p.text ?? '').join('\n')
const asked = (c: Call) => {
  const last = c.prompt.at(-1)?.text ?? ''
  return /<from_bot [^>]*>\n([\s\S]*)\n<\/from_bot>/.exec(last)?.[1] ?? last
}

const DRAFT = JSON.stringify({ name: 'Book a meeting room', when: 'When asked to book a meeting room', steps: '1. Open the calendar\n2. Book <room>' })

const script: Script = async function* (t) {
  if (isAsk(t.call)) {
    yield* t.text(systemOf(t.call).includes('reusable skill') ? DRAFT : 'Named')
    yield t.result()
    return
  }
  const who = botOf(t.call)
  const said = asked(t.call).trim()
  const m = /^start (\w+) \| ([\s\S]+)$/.exec(said)
  if (m) {
    yield* t.tool('mcp__team__start_job', { bot: m[1], task: m[2], title: 'Rooms' })
    yield* t.text(`${who} handed it on`)
  } else yield* t.text(`${who} booked it in the calendar`)
  yield t.result()
}

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'tomo-skills-flow-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ titleModel: '', memoryModel: '' }))
  const fake = fakeQuery(script)
  const paths = AppPaths.layer(dir)
  const base = Layer.mergeAll(Db.layer(join(dir, 'chat.db')), SettingsStore.layer({ encrypt: (s) => s, decrypt: (s) => s }).pipe(Layer.provide(paths)), paths)
  const agent = Agent.layer({ query: fake.query, sessionsDir: join(dir, 'sessions'), chatgptToken: async () => 'chatgpt-token', cwd: dir, clientApp: 'tomo/test' })
  const computer = ComputerUse.layer({ platform: null, overlay: noOverlay, remember: async () => {} })
  const providers = Layer.mergeAll(agent, Attachments.layer, computer).pipe(Layer.provideMerge(base))
  const broadcaster = Layer.succeed(Broadcaster, Broadcaster.of({ send: () => {} }))
  const browser = Layer.succeed(Browser, {} as never)
  const chat = Chat.layer.pipe(Layer.provide(providers), Layer.provide(broadcaster), Layer.provide(browser))
  const jobs = Jobs.layer.pipe(Layer.provideMerge(chat), Layer.provide(providers), Layer.provide(broadcaster))
  const team = Team.layer.pipe(Layer.provide(Layer.mergeAll(chat, providers)), Layer.provide(broadcaster))
  const skills = Skills.layer.pipe(Layer.provide(Layer.mergeAll(chat, providers)), Layer.provide(broadcaster))
  const runtime = ManagedRuntime.make(Layer.mergeAll(jobs, team, skills, providers))
  runtimes.push(runtime)
  const run = <A, E>(eff: Effect.Effect<A, E, Jobs | Chat | Db | Team | Skills>) => runtime.runPromise(eff)
  const d = <A>(f: (d: Parameters<Parameters<Db['Service']['use']>[0]>[0]) => A) => run(Db.use((db) => db.use(f)))
  const until = async (ok: () => boolean | Promise<boolean>, what: string, ms = 8000) => {
    const t0 = Date.now()
    while (!(await ok())) {
      if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`)
      await new Promise((r) => setTimeout(r, 5))
    }
  }
  const idle = () => d((x) => [x.primarySession(), ...x.listSessions()].every((s) => x.streamingIds(s.id).length === 0))
  const replies = () => fake.calls.filter((c) => !isAsk(c))
  const byGrower = () => replies().filter((c) => botOf(c) === 'Grower')
  /** Tomo hands Grower `task`, and everything goes quiet after Grower's reply. */
  const handOff = async (task: string) => {
    const before = byGrower().length
    await run(Jobs.use((j) => j.send({ text: `start Grower | ${task}`, attachmentIds: [] })))
    await until(async () => byGrower().length > before && (await idle()), 'Grower to reply')
    return byGrower().at(-1)!
  }
  return { run, d, fake, handOff }
}

test('recorded in Tomo’s chat, drafted from the job it handed off, followed by the bot on a similar task', async () => {
  const t = setup()
  await t.run(Team.use((x) => x.createBot({ name: 'Grower' })))
  const primary = await t.d((x) => x.primarySession())
  // Record from here: the last message Tomo's chat shows (none yet).
  const from = (await t.d((x) => x.primaryPath(primary.id))).at(-1)?.message.id ?? null

  await t.handOff('book the big meeting room for friday')
  const draft = await t.run(Skills.use((s) => s.draft({ sessionId: primary.id, fromMessageId: from })))
  // The draft call read what Grower did in the job's thread, not only Tomo's hand-off.
  const draftCall = t.fake.calls.find((c) => isAsk(c) && systemOf(c).includes('reusable skill'))!
  expect(promptText(draftCall)).toContain('Grower booked it in the calendar')
  expect(promptText(draftCall)).toContain('What was done on the job')
  // Recorded with Tomo: for every bot, so Grower may use it.
  expect(draft).toMatchObject({ name: 'Book a meeting room', botId: null, sourceSessionId: primary.id })

  const before = await t.handOff('book a meeting room for monday')
  expect(promptText(before)).not.toContain('Skills the user recorded')
  expect(Object.keys(before.options.mcpServers ?? {})).not.toContain('skills')

  await t.run(Skills.use((s) => s.save(draft)))
  const after = await t.handOff('please book the meeting room for tuesday')
  // The task came from Tomo (a bot), and still gets the note, and Grower gets the tools.
  expect(promptText(after)).toContain('Skills the user recorded that may fit this task')
  expect(promptText(after)).toContain('- Book a meeting room: When asked to book a meeting room')
  expect(Object.keys(after.options.mcpServers ?? {})).toContain('skills')
  expect(systemOf(after)).toContain('mcp__skills__find_skill')
})
