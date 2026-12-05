// Schedules (scheduler.ts, services/schedulesDb.ts, services/Scheduler.ts, agent/schedule.ts): the
// due-time arithmetic (cron and intervals, ends, catch-up), what is kept in chat.db, and the tools
// and the timer end to end against a fake Claude Code: a bot waking itself, limits, cancelling, a
// finished job ending its schedules, runs missed while the app was closed caught up once, and a
// schedule that opens a new job on each run.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Layer, ManagedRuntime } from 'effect'
import type { BotPatch } from '../src/shared/types'
import { MAX_ACTIVE_PER_BOT, MIN_INTERVAL_MS, nextRunText, ruleText } from '../src/shared/schedules'
import { afterRun, cronMinGap, cronNext, parseCron, planSchedule, readTime } from '../src/main/scheduler'
import { AppPaths } from '../src/main/services/AppPaths'
import { Attachments } from '../src/main/services/Attachments'
import { Broadcaster, Chat } from '../src/main/services/Chat'
import { Db, makeDb } from '../src/main/services/Db'
import { Jobs } from '../src/main/services/Jobs'
import { Scheduler } from '../src/main/services/Scheduler'
import { SettingsStore } from '../src/main/services/SettingsStore'
import { Team } from '../src/main/services/Team'
import { Agent } from '../src/main/agent/driver'
import { ComputerUse, noOverlay } from '../src/main/computer'
import { Browser } from '../src/main/services/Browser'
import { type Call, type Script, fakeQuery } from './fakeQuery'

setDefaultTimeout(30_000)

const MIN = 60_000
const HOUR = 60 * MIN
/** A local time, as cron reads it. */
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime()
const cron = (expr: string) => {
  const c = parseCron(expr)
  if ('error' in c) throw new Error(c.error)
  return c
}

describe('cron rules', () => {
  test('read five fields, ranges, lists, steps, names and macros; refuse what is wrong', () => {
    expect([...cron('*/15 * * * *').minutes]).toEqual([0, 15, 30, 45])
    expect([...cron('0 9-11 * * *').hours]).toEqual([9, 10, 11])
    expect([...cron('5/20 * * * *').minutes]).toEqual([5, 25, 45])
    expect([...cron('0 0 * jan,mar MON-wed').months]).toEqual([1, 3])
    expect([...cron('0 0 * * 7').weekdays]).toEqual([0])
    expect([...cron('@daily').hours]).toEqual([0])
    for (const bad of ['* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '*/0 * * * *', '5-1 * * * *', 'x * * * *', '1-2-3 * * * *'])
      expect(parseCron(bad)).toHaveProperty('error')
  })

  test('next run: the first matching minute after a time, in local time', () => {
    // Friday 2026-12-04 10:00: weekdays at 9:00 next run Monday.
    expect(cronNext(cron('0 9 * * 1-5'), at(2026, 12, 4, 10))).toBe(at(2026, 12, 7, 9))
    // Strictly after: at 9:00 exactly, the next is the following day's.
    expect(cronNext(cron('0 9 * * *'), at(2026, 12, 4, 9))).toBe(at(2026, 12, 5, 9))
    expect(cronNext(cron('*/15 * * * *'), at(2026, 12, 4, 10, 7))).toBe(at(2026, 12, 4, 10, 15))
    // Across a year.
    expect(cronNext(cron('30 8 1 1 *'), at(2026, 12, 4))).toBe(at(2027, 1, 1, 8, 30))
    // Day of month and day of week both given: either one (the 13th, or a Friday).
    expect(cronNext(cron('0 0 13 * 5'), at(2026, 12, 1))).toBe(at(2026, 12, 4))
    expect(cronNext(cron('0 0 13 * 5'), at(2026, 12, 11, 1))).toBe(at(2026, 12, 13))
    // Only the day of week: the day of month doesn't hold it back.
    expect(cronNext(cron('0 12 * * 0'), at(2026, 12, 1))).toBe(at(2026, 12, 6, 12))
    // Never: 31 February.
    expect(cronNext(cron('0 0 31 2 *'), at(2026, 12, 1))).toBeNull()
    expect(cronMinGap(cron('0,2 * * * *'), at(2026, 12, 1))).toBe(2 * MIN)
    expect(cronMinGap(cron('0 */2 * * *'), at(2026, 12, 1))).toBe(2 * HOUR)
  })
})

describe('planning a schedule', () => {
  const now = at(2026, 12, 1, 12)
  test('once, at a time or after a delay; at least five minutes ahead', () => {
    expect(planSchedule({ at: now + 10 * MIN }, now)).toEqual({ rule: { kind: 'once', at: now + 10 * MIN }, firstRun: now + 10 * MIN, endsAt: null, maxRuns: null })
    expect(planSchedule({ at: now + 2 * MIN }, now)).toHaveProperty('error')
    expect(planSchedule({ at: Number.NaN }, now)).toHaveProperty('error')
    expect(planSchedule({}, now)).toHaveProperty('error')
  })

  test('intervals: at least five minutes, the first run one interval on unless given', () => {
    expect(planSchedule({ everyMs: 90 * MIN }, now)).toMatchObject({ rule: { kind: 'interval', everyMs: 90 * MIN }, firstRun: now + 90 * MIN })
    expect(planSchedule({ everyMs: 90 * MIN, at: now + 10 * MIN, maxRuns: 3 }, now)).toMatchObject({ firstRun: now + 10 * MIN, maxRuns: 3 })
    expect(planSchedule({ everyMs: MIN_INTERVAL_MS }, now)).not.toHaveProperty('error')
    expect(planSchedule({ everyMs: 2 * MIN }, now)).toHaveProperty('error')
    expect(planSchedule({ everyMs: 90 * MIN, cron: '@daily' }, now)).toHaveProperty('error')
    expect(planSchedule({ everyMs: 90 * MIN, endsAt: now + 30 * MIN }, now)).toHaveProperty('error')
    expect(planSchedule({ everyMs: 90 * MIN, maxRuns: 0 }, now)).toHaveProperty('error')
    expect(planSchedule({ everyMs: 90 * MIN, maxRuns: 1.5 }, now)).toHaveProperty('error')
  })

  test('cron: its next match five minutes on or later, and no rule that runs more often than every five minutes', () => {
    expect(planSchedule({ cron: '0 9 * * *' }, now)).toMatchObject({ rule: { kind: 'cron', cron: '0 9 * * *' }, firstRun: at(2026, 12, 2, 9) })
    expect(planSchedule({ cron: '*/5 * * * *' }, now)).toMatchObject({ firstRun: now + 5 * MIN })
    // Not before `at`.
    expect(planSchedule({ cron: '0 9 * * *', at: at(2026, 12, 5) }, now)).toMatchObject({ firstRun: at(2026, 12, 5, 9) })
    expect(planSchedule({ cron: '* * * * *' }, now)).toHaveProperty('error')
    expect(planSchedule({ cron: '0,1 9 * * *' }, now)).toHaveProperty('error')
    expect(planSchedule({ cron: '0 0 31 2 *' }, now)).toHaveProperty('error')
    expect(planSchedule({ cron: 'nonsense' }, now)).toHaveProperty('error')
  })

  test('after a run: an interval counts from when it ran, cron takes its next match, and ends are kept', () => {
    const every = { rule: { kind: 'interval' as const, everyMs: 90 * MIN }, endsAt: null, maxRuns: null, runs: 1 }
    expect(afterRun(every, now)).toEqual({ next: now + 90 * MIN })
    expect(afterRun({ ...every, maxRuns: 3, runs: 3 }, now)).toHaveProperty('ended')
    expect(afterRun({ ...every, maxRuns: 3, runs: 2 }, now)).toEqual({ next: now + 90 * MIN })
    expect(afterRun({ ...every, endsAt: now + HOUR }, now)).toEqual({ ended: 'Past its end time.' })
    expect(afterRun({ rule: { kind: 'once', at: now }, endsAt: null, maxRuns: null, runs: 1 }, now)).toHaveProperty('ended')
    // A daily 9:00 caught up at 15:00 (the app was closed at 9) runs next tomorrow at 9, not again today.
    expect(afterRun({ rule: { kind: 'cron', cron: '0 9 * * *' }, endsAt: null, maxRuns: null, runs: 1 }, at(2026, 12, 1, 15))).toEqual({ next: at(2026, 12, 2, 9) })
  })

  test('times read as ISO, local without an offset; words for the list', () => {
    expect(readTime('2026-12-01T15:30')).toBe(at(2026, 12, 1, 15, 30))
    expect(readTime('2026-12-01 15:30')).toBe(at(2026, 12, 1, 15, 30))
    expect(readTime('2026-12-01T15:30:00Z')).toBe(Date.UTC(2026, 11, 1, 15, 30))
    expect(readTime('tomorrow')).toBeNaN()
    expect(ruleText({ rule: { kind: 'interval', everyMs: 90 * MIN }, endsAt: null, maxRuns: 4 })).toBe('every 90 minutes, 4 runs at most')
    expect(ruleText({ rule: { kind: 'interval', everyMs: 2 * HOUR }, endsAt: null, maxRuns: null })).toBe('every 2 hours')
    expect(nextRunText(now + 12 * MIN, now)).toBe('in 12 min')
    expect(nextRunText(now - MIN, now)).toBe('due now')
  })
})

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

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-v2-sched-'))
  dirs.push(dir)
  return dir
}

describe('schedules in chat.db', () => {
  test('kept across a restart; due ones read; runs counted; ended with their job or bot', () => {
    const file = join(tempDir(), 'chat.db')
    const db = makeDb(file)
    const worker = db.createBot({ name: 'Grower' })
    const { job } = db.createJob({ title: 'Grow X', botId: worker.id, threadBotId: 'tomo' })
    const t0 = at(2026, 12, 1, 12)
    const s = db.createSchedule(
      { botId: worker.id, createdBy: worker.id, jobId: job.id, sessionId: null, newJob: false, title: null, message: 'Next session', rule: { kind: 'interval', everyMs: 90 * MIN }, endsAt: null, maxRuns: null, firstRun: t0 + 90 * MIN },
      t0
    )
    expect(s.id).toMatch(/^[0-9a-f]{8}$/)
    db.close()

    const again = makeDb(file)
    expect(again.getSchedule(s.id)).toMatchObject({ message: 'Next session', rule: { kind: 'interval', everyMs: 90 * MIN }, nextRunAt: t0 + 90 * MIN, status: 'active', runs: 0 })
    expect(again.nextScheduleAt()).toBe(t0 + 90 * MIN)
    expect(again.dueSchedules(t0 + 89 * MIN)).toEqual([])
    expect(again.dueSchedules(t0 + 90 * MIN).map((x) => x.id)).toEqual([s.id])
    const run = again.recordScheduleRun(s.id, t0 + 90 * MIN, { next: t0 + 180 * MIN })
    again.deliveredScheduleRun(run, s.id, { messageId: 'm1', jobId: job.id })
    expect(again.getSchedule(s.id)).toMatchObject({ runs: 1, lastRunAt: t0 + 90 * MIN, nextRunAt: t0 + 180 * MIN })
    // Its own wake-up: the reply to it reports to no one.
    expect(again.isSelfWake('m1')).toBe(true)
    expect(again.isSelfWake('m2')).toBe(false)
    expect(again.activeScheduleCount(worker.id)).toBe(1)

    // Ended by its run count.
    again.recordScheduleRun(s.id, t0 + 180 * MIN, { ended: 'Ran 2 times, as many as asked.' })
    expect(again.getSchedule(s.id)).toMatchObject({ status: 'done', nextRunAt: null, runs: 2 })
    expect(again.nextScheduleAt()).toBeNull()
    expect(again.listSchedules({ jobId: job.id })).toEqual([])
    expect(again.listSchedules({ jobId: job.id, all: true }).map((x) => x.id)).toEqual([s.id])

    // A finished job cancels its schedules; deleting it, or the bot, removes them.
    const make = () =>
      again.createSchedule({ botId: worker.id, createdBy: 'tomo', jobId: job.id, sessionId: null, newJob: false, title: null, message: 'Check', rule: { kind: 'once', at: t0 + HOUR }, endsAt: null, maxRuns: null, firstRun: t0 + HOUR })
    const b = make()
    expect(again.isSelfWake('x')).toBe(false)
    expect(again.cancelJobSchedules(job.id, 'The job was finished.')).toBe(1)
    expect(again.getSchedule(b.id)).toMatchObject({ status: 'cancelled', endedReason: 'The job was finished.' })
    const c = make()
    again.deleteJob(job.id)
    expect(again.getSchedule(c.id)).toBeUndefined()
    again.deleteBot(worker.id)
    expect(again.listSchedules({ all: true })).toEqual([])
    again.close()
  })
})

// ── End to end ──────────────────────────────────────────────────────────────────────────────

const isAsk = (c: Call) => c.options.persistSession === false
const systemOf = (c: Call) => (c.options.systemPrompt as { prompt: string }).prompt
const botOf = (c: Call) => /You are (\w+), one of the user's bots/.exec(systemOf(c))?.[1] ?? 'Tomo'
const asked = (c: Call) => {
  const last = c.prompt.at(-1)?.text ?? ''
  return /<from_bot [^>]*>\n([\s\S]*)\n<\/from_bot>/.exec(last)?.[1] ?? last
}

/**
 * Every bot, scripted. A message is read line by line (or ' ; ' apart):
 *   start <Bot> | <task>     start_job
 *   sched {json}             schedule_task with that input
 *   list                     list_schedules
 *   cancel <id>              cancel_schedule
 * A scheduled wake-up is answered "Woke: <its message>". Each reply ends saying what its tools said.
 */
const script: Script = async function* (t) {
  if (isAsk(t.call)) {
    yield* t.text('Named')
    yield t.result()
    return
  }
  const who = botOf(t.call)
  const said = asked(t.call)
  const wake = /^\[(?:Scheduled (?:wake-up|task)|Watch) \w+ [^\]]*\]\n([\s\S]*)$/.exec(said)
  if (wake) {
    yield* t.text(`${who} woke: ${wake[1]}`)
    yield t.result()
    return
  }
  const out: string[] = []
  const say = (r: { permission: { behavior: string; message?: string }; result: { content: Array<{ text?: string }> } | null }) =>
    r.permission.behavior === 'deny' ? `denied: ${r.permission.message}` : (r.result?.content ?? []).map((c) => c.text ?? '').join('')
  // Tomo's "start" hands the rest of the message on whole, as the task.
  const lines = /^start /.test(said.trim()) ? [said.trim()] : said.split(/\n| ; /)
  for (const line of lines.map((l) => l.trim()).filter(Boolean)) {
    let m: RegExpExecArray | null
    if ((m = /^start (\w+) \| ([\s\S]+)$/.exec(line))) out.push(say(yield* t.tool('mcp__team__start_job', { bot: m[1], task: m[2], title: 'Grow X' })))
    else if ((m = /^sched (\{.+\})$/.exec(line))) out.push(say(yield* t.tool('mcp__schedule__schedule_task', JSON.parse(m[1]!))))
    else if ((m = /^watch (\{.+\})$/.exec(line))) out.push(say(yield* t.tool('mcp__schedule__watch_for_change', JSON.parse(m[1]!))))
    else if (line === 'list') out.push(say(yield* t.tool('mcp__schedule__list_schedules', {})))
    else if ((m = /^cancel (\w+)$/.exec(line))) out.push(say(yield* t.tool('mcp__schedule__cancel_schedule', { id: m[1] })))
    else if (!line.startsWith('<')) out.push(line)
  }
  yield* t.text(`${who} done: ${out.join(' / ')}`)
  yield t.result()
}

/** A fresh data folder (or `dir` as an earlier run left it: the app started again), on a clock the test moves. */
/** The web, as watches see it in these tests: an answer per address (none: 404), and every address asked. */
const web: { routes: Record<string, () => Response>; asked: string[]; gate: Promise<void> | null } = { routes: {}, asked: [], gate: null }
const webFetch = async (url: string) => {
  web.asked.push(url)
  // A slow server: answers once the gate opens.
  if (web.gate) await web.gate
  return web.routes[url]?.() ?? new Response('Not here', { status: 404 })
}

const setup = (dir?: string, start = at(2026, 12, 1, 12)) => {
  if (!dir) {
    dir = tempDir()
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ titleModel: '', memoryModel: '', systemPrompt: 'Be a fox.' }))
  }
  const clock = { now: start }
  const fake = fakeQuery(script)
  const paths = AppPaths.layer(dir)
  const base = Layer.mergeAll(Db.layer(join(dir, 'chat.db')), SettingsStore.layer({ encrypt: (s) => s, decrypt: (s) => s }).pipe(Layer.provide(paths)), paths)
  const agent = Agent.layer({ query: fake.query, sessionsDir: join(dir, 'sessions'), chatgptToken: async () => 'chatgpt-token', cwd: dir, clientApp: 'tomo/test' })
  const computer = ComputerUse.layer({ platform: null, overlay: noOverlay, remember: async () => {} })
  const providers = Layer.mergeAll(agent, Attachments.layer, computer).pipe(Layer.provideMerge(base))
  const events: string[] = []
  const broadcaster = Layer.succeed(Broadcaster, Broadcaster.of({ send: (e) => void events.push(e.type) }))
  const browser = Layer.succeed(Browser, {} as never)
  const chat = Chat.layer.pipe(Layer.provide(providers), Layer.provide(broadcaster), Layer.provide(browser))
  const jobs = Jobs.layer.pipe(Layer.provideMerge(chat), Layer.provide(providers), Layer.provide(broadcaster))
  const team = Team.layer.pipe(Layer.provide(Layer.mergeAll(chat, providers)), Layer.provide(broadcaster))
  const scheduler = Scheduler.layerWith({ now: () => clock.now, fetch: webFetch }).pipe(Layer.provide(Layer.mergeAll(team, chat, providers)), Layer.provide(broadcaster))
  const runtime = ManagedRuntime.make(Layer.mergeAll(jobs, team, scheduler, providers))
  runtimes.push(runtime)
  const run = <A, E>(eff: Effect.Effect<A, E, Jobs | Chat | Db | Team | Scheduler>) => runtime.runPromise(eff)
  const d = <A>(f: (d: Parameters<Parameters<Db['Service']['use']>[0]>[0]) => A) => run(Db.use((db) => db.use(f)))
  const until = async (ok: () => boolean | Promise<boolean>, what: string, ms = 5000) => {
    const t0 = Date.now()
    while (!(await ok())) {
      if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`)
      await new Promise((r) => setTimeout(r, 5))
    }
  }
  const addBot = async (patch: BotPatch) => (await run(Team.use((t) => t.createBot(patch)))).find((b) => b.name === patch.name)!
  const send = (text: string) => run(Jobs.use((j) => j.send({ text, attachmentIds: [] })))
  const idle = () => d((x) => [x.primarySession(), ...x.listSessions()].every((s) => x.streamingIds(s.id).length === 0))
  const replies = () => fake.calls.filter((c) => !isAsk(c))
  /** The text of the last reply a bot wrote. */
  const lastBy = (who: string) => replies().filter((c) => botOf(c) === who).length
  const tick = () => run(Scheduler.use((s) => s.tick))
  const dispose = () => runtime.dispose()
  const schedules = (all = false) => run(Scheduler.use((s) => s.list({ all })))
  return { dir, clock, run, d, until, addBot, send, idle, replies, lastBy, tick, schedules, events, dispose }
}

/** What a thread's messages said, oldest first: role, post kind, and the whole text (`last`: its last line). */
const said = (t: ReturnType<typeof setup>, sessionId: string, last = false) =>
  t.d((x) =>
    x.activePath(x.getSession(sessionId)!).map((n) => `${n.message.role}${n.message.post ? `:${n.message.post.kind}` : ''}: ${last ? n.message.content.split('\n').at(-1) : n.message.content}`)
  )

/** Tomo hands Grower a job whose task is `task`; returns the job and Grower's own thread on it, once all is quiet. */
const handOff = async (t: ReturnType<typeof setup>, task: string) => {
  const tomo = t.lastBy('Tomo')
  await t.send(`start Grower | ${task}`)
  await t.until(async () => (await t.idle()) && t.lastBy('Tomo') >= tomo + 2, 'the job and its report')
  const job = (await t.d((x) => x.listJobs())).find((j) => j.title === 'Grow X')!
  const grower = (await t.d((x) => x.listBots())).find((b) => b.name === 'Grower')!
  const thread = (await t.d((x) => x.workerThread(job.id, grower.id)))!
  return { job, grower, thread }
}

describe('the schedule tools and the timer', () => {
  test('a worker schedules its next session; when due it wakes in its own thread, and its reply goes to no one', async () => {
    const t = setup()
    await t.addBot({ name: 'Grower', instructions: 'Grows an X account.' })
    const { job, grower, thread } = await handOff(t, 'sched {"message":"Run the next growth session","every_minutes":90}')
    const [s] = await t.schedules()
    expect(s).toMatchObject({ botId: grower.id, createdBy: grower.id, jobId: job.id, sessionId: thread.id, rule: { kind: 'interval', everyMs: 90 * MIN }, nextRunAt: t.clock.now + 90 * MIN })
    // The worker's tools said what it set; the schedule tools were offered there, and in Tomo's chat.
    expect((await said(t, thread.id)).at(-1)).toContain(`Scheduled ${s!.id}: every 90 minutes`)
    const growerCall = t.replies().find((c) => botOf(c) === 'Grower')!
    expect(Object.keys(growerCall.options.mcpServers ?? {})).toContain('schedule')
    expect(systemOf(growerCall)).toContain('schedule_task(message, ...) wakes you here later')
    expect(Object.keys(t.replies()[0]!.options.mcpServers ?? {})).toContain('schedule')
    expect(t.events).toContain('schedules')

    // Nothing is due yet: no reply, nothing spent.
    const before = t.replies().length
    t.clock.now += 89 * MIN
    expect(await t.tick()).toBe(0)
    expect(t.replies().length).toBe(before)

    // Due: one turn in Grower's thread, from Grower itself, as a message posted on the job.
    const tomoBefore = t.lastBy('Tomo')
    t.clock.now += MIN
    expect(await t.tick()).toBe(1)
    await t.until(async () => (await t.idle()) && t.lastBy('Grower') >= 2, 'the wake-up reply')
    const lines = await said(t, thread.id, true)
    expect(lines.slice(-2)).toEqual(['user:message: Run the next growth session', 'assistant: Grower woke: Run the next growth session'])
    // Kept in the job's shared thread: the wake-up, and its reply as a report to itself. Tomo isn't asked.
    const shared = await said(t, job.threadId!, true)
    expect(shared.slice(-2)).toEqual(['assistant:message: Run the next growth session', 'assistant:report: Grower woke: Run the next growth session'])
    await new Promise((r) => setTimeout(r, 50))
    expect(t.lastBy('Tomo')).toBe(tomoBefore)
    // Counted, and the next run 90 minutes from this one.
    expect((await t.schedules())[0]).toMatchObject({ runs: 1, lastRunAt: t.clock.now, nextRunAt: t.clock.now + 90 * MIN })
    // It doesn't run again at once.
    expect(await t.tick()).toBe(0)
  })

  test('limits: five minutes apart, ten active per bot; the bot lists and cancels its own', async () => {
    const t = setup()
    await t.addBot({ name: 'Grower' })
    const many = Array.from({ length: MAX_ACTIVE_PER_BOT + 1 }, (_, i) => `sched {"message":"Task ${i}","in_minutes":${10 + i}}`)
    const { thread } = await handOff(t, ['sched {"message":"Too soon","every_minutes":2}', 'sched {"message":"Bad cron","cron":"* * * * *"}', ...many].join(' ; '))
    const out = (await said(t, thread.id)).at(-1)!
    expect(out).toContain('Error: A schedule runs at most every 5 minutes.')
    expect(out).toContain('runs more often than every 5 minutes')
    expect(out).toContain(`Error: You have ${MAX_ACTIVE_PER_BOT} active schedules, the most a bot may.`)
    const list = await t.schedules()
    expect(list.map((s) => s.message)).toEqual(Array.from({ length: MAX_ACTIVE_PER_BOT }, (_, i) => `Task ${i}`))

    // Listing and cancelling, by the bot, in its thread.
    const grower = (await t.d((x) => x.listBots())).find((b) => b.name === 'Grower')!
    const first = list[0]!.id
    await t.run(Chat.use((c) => c.queue({ sessionId: thread.id, text: `list ; cancel ${first} ; cancel nope`, from: 'tomo', post: { kind: 'message', to: grower.id, state: null } })))
    await t.until(async () => (await t.idle()) && (await said(t, thread.id)).at(-1)!.includes('Cancelled'), 'list and cancel')
    const reply = (await said(t, thread.id)).at(-1)!
    expect(reply).toContain('Active schedules on this job:')
    expect(reply).toContain(`Cancelled ${first}`)
    expect(reply).toContain('There is no schedule “nope”')
    expect((await t.schedules()).length).toBe(MAX_ACTIVE_PER_BOT - 1)
    expect((await t.schedules(true)).find((s) => s.id === first)).toMatchObject({ status: 'cancelled', endedReason: 'Cancelled by Grower.' })
  })

  test('a one-off runs once; the user cancels one; finishing the job cancels the rest', async () => {
    const t = setup()
    await t.addBot({ name: 'Grower' })
    const { job } = await handOff(t, 'sched {"message":"Once","in_minutes":10} ; sched {"message":"Twice","every_minutes":30,"max_runs":2} ; sched {"message":"Daily","cron":"0 9 * * *"}')
    const byMessage = async (m: string) => (await t.schedules(true)).find((s) => s.message === m)!
    // The user cancels the daily one (Settings › Scheduled, or the job's bar).
    const daily = (await byMessage('Daily')).id
    await t.run(Scheduler.use((s) => s.cancel(daily)))
    expect(await byMessage('Daily')).toMatchObject({ status: 'cancelled', endedReason: 'Cancelled by you.' })

    t.clock.now += 10 * MIN
    expect(await t.tick()).toBe(1)
    await t.until(t.idle, 'the one-off')
    expect(await byMessage('Once')).toMatchObject({ status: 'done', runs: 1, nextRunAt: null })
    t.clock.now += 20 * MIN
    expect(await t.tick()).toBe(1)
    await t.until(t.idle, 'the first of two')
    expect(await byMessage('Twice')).toMatchObject({ status: 'active', runs: 1 })

    // Finished: its schedules end with it, and nothing more runs.
    await t.run(Jobs.use((j) => j.setStatus(job.id, 'done')))
    expect(await byMessage('Twice')).toMatchObject({ status: 'cancelled', endedReason: 'The job was finished.' })
    const before = t.replies().length
    t.clock.now += 5 * HOUR
    expect(await t.tick()).toBe(0)
    expect(t.replies().length).toBe(before)
  })

  test('after a restart, runs missed while the app was closed run once, then the next run is in the future', async () => {
    const t = setup()
    await t.addBot({ name: 'Grower' })
    const { thread } = await handOff(t, 'sched {"message":"Catch up","every_minutes":90} ; sched {"message":"Morning","cron":"0 9 * * *"}')
    const grows = t.lastBy('Grower')
    // The app is closed for a day and a half: sixteen 90-minute runs and a 9:00 run missed.
    const later = t.clock.now + 36 * HOUR
    await t.dispose()
    const again = setup(t.dir, later)
    await again.run(Scheduler.use((s) => s.start))
    await again.until(async () => (await again.idle()) && again.lastBy('Grower') >= 2, 'the caught-up runs')
    // Each missed schedule ran once, not once per missed time.
    expect(again.replies().filter((c) => botOf(c) === 'Grower').map((c) => asked(c).split('\n').at(-1))).toEqual(['Catch up', 'Morning'])
    const list = await again.schedules()
    expect(list.find((s) => s.message === 'Catch up')).toMatchObject({ runs: 1, nextRunAt: later + 90 * MIN })
    expect(list.find((s) => s.message === 'Morning')).toMatchObject({ runs: 1, nextRunAt: at(2026, 12, 3, 9) })
    expect(grows).toBe(1)
    // The thread shows each once.
    expect((await said(again, thread.id)).filter((l) => l.startsWith('user:message:')).length).toBe(2)
    expect(await again.tick()).toBe(0)
  })

  test('the timer runs a due schedule by itself', async () => {
    const t = setup()
    await t.addBot({ name: 'Grower' })
    const { job, grower, thread } = await handOff(t, 'nothing to schedule')
    // On the real clock from here.
    Object.defineProperty(t.clock, 'now', { get: () => Date.now() })
    await t.run(Scheduler.use((s) => s.start))
    const s = await t.d((x) =>
      x.createSchedule({ botId: grower.id, createdBy: grower.id, jobId: job.id, sessionId: thread.id, newJob: false, title: null, message: 'By the timer', rule: { kind: 'interval', everyMs: 90 * MIN }, endsAt: null, maxRuns: null, firstRun: Date.now() + 150 })
    )
    // Made outside the tools: the timer's next look (at most a minute) would find it; cancelling one re-arms at once.
    const other = await t.d((x) =>
      x.createSchedule({ botId: grower.id, createdBy: grower.id, jobId: job.id, sessionId: thread.id, newJob: false, title: null, message: 'Spare', rule: { kind: 'once', at: Date.now() + HOUR }, endsAt: null, maxRuns: null, firstRun: Date.now() + HOUR })
    )
    await t.run(Scheduler.use((x) => x.cancel(other.id)))
    await t.until(async () => (await t.idle()) && t.lastBy('Grower') >= 2, 'the timer', 3000)
    expect((await said(t, thread.id, true)).at(-1)).toBe('assistant: Grower woke: By the timer')
    expect((await t.schedules()).find((x) => x.id === s.id)).toMatchObject({ runs: 1 })
  })

  test("from Tomo's chat: a schedule that opens a new job for a worker on each run; workers may not", async () => {
    const t = setup()
    await t.addBot({ name: 'Grower' })
    await t.send('sched {"message":"Write the weekly digest","every_minutes":60,"bot":"Grower","new_job":true,"title":"Weekly digest"} ; sched {"message":"No job named","in_minutes":10}')
    await t.until(t.idle, "Tomo's reply")
    const answer = t.replies().at(-1)!
    expect(botOf(answer)).toBe('Tomo')
    const [s] = await t.schedules()
    expect(s).toMatchObject({ newJob: true, title: 'Weekly digest', jobId: null, rule: { kind: 'interval', everyMs: HOUR } })
    expect((await t.schedules()).length).toBe(1)

    t.clock.now += HOUR
    expect(await t.tick()).toBe(1)
    await t.until(async () => (await t.idle()) && t.lastBy('Grower') >= 1 && t.lastBy('Tomo') >= 2, 'the new job, its work and its report')
    const job = (await t.d((x) => x.listJobs())).find((j) => j.title === 'Weekly digest')!
    expect(job).toBeTruthy()
    expect((await t.schedules())[0]).toMatchObject({ lastJobId: job.id, runs: 1 })
    // Tomo hears the report, as for a job it opened with start_job.
    expect(asked(t.replies().at(-1)!)).toContain('Grower woke: Write the weekly digest')

    // A worker can't open jobs, or schedule another bot.
    const { thread } = await handOff(t, 'sched {"message":"x","in_minutes":10,"new_job":true} ; sched {"message":"y","in_minutes":10,"bot":"Tomo"}')
    // Workers don't get those inputs: they schedule only for themselves, on their job.
    expect((await said(t, thread.id)).at(-1)).toContain('Grower done:')
    expect((await t.schedules()).filter((x) => x.message === 'x' || x.message === 'y').every((x) => x.botId !== 'tomo' && !x.newJob)).toBe(true)
  })
})

describe('the timer never stops for good', () => {
  test('a tick whose read of due schedules fails does not wedge later ticks', async () => {
    const t = setup()
    await t.addBot({ name: 'Grower', instructions: 'Grows an X account.' })
    await handOff(t, 'sched {"message":"Run the next growth session","every_minutes":90}')
    t.clock.now += 90 * MIN
    // The next read of the clock fails, as a database read can (SQLITE_BUSY, a full disk).
    const clock = t.clock as { now: number }
    let value = clock.now
    let fail = true
    Object.defineProperty(clock, 'now', {
      get: () => {
        if (fail) {
          fail = false
          throw new Error('database is locked')
        }
        return value
      },
      set: (v: number) => void (value = v)
    })
    expect(await t.tick()).toBe(0)
    // Before the fix, `firing` stayed set (Effect.gen skips a JS finally on failure) and this was 0 forever.
    expect(await t.tick()).toBe(1)
    await t.until(() => t.idle(), 'the wake-up reply')
    await t.dispose()
  })
})

// ── Watches ─────────────────────────────────────────────────────────────────────────────────

const json = (v: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' }, ...init })

describe('watches', () => {
  test('Tomo watches an address from its chat: checks cost no reply; a change wakes it there with what changed', async () => {
    const api = 'https://status.test/api'
    web.routes = { [api]: () => json({ status: 'down', note: 'deploying' }) }
    web.asked = []
    const t = setup()
    await t.send(`watch {"what":"${api}","fields":["status"],"message":"Tell the user the site is back"}`)
    await t.until(async () => (await t.idle()) && t.lastBy('Tomo') >= 1, 'the reply setting it')
    const primary = await t.d((x) => x.primarySession())
    const [s] = await t.schedules()
    expect(s).toMatchObject({ botId: 'tomo', jobId: null, sessionId: primary.id, watch: { kind: 'url', url: api }, watchState: { seen: { status: 'down' }, failures: 0 }, nextRunAt: t.clock.now + 10 * MIN })
    expect((await said(t, primary.id)).at(-1)).toContain(`Watching ${api} (${s!.id})`)
    expect(web.asked).toEqual([api])

    // A check that finds nothing new: no reply, its next check on.
    const replies = t.replies().length
    t.clock.now += 10 * MIN
    expect(await t.tick()).toBe(0)
    expect(t.replies().length).toBe(replies)
    expect((await t.schedules())[0]).toMatchObject({ runs: 0, nextRunAt: t.clock.now + 10 * MIN, watchState: { checkedAt: t.clock.now, latest: { status: 'down' } } })

    // The server is down: tried again later, further apart, never ended for it.
    web.routes[api] = () => new Response('busy', { status: 503 })
    t.clock.now += 10 * MIN
    expect(await t.tick()).toBe(0)
    expect((await t.schedules())[0]).toMatchObject({ status: 'active', nextRunAt: t.clock.now + 10 * MIN, watchState: { failures: 1, error: 'HTTP 503.' } })
    t.clock.now += 10 * MIN
    expect(await t.tick()).toBe(0)
    expect((await t.schedules())[0]).toMatchObject({ status: 'active', nextRunAt: t.clock.now + 20 * MIN, watchState: { failures: 2, latest: { status: 'down' } } })

    // Up: Tomo is woken in its chat with what changed, fenced off, then its own message.
    web.routes[api] = () => json({ status: 'up' })
    t.clock.now += 20 * MIN
    expect(await t.tick()).toBe(1)
    await t.until(async () => (await t.idle()) && t.lastBy('Tomo') >= 2, 'the wake-up reply')
    const lines = await said(t, primary.id)
    expect(lines.at(-2)).toContain(`[Watch ${s!.id} · ${api} changed`)
    expect(lines.at(-2)).toContain('<watched>\nstatus: down → up\n</watched>\nTell the user the site is back')
    expect(lines.at(-1)).toContain('Tomo woke:')
    expect((await t.schedules())[0]).toMatchObject({ runs: 1, watchState: { seen: { status: 'up' }, error: null, failures: 0 } })
    // Nothing new since: nothing more.
    t.clock.now += 10 * MIN
    expect(await t.tick()).toBe(0)
    await t.dispose()
  })

  test('a worker watches a pull request: woken once its checks all finish, then when it merges, and the watch ends', async () => {
    const pr = 'https://api.github.com/repos/acme/app/pulls/42'
    const runs = 'https://api.github.com/repos/acme/app/commits/abc1234def/check-runs?per_page=100'
    let state = { state: 'open', merged: false }
    let checks: Array<{ status: string; conclusion: string | null }> = [{ status: 'in_progress', conclusion: null }]
    web.routes = { [pr]: () => json({ ...state, draft: false, head: { sha: 'abc1234def' } }), [runs]: () => json({ check_runs: checks }) }
    const t = setup()
    await t.addBot({ name: 'Grower', instructions: 'Grows an X account.' })
    const { job, thread } = await handOff(t, 'watch {"what":"https://github.com/acme/app/pull/42","message":"Look at how the PR went","every_minutes":5}')
    const [s] = await t.schedules()
    expect(s).toMatchObject({ jobId: job.id, sessionId: thread.id, rule: { kind: 'interval', everyMs: 5 * MIN }, watchState: { seen: { state: 'open', head: 'abc1234', checks: '1 running' } } })

    // One check done, one still running: not settled, no wake.
    checks = [{ status: 'completed', conclusion: 'success' }, { status: 'in_progress', conclusion: null }]
    t.clock.now += 5 * MIN
    expect(await t.tick()).toBe(0)
    // All done: Grower wakes in its thread with how they went.
    checks = [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' }]
    t.clock.now += 5 * MIN
    expect(await t.tick()).toBe(1)
    await t.until(async () => (await t.idle()) && t.lastBy('Grower') >= 2, 'the checks wake-up')
    expect((await said(t, thread.id)).join('\n')).toContain('checks: 1 running → 1 failed · 1 passed\n</watched>\nLook at how the PR went')
    // Merged: woken once more, and nothing is left to watch.
    state = { state: 'closed', merged: true }
    t.clock.now += 5 * MIN
    expect(await t.tick()).toBe(1)
    await t.until(async () => (await t.idle()) && t.lastBy('Grower') >= 3, 'the merge wake-up')
    expect((await said(t, thread.id)).join('\n')).toContain('state: open → merged')
    expect((await t.schedules(true)).find((x) => x.id === s!.id)).toMatchObject({ status: 'done', endedReason: 'The pull request was merged.', runs: 2 })
    await t.dispose()
  })

  test("what can't be watched is said at once; one that goes away stops, and says so once", async () => {
    const run = 'https://api.github.com/repos/acme/app/actions/runs/77'
    web.routes = { [run]: () => json({ status: 'completed', conclusion: 'success' }) }
    const t = setup()
    // Already finished: nothing to wait for, and no watch.
    await t.send('watch {"what":"https://github.com/acme/app/actions/runs/77","message":"x"} ; watch {"what":"https://github.com/acme/app/actions/runs/78","message":"y"} ; watch {"what":"file:///etc/hosts","match":"x","message":"z"}')
    await t.until(async () => (await t.idle()) && t.lastBy('Tomo') >= 1, 'the reply')
    const primary = await t.d((x) => x.primarySession())
    const reply = (await said(t, primary.id)).at(-1)!
    expect(reply).toContain('The run finished (success). There is nothing to wait for')
    expect(reply).toContain("Couldn't watch github.com/acme/app/actions/runs/78: HTTP 404: not found.")
    expect(reply).toContain('Only http and https addresses can be watched.')
    expect(await t.schedules()).toEqual([])

    // Running, then gone: the watch ends, and Tomo hears it once.
    web.routes[run] = () => json({ status: 'in_progress', conclusion: null })
    await t.send('watch {"what":"https://github.com/acme/app/actions/runs/77","message":"Report the run"}')
    await t.until(async () => (await t.idle()) && t.lastBy('Tomo') >= 2, 'the reply')
    delete web.routes[run]
    t.clock.now += 10 * MIN
    expect(await t.tick()).toBe(1)
    await t.until(async () => (await t.idle()) && t.lastBy('Tomo') >= 3, 'the stop')
    const lines = await said(t, primary.id)
    expect(lines.at(-2)).toContain('stopped watching')
    expect(lines.at(-2)).toContain("It couldn't be checked: HTTP 404: not found. What you asked to do when it changed:\nReport the run")
    expect((await t.schedules(true))[0]).toMatchObject({ status: 'done' })
    t.clock.now += 10 * MIN
    expect(await t.tick()).toBe(0)
    await t.dispose()
  })
})

describe('watches, settling', () => {
  test('a when-watch wakes each time it comes back to what is asked, and a first reading already there wakes at once', async () => {
    const api = 'https://status.test/when'
    let now = 'down'
    web.routes = { [api]: () => json({ status: now }) }
    const t = setup()
    await t.send(`watch {"what":"${api}","fields":["status"],"when_field":"status","when_is":["up"],"message":"Say it is up"}`)
    await t.until(async () => (await t.idle()) && t.lastBy('Tomo') >= 1, 'the reply')
    const step = async (status: string, woke: number) => {
      now = status
      t.clock.now += 10 * MIN
      expect(await t.tick()).toBe(woke)
      await t.until(() => t.idle(), 'quiet')
    }
    await step('up', 1)
    await step('down', 0)
    await step('degraded', 0)
    await step('up', 1)
    expect((await t.schedules())[0]).toMatchObject({ runs: 2, watchState: { seen: { status: 'up' } } })

    // Set while the server was down; its first reading is already done: woken at once, and ended.
    const run = 'https://api.github.com/repos/acme/app/actions/runs/91'
    web.routes[run] = () => new Response('busy', { status: 502 })
    await t.send('watch {"what":"https://github.com/acme/app/actions/runs/91","message":"Report it"}')
    await t.until(async () => (await t.idle()) && t.lastBy('Tomo') >= 4, 'the reply')
    const id = (await t.schedules()).find((s) => s.watch?.kind === 'github_run')!.id
    web.routes[run] = () => json({ status: 'completed', conclusion: 'failure' })
    t.clock.now += 10 * MIN
    expect(await t.tick()).toBe(1)
    await t.until(() => t.idle(), 'quiet')
    expect((await t.schedules(true)).find((s) => s.id === id)).toMatchObject({ status: 'done', endedReason: 'The run finished (failure).' })
    await t.dispose()
  })

  test('a watch stopped while its check is out wakes no one; a slow check never spins the timer', async () => {
    const api = 'https://status.test/slow'
    let release = () => {}
    let answer = 'down'
    web.routes = { [api]: () => json({ status: answer }) }
    const t = setup()
    await t.send(`watch {"what":"${api}","fields":["status"],"message":"m"}`)
    await t.until(async () => (await t.idle()) && t.lastBy('Tomo') >= 1, 'the reply')
    const [s] = await t.schedules()
    // The next check hangs until released, and finds a change.
    const asked = web.asked.length
    web.gate = new Promise<void>((r) => (release = r))
    answer = 'up'
    t.clock.now += 10 * MIN
    const ticking = t.tick()
    await t.until(() => web.asked.length > asked, 'the check is out')
    // Another tick meanwhile does nothing.
    expect(await t.tick()).toBe(0)
    await t.run(Scheduler.use((x) => x.cancel(s!.id)))
    release()
    expect(await ticking).toBe(0)
    web.gate = null
    expect((await t.schedules(true))[0]).toMatchObject({ status: 'cancelled', runs: 0 })
    expect(t.replies().length).toBe(1)
    await t.dispose()
  })
})
