// Workers (services/Team.ts, agent/team.ts): the team tools, run end to end against a fake Claude
// Code that plays every bot from a script, how what bots say is delivered (reports as turns in the
// primary's conversation, held while a reply runs, caught up at startup), plus the pure parts
// (bouncing, presence).
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Layer, ManagedRuntime } from 'effect'
import type { Bot, BotPatch, Message, StreamEvent } from '../src/shared/types'
import { AppPaths } from '../src/main/services/AppPaths'
import { Attachments } from '../src/main/services/Attachments'
import { Broadcaster, Chat, unanswered } from '../src/main/services/Chat'
import { WRITING_GUIDELINES } from '../src/main/guidelines'
import { Db } from '../src/main/services/Db'
import { Jobs } from '../src/main/services/Jobs'
import { SettingsStore } from '../src/main/services/SettingsStore'
import { DONE_MS, Team, presenceOf, reportText } from '../src/main/services/Team'
import { Agent } from '../src/main/agent/driver'
import { bouncing } from '../src/main/agent/stuck'
import { ComputerUse, noOverlay } from '../src/main/computer'
import { Browser } from '../src/main/services/Browser'
import { type Call, type Script, fakeQuery } from './fakeQuery'

setDefaultTimeout(30_000)

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

const isAsk = (c: Call) => c.options.persistSession === false
const systemOf = (c: Call) => (c.options.systemPrompt as { prompt: string }).prompt
/** Who a reply runs as: a worker's section names it; the primary's says it leads. */
const botOf = (c: Call) => /You are (\w+), one of the user's bots/.exec(systemOf(c))?.[1] ?? 'Tomo'
/** What the reply answers: the last block, a bot's message unwrapped. */
const asked = (c: Call) => {
  const last = c.prompt.at(-1)?.text ?? ''
  return /<from_bot [^>]*>\n([\s\S]*)\n<\/from_bot>/.exec(last)?.[1] ?? last
}
const promptOf = (c: Call) => c.prompt.map((b) => b.text ?? '').join('\n---\n')

/** Gates a script can wait on (`gate <name>`), opened by the test. */
const gates = new Map<string, { promise: Promise<void>; open: () => void }>()
const gate = (name: string) => {
  let g = gates.get(name)
  if (!g) {
    let open = () => {}
    const promise = new Promise<void>((r) => (open = r))
    gates.set(name, (g = { promise, open }))
  }
  return g
}

/**
 * Every bot, scripted. A message is read line by line:
 *   start <Bot> | <task>      start_job
 *   ask <Bot> | <text>        message
 *   tell <job> [to <Bot>] | <text>  message to that job (by id or title), everyone on it when no bot
 *   try wait                  calls the wait tool there used to be
 *   open job                  start_job, from wherever it runs
 *   list                      list_jobs
 *   create {json} / edit {json}  create_bot / edit_bot with that input
 *   approve {json}            approve_for_user with that input
 *   gate <name>               waits until the test opens it
 *   slow <name>               the same, said as work
 *   hold-<name>               anywhere in a report Tomo answers: its reply waits on that gate
 * Builder answers "Do the thing" with "No, you do it."; a worker told that asks Builder again.
 * Each reply ends saying what its tools said.
 */
const script: Script = async function* (t) {
  if (isAsk(t.call)) {
    // Tomo answering an approval for the user (agent/deputy.ts): yes, unless the request says deny-me.
    if (systemOf(t.call).includes('you may approve, on their behalf')) {
      const deny = /<request>[\s\S]*deny-me[\s\S]*<\/request>/.test(promptOf(t.call))
      yield* t.text(JSON.stringify({ approve: !deny, why: deny ? 'You never said I could pass this on.' : 'You let me approve this job.' }))
    } else yield* t.text('Named')
    yield t.result()
    return
  }
  const who = botOf(t.call)
  const said = asked(t.call)
  // A worker whose request Claude's API keeps failing.
  if (who !== 'Tomo' && said.trim() === 'fail 500') {
    yield* t.text('Looking into it.\n')
    yield* t.apiError('server_error', 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}')
    return
  }
  if (who === 'Builder' && said.trim() === 'Do the thing') {
    yield* t.text('No, you do it.')
    yield t.result()
    return
  }
  const out: string[] = []
  const say = (r: { permission: { behavior: string; message?: string }; result: { content: Array<{ text?: string }> } | null }) =>
    r.permission.behavior === 'deny' ? `denied: ${r.permission.message}` : (r.result?.content ?? []).map((c) => c.text ?? '').join('')
  // Tomo answering a bot (a report in its conversation) holds on what the report names.
  const hold = who === 'Tomo' && /^<from_bot /.test(t.call.prompt.at(-1)?.text ?? '') ? /\bhold-(\w+)/.exec(said)?.[1] : undefined
  if (hold) {
    yield* t.text('Tomo is on it.\n')
    await t.wait(gate(hold).promise)
    out.push(`${hold} released`)
  }
  // A worker's task (and Tomo's, in its own thread on a job) can carry several commands, joined with
  // ' ; '; told "No, you do it.", it asks again.
  const own = systemOf(t.call).includes('working on a task you handed yourself')
  const lines = who !== 'Tomo' && said.trim() === 'No, you do it.' ? ['ask Builder | Do the thing'] : said.split(who === 'Tomo' && !own ? '\n' : /\n| ; /)
  for (const line of lines.map((l) => l.trim()).filter(Boolean)) {
    let m: RegExpExecArray | null
    if ((m = /^start (\w+) \| (.+)$/.exec(line))) out.push(say(yield* t.tool('mcp__team__start_job', { bot: m[1], task: m[2], title: m[2] })))
    else if ((m = /^ask (\w+) \| (.+)$/.exec(line))) out.push(say(yield* t.tool('mcp__team__message', { to: m[1], text: m[2] })))
    else if ((m = /^tell (.+?)(?: to (\w+))? \| (.+)$/.exec(line))) out.push(say(yield* t.tool('mcp__team__message', { thread: m[1], ...(m[2] ? { to: m[2] } : {}), text: m[3] })))
    else if (line === 'try wait') out.push(say(yield* t.tool('mcp__team__wait', { timeout_seconds: 1 })))
    else if (line === 'open job') out.push(say(yield* t.tool('mcp__team__start_job', { bot: 'Builder', task: 'Something new' })))
    else if (line === 'list') out.push(say(yield* t.tool('mcp__team__list_jobs', {})))
    else if ((m = /^(create|edit) (\{.+\})$/.exec(line))) out.push(say(yield* t.tool(`mcp__team__${m[1]}_bot`, JSON.parse(m[2]!))))
    else if ((m = /^approve (\{.+\})$/.exec(line))) out.push(say(yield* t.tool('mcp__team__approve_for_user', JSON.parse(m[1]!))))
    else if ((m = /^(?:gate|slow) (\w+)/.exec(line))) {
      yield* t.text(`${who} is on it.\n`)
      await t.wait(gate(m[1]!).promise)
      out.push(`${m[1]} finished`)
    } else if (!hold || line !== said.trim()) out.push(line)
  }
  yield* t.text(`${who} done: ${out.join(' / ')}`)
  yield t.result()
}

/** A fresh data folder; or `dir` as an earlier run left it (the app started again). */
const setup = (dir?: string) => {
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'chat-v2-team-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ titleModel: '', memoryModel: '', systemPrompt: 'Be a fox.' }))
  }
  const events: StreamEvent[] = []
  const fake = fakeQuery(script)
  const paths = AppPaths.layer(dir)
  const base = Layer.mergeAll(Db.layer(join(dir, 'chat.db')), SettingsStore.layer({ encrypt: (s) => s, decrypt: (s) => s }).pipe(Layer.provide(paths)), paths)
  const agent = Agent.layer({ query: fake.query, sessionsDir: join(dir, 'sessions'), chatgptToken: async () => 'chatgpt-token', cwd: dir, clientApp: 'tomo/test' })
  const computer = ComputerUse.layer({ platform: null, overlay: noOverlay, remember: async () => {} })
  const providers = Layer.mergeAll(agent, Attachments.layer, computer).pipe(Layer.provideMerge(base))
  const broadcaster = Layer.succeed(Broadcaster, Broadcaster.of({ send: (e) => void events.push(e) }))
  const browser = Layer.succeed(Browser, {} as never)
  const chat = Chat.layer.pipe(Layer.provide(providers), Layer.provide(broadcaster), Layer.provide(browser))
  const jobs = Jobs.layer.pipe(Layer.provideMerge(chat), Layer.provide(providers), Layer.provide(broadcaster))
  const team = Team.layer.pipe(Layer.provide(Layer.mergeAll(chat, providers)), Layer.provide(broadcaster))
  const runtime = ManagedRuntime.make(Layer.mergeAll(jobs, team, providers))
  const run = <A, E>(eff: Effect.Effect<A, E, Jobs | Chat | Db | Team | ComputerUse | Attachments>) => runtime.runPromise(eff)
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
  /** Every post in a job's shared thread. */
  const posts = (title: string) =>
    d((x) => {
      const job = x.listJobs().find((j) => j.title === title)
      return job?.threadId ? x.activePath(x.getSession(job.threadId)!).map((n) => n.message).filter((m) => m.post) : []
    })
  const replies = () => fake.calls.filter((c) => !isAsk(c))
  const idle = () => d((x) => [x.primarySession(), ...x.listSessions()].every((s) => x.streamingIds(s.id).length === 0))
  /** The primary's conversation. */
  const conversation = async () => (await run(Jobs.use((j) => j.primary))).path
  /** Tomo's replies in its own conversation (to reports and messages). */
  const tomoAnswers = () => replies().filter((c) => botOf(c) === 'Tomo' && /<from_bot /.test(c.prompt.at(-1)?.text ?? ''))
  return { dir, runtime, run, d, until, addBot, send, posts, replies, events, idle, conversation, tomoAnswers }
}

type T = ReturnType<typeof setup>
const name = (bots: Bot[], id: string | null) => bots.find((b) => b.id === id)?.name
const postsAre = (bots: Bot[], ps: Message[]) => ps.map((p) => [p.post!.kind, name(bots, p.authorBotId), name(bots, p.post!.to), p.post!.state])
/** The primary's conversation as [role, who, kind, first line] rows. */
const shape = async (t: T) => {
  const bots = await t.d((x) => x.listBots())
  return (await t.conversation()).map((n) => [n.message.role, name(bots, n.message.authorBotId) ?? 'user', n.message.post?.kind ?? null, n.message.content.split('\n').at(-1)!])
}

describe('the team tools', () => {
  test("Tomo's chat always has the team tools; a job's thread gets them once there is a worker; no wait tool", async () => {
    const t = setup()
    await t.send('hello')
    await t.until(t.idle, 'first reply')
    expect(Object.keys(t.replies()[0]!.options.mcpServers ?? {})).toContain('team')
    expect(systemOf(t.replies()[0]!)).toContain('You have no other bots yet: hand work to yourself.')
    // A job's thread, with Tomo the only bot: nobody to talk to there.
    const { thread } = await t.d((x) => x.createJob({ title: 'Solo', botId: 'tomo' }))
    const sayInJob = async (text: string) => {
      const parentId = await t.d((x) => x.activePath(x.getSession(thread.id)!).at(-1)?.message.id ?? thread.rootId)
      await t.run(Chat.use((c) => c.send({ sessionId: thread.id, parentId, text, attachmentIds: [] })))
    }
    await sayInJob('on my own')
    await t.until(t.idle, 'the reply in the job')
    expect(Object.keys(t.replies()[1]!.options.mcpServers ?? {})).not.toContain('team')
    expect(systemOf(t.replies()[1]!)).not.toContain('team of bots')

    await t.addBot({ name: 'Scout', instructions: 'Finds things out on the web.\nBe thorough.' })
    await t.send('try wait')
    await t.until(t.idle, 'third reply')
    const third = t.replies()[2]!
    expect(Object.keys(third.options.mcpServers ?? {})).toContain('team')
    expect(systemOf(third)).toContain('You lead a team of bots')
    expect(systemOf(third)).toContain('- Scout: Finds things out on the web. (tools: none beyond memory and notes)')
    // Nobody waits: the tool is gone, and the instructions say the answer comes as a turn.
    expect(systemOf(third)).toContain('select:mcp__team__start_job,mcp__team__message,mcp__team__list_jobs,mcp__team__create_bot,mcp__team__edit_bot"')
    expect(systemOf(third)).not.toMatch(/\bwait\(/)
    expect(systemOf(third)).toContain("don't track it or wait for it")
    expect(systemOf(third)).toContain("don't repeat it")
    const said = (await t.conversation()).at(-1)!.message.content
    expect(said).toMatch(/Tomo done: .*wait/i)
    expect(said).toContain('not found')
    // With a worker, the job's thread has them too.
    await sayInJob('together now')
    await t.until(t.idle, 'the second reply in the job')
    expect(Object.keys(t.replies()[3]!.options.mcpServers ?? {})).toContain('team')
    await t.runtime.dispose()
  })

  test("start_job opens a job for a worker; its report arrives in the primary's conversation as a turn, which Tomo answers", async () => {
    const t = setup()
    const scout = await t.addBot({ name: 'Scout' })
    await t.send('start Scout | Find the cheapest flight')
    await t.until(async () => t.tomoAnswers().length === 1, "Tomo's answer to the report")
    await t.until(t.idle, 'all replies')
    const bots = await t.d((x) => x.listBots())
    const job = (await t.d((x) => x.listJobs())).find((j) => j.title === 'Find the cheapest flight')!
    // Owned by the bot doing it; the primary answers on its shared thread.
    expect(job.ownerBotId).toBe(scout.id)
    expect((await t.d((x) => x.getSession(job.threadId!)))!.botId).toBe('tomo')
    // The shared thread keeps the record: the task and the report.
    expect(postsAre(bots, await t.posts(job.title))).toEqual([
      ['task', 'Tomo', 'Scout', null],
      ['report', 'Scout', 'Tomo', null]
    ])
    // The worker's own thread: its own session, the task as a turn from Tomo.
    const detail = await t.run(Team.use((x) => x.detail(job.id)))
    expect(detail.bots.map((b) => [name(bots, b.botId), !!b.threadId])).toEqual([
      ['Scout', true],
      ['Tomo', false]
    ])
    const worker = await t.d((x) => x.getSession(detail.bots[0]!.threadId!)!)
    expect(worker).toMatchObject({ kind: 'worker', botId: scout.id, jobId: job.id, title: job.title })
    const path = await t.d((x) => x.activePath(worker).map((n) => n.message))
    expect(path.map((m) => [m.role, name(bots, m.authorBotId), m.post?.kind ?? null])).toEqual([
      ['user', 'Tomo', 'task'],
      ['assistant', 'Scout', null]
    ])
    const scoutCall = t.replies().find((c) => botOf(c) === 'Scout')!
    expect(scoutCall.prompt.at(-1)!.text).toBe('<from_bot name="Tomo" kind="task">\nFind the cheapest flight\n</from_bot>')
    expect(systemOf(scoutCall)).toContain("You can't open jobs")
    expect(systemOf(scoutCall)).toContain('end your reply there: its answer arrives as your next turn')
    expect(systemOf(scoutCall)).not.toMatch(/\bwait\(/)
    expect(systemOf(scoutCall)).not.toContain("this conversation is one job's thread")
    // A worker writes by the same rules (unslop) as Tomo: its reply is the report Tomo passes on.
    expect(systemOf(scoutCall)).toContain(WRITING_GUIDELINES)

    // In the primary's conversation: the report once, as a turn from Scout about the job, then Tomo's answer.
    const primaryId = (await t.d((x) => x.primarySession())).id
    const conversation = await t.conversation()
    expect(await shape(t)).toEqual([
      ['user', 'user', null, 'start Scout | Find the cheapest flight'],
      ['assistant', 'Tomo', null, expect.stringContaining('Tomo done: Opened the job “Find the cheapest flight”')],
      ['user', 'Scout', 'report', 'Scout done: Find the cheapest flight'],
      ['assistant', 'Tomo', null, 'Tomo done: Scout done: Find the cheapest flight']
    ])
    const [turn, answer] = conversation.slice(2)
    expect(turn!.message).toMatchObject({ sessionId: primaryId, authorBotId: scout.id, post: { kind: 'report', to: 'tomo', state: null } })
    expect(turn!.jobId).toBe(job.id)
    expect(answer!.jobId).toBe(job.id)
    expect(answer!.message.sessionId).toBe(primaryId)
    // Tomo was told who reported, about which job, and how to answer it.
    const tomo = t.tomoAnswers()[0]!
    expect(tomo.prompt.at(-1)!.text).toBe(`<from_bot name="Scout" kind="report" job="Find the cheapest flight" job_id="${job.id}">\nScout done: Find the cheapest flight\n</from_bot>`)
    expect(Object.keys(tomo.options.mcpServers ?? {})).toContain('team')
    expect(systemOf(tomo)).toContain('it arrives in your conversation with the user as a turn of its own')
    // The user's message made no job of its own: the only job is the one handed off.
    expect((await t.d((x) => x.listJobs())).map((j) => j.title)).toEqual(['Find the cheapest flight'])
    expect(conversation.every((n) => n.message.sessionId === primaryId)).toBe(true)
    expect(t.events.some((e) => e.type === 'thread' && e.sessionId === primaryId)).toBe(true)
    // Scout is done; Tomo idle.
    const presence = await t.run(Team.use((x) => x.presence))
    expect(presence).toEqual({ tomo: 'idle', [scout.id]: 'done' })
    await t.runtime.dispose()
  })

  test('list_jobs shows the jobs and their bots', async () => {
    const t = setup()
    await t.addBot({ name: 'Scout' })
    await t.send('start Scout | Check the weather\nlist')
    await t.until(async () => t.tomoAnswers().length === 1, "Tomo's answer to the report")
    await t.until(t.idle, 'replies', 8000)
    // Tomo's first reply, in its chat: the hand-off and the list.
    const said = (await t.conversation()).find((n) => n.message.role === 'assistant' && !n.message.post)!.message.content
    expect(said).toContain("You don't need to wait or check on it")
    expect(said).toMatch(/Open jobs:\n- Check the weather \[id [^\]]+\] · owner Scout · bots: Scout \(\w+\), Tomo \(\w+\)/)
    await t.runtime.dispose()
  })

  test('a report arriving while Tomo is mid-reply waits, and is answered after', async () => {
    const t = setup()
    await t.addBot({ name: 'Scout' })
    await t.addBot({ name: 'Builder' })
    await t.send('start Scout | hold-tomo1\nstart Builder | slow b1')
    // Scout reports at once; Tomo's answer to it runs until the test lets it go.
    await t.until(async () => t.tomoAnswers().length === 1, "Tomo starts answering Scout's report")
    gate('b1').open()
    await t.until(async () => (await t.posts('slow b1')).some((p) => p.post?.kind === 'report'), "Builder's report")
    await new Promise((r) => setTimeout(r, 100))
    // Builder's report is in Tomo's conversation, held: no reply for it yet.
    expect(t.tomoAnswers()).toHaveLength(1)
    let rows = await shape(t)
    expect(rows.at(-1)).toEqual(['user', 'Builder', 'report', 'Builder done: b1 finished'])
    expect(rows.at(-2)).toEqual(['assistant', 'Tomo', null, 'Tomo is on it.'])
    const primary = await t.d((x) => x.primarySession())
    expect(await t.d((x) => unanswered(x.activePath(primary)))).toBe(true)
    gate('tomo1').open()
    await t.until(async () => t.tomoAnswers().length === 2, 'Tomo answers the held report once its reply ends')
    await t.until(t.idle, 'replies')
    rows = await shape(t)
    expect(rows.slice(2)).toEqual([
      ['user', 'Scout', 'report', 'Scout done: hold-tomo1'],
      ['assistant', 'Tomo', null, 'Tomo done: tomo1 released'],
      ['user', 'Builder', 'report', 'Builder done: b1 finished'],
      ['assistant', 'Tomo', null, 'Tomo done: Builder is on it. / Builder done: b1 finished']
    ])
    await t.runtime.dispose()
  })

  test("a user message while Tomo is mid-reply is queued, not refused; two queued are answered by one reply", async () => {
    const t = setup()
    await t.send('slow q1')
    await t.until(async () => t.replies().length === 1, 'the first reply runs')
    // Two more while it runs: neither is refused, neither starts a reply.
    await t.send('First follow-up')
    const view = await t.send('Second follow-up')
    expect(view.session.kind).toBe('primary')
    await new Promise((r) => setTimeout(r, 50))
    expect(t.replies()).toHaveLength(1)
    const thread = await t.d((x) => x.primarySession())
    let path = await t.d((x) => x.activePath(thread).map((n) => n.message))
    expect(path.map((m) => [m.role, m.status, m.role === 'user' ? m.content : ''])).toEqual([
      ['user', 'complete', 'slow q1'],
      ['assistant', 'streaming', ''],
      ['user', 'complete', 'First follow-up'],
      ['user', 'complete', 'Second follow-up']
    ])
    // Both show in the primary's conversation, waiting.
    expect((await t.conversation()).map((n) => n.message.content.trim())).toEqual(['slow q1', 'Tomo is on it.', 'First follow-up', 'Second follow-up'])
    gate('q1').open()
    await t.until(async () => t.replies().length === 2, 'the queued messages are answered')
    await t.until(t.idle, 'replies')
    expect(t.replies()).toHaveLength(2)
    const answer = t.replies()[1]!
    expect(promptOf(answer)).toContain('<user>\nFirst follow-up\n</user>')
    expect(answer.prompt.at(-1)!.text).toBe('Second follow-up')
    path = await t.d((x) => x.activePath(thread).map((n) => n.message))
    expect(path.map((m) => [m.role, m.content.split('\n').at(-1)])).toEqual([
      ['user', 'slow q1'],
      ['assistant', 'Tomo done: q1 finished'],
      ['user', 'First follow-up'],
      ['user', 'Second follow-up'],
      ['assistant', 'Tomo done: Second follow-up']
    ])
    expect((await t.conversation()).map((n) => n.message.content.split('\n').at(-1))).toEqual([
      'slow q1',
      'Tomo done: q1 finished',
      'First follow-up',
      'Second follow-up',
      'Tomo done: Second follow-up'
    ])
    expect(await t.d((x) => x.listJobs())).toEqual([])
    await t.runtime.dispose()
  })

  test("held turns are answered at startup, and a worker gets only the posts it didn't", async () => {
    const first = setup()
    const scout = await first.addBot({ name: 'Scout' })
    await first.send('start Scout | Map the route')
    await first.until(async () => first.tomoAnswers().length === 1, "Tomo's answer to the report")
    await first.until(first.idle, 'replies')
    const job = (await first.d((x) => x.listJobs())).find((j) => j.title === 'Map the route')!
    const scoutThread = (await first.d((x) => x.workerThread(job.id, scout.id)))!
    // As a quit can leave things: a message held in Tomo's conversation, and a post made for Scout
    // that never reached its thread.
    await first.d((x) => {
      const primary = x.primarySession()
      const held = x.insertMessage({ sessionId: primary.id, parentId: x.activePath(primary).at(-1)!.message.id, role: 'user', content: 'Held over the restart', status: 'complete' })
      x.markVia(held.id, primary.id)
      x.appendPost({ threadId: job.threadId!, authorBotId: 'tomo', text: 'Also the scenic way', post: { kind: 'message', to: scout.id, state: null } })
    })
    await first.runtime.dispose()

    const t = setup(first.dir)
    expect(await t.run(Team.use((x) => x.resume))).toBe(2)
    await t.until(async () => t.tomoAnswers().length === 1, "Scout's second report reaches Tomo")
    await t.until(t.idle, 'replies')
    // Scout answered the post it never got, and only that: its task wasn't handed over again.
    const scoutCalls = t.replies().filter((c) => botOf(c) === 'Scout')
    expect(scoutCalls.map((c) => asked(c))).toEqual(['Also the scenic way'])
    const bots = await t.d((x) => x.listBots())
    expect((await t.d((x) => x.activePath(scoutThread))).map((n) => [n.message.role, name(bots, n.message.authorBotId), n.message.content.split('\n').at(-1)])).toEqual([
      ['user', 'Tomo', 'Map the route'],
      ['assistant', 'Scout', 'Scout done: Map the route'],
      ['user', 'Tomo', 'Also the scenic way'],
      ['assistant', 'Scout', 'Scout done: Also the scenic way']
    ])
    // The held message got its answer in Tomo's conversation.
    const tomoCalls = t.replies().filter((c) => botOf(c) === 'Tomo' && c.prompt.at(-1)?.text === 'Held over the restart')
    expect(tomoCalls).toHaveLength(1)
    expect((await t.conversation()).map((n) => n.message.content.split('\n').at(-1))).toContain('Tomo done: Held over the restart')
    // A second start finds nothing left to do.
    expect(await t.run(Team.use((x) => x.resume))).toBe(0)
    await t.runtime.dispose()
  })

  test("workers can't open jobs, and post only in their own", async () => {
    const t = setup()
    await t.addBot({ name: 'Scout' })
    await t.addBot({ name: 'Builder' })
    await t.send('start Scout | open job')
    await t.until(async () => (await t.posts('open job')).some((p) => p.post?.kind === 'report'), 'the report')
    await t.until(t.idle, 'replies')
    const report = (await t.posts('open job')).at(-1)!
    expect(report.content).toContain('Error: Only Tomo, the primary bot, opens jobs')
    expect((await t.d((x) => x.listJobs())).map((j) => j.title)).toEqual(['open job'])
    await t.runtime.dispose()
  })

  test('a worker asking a worker with more access is held for the user, then passed on; it reports once the answer is in', async () => {
    const t = setup()
    const scout = await t.addBot({ name: 'Scout', modules: [] })
    const builder = await t.addBot({ name: 'Builder', modules: ['computer'] })
    const waiting = () => t.run(ComputerUse.use((c) => Effect.sync(c.waiting)))
    await t.send('start Scout | ask Builder | Write the notes file')
    await t.until(async () => (await waiting())?.kind === 'approval', 'the approval card')
    const card = (await waiting())!
    expect(card.kind === 'approval' && card.title).toBe('Scout asks Builder to do what Scout can’t')
    expect(card.kind === 'approval' && card.detail).toContain('Write the notes file')
    expect(card.kind === 'approval' && card.detail).toContain('Builder may ')
    // It shows in Scout's reply, in Scout's own thread; Scout is waiting for the user.
    const scoutThread = await t.d((x) => x.workerThread(x.listJobs().find((j) => j.title.startsWith('ask Builder'))!.id, scout.id)!)
    expect(card.sessionId).toBe(scoutThread.id)
    expect((await t.run(Team.use((x) => x.presence)))[scout.id]).toBe('waiting')
    const jobTitle = await t.d((x) => x.listJobs().find((j) => j.ownerBotId === scout.id)!.title)
    expect(postsAre(await t.d((x) => x.listBots()), await t.posts(jobTitle)).at(-1)).toEqual(['message', 'Scout', 'Builder', 'held'])
    // Nothing reached Builder yet.
    expect(await t.d((x) => x.workerThread(x.listJobs().find((j) => j.title === jobTitle)!.id, builder.id))).toBeUndefined()

    await t.run(ComputerUse.use((c) => c.approve(card.id, true)))
    await t.until(async () => (await t.posts(jobTitle)).some((p) => p.post?.kind === 'report' && p.post.to === 'tomo'), "Scout's report")
    await t.until(t.idle, 'replies')
    const bots = await t.d((x) => x.listBots())
    // Scout's reply that asked Builder didn't report; its reply to Builder's answer did.
    expect(postsAre(bots, await t.posts(jobTitle))).toEqual([
      ['task', 'Tomo', 'Scout', null],
      ['message', 'Scout', 'Builder', null],
      ['report', 'Builder', 'Scout', null],
      ['report', 'Scout', 'Tomo', null]
    ])
    expect((await t.posts(jobTitle)).at(-1)!.content).toBe('Scout done: Builder done: Write the notes file')
    const scoutCalls = t.replies().filter((c) => botOf(c) === 'Scout')
    expect(scoutCalls).toHaveLength(2)
    expect(scoutCalls[0]!.prompt.at(-1)!.text).toContain('<from_bot name="Tomo" kind="task">')
    expect(scoutCalls[1]!.prompt.at(-1)!.text).toBe('<from_bot name="Builder" kind="report">\nBuilder done: Write the notes file\n</from_bot>')
    // Builder ran under its own rules, in its own thread, once.
    expect(t.replies().filter((c) => botOf(c) === 'Builder')).toHaveLength(1)
    // Tomo heard one report, Scout's final one.
    expect(t.tomoAnswers()).toHaveLength(1)
    await t.runtime.dispose()
  })

  test('told in the user’s own words, Tomo approves for them on a job; what it won’t approve still asks them', async () => {
    const t = setup()
    const scout = await t.addBot({ name: 'Scout', modules: [] })
    const builder = await t.addBot({ name: 'Builder', modules: ['computer'] })
    const waiting = () => t.run(ComputerUse.use((c) => Effect.sync(c.waiting)))
    await t.send('start Scout | gate first ; ask Builder | Write the notes file ; gate second ; ask Builder | deny-me now')
    const job = await (async () => {
      await t.until(async () => (await t.d((x) => x.listJobs())).length === 1, 'the job')
      return (await t.d((x) => x.listJobs()))[0]!
    })()
    expect(job.approvesForUser).toBeNull()

    // Words the user never wrote don't turn it on; theirs, quoted, do.
    // A JSON escape: the words reach the tool, but the message never has them as written.
    const bs = String.fromCharCode(92)
    await t.send(`Approve stuff for me on that job, please
approve {"thread":"${job.id}","user_words":"approve ${bs}u0065verything forever"}`)
    await t.until(async () => (await t.conversation()).at(-1)!.message.content.includes('Tomo done'), "Tomo's first try")
    expect((await t.conversation()).at(-1)!.message.content).toContain('Error: Turn this on only when the user has told you')
    expect((await t.d((x) => x.getJob(job.id)))!.approvesForUser).toBeNull()
    await t.send(`Approve stuff for me on that job, please
approve {"thread":"${job.id}","user_words":"approve stuff for me on that job"}`)
    await t.until(async () => (await t.d((x) => x.getJob(job.id)))!.approvesForUser !== null, 'the grant')
    expect((await t.d((x) => x.getJob(job.id)))!.approvesForUser).toBe('approve stuff for me on that job')
    await t.until(async () => (await t.conversation()).at(-1)!.message.content.includes('You now approve for the user'), "Tomo's reply")
    expect((await t.conversation()).at(-1)!.message.content).toContain('Tomo approves for you on')

    // Scout asks Builder for more than it may do: Tomo approves it, no card, and Scout's reply says so.
    gate('first').open()
    await t.until(async () => !!(await t.d((x) => x.workerThread(job.id, builder.id))), "Builder's thread")
    expect(await waiting()).toBeNull()

    // What Tomo won't approve goes to the user's card, with its reason.
    gate('second').open()
    await t.until(async () => (await waiting())?.kind === 'approval', 'the card')
    const card = (await waiting())!
    expect(card.kind === 'approval' && card.detail).toContain('Tomo left this one to you: You never said I could pass this on.')
    await t.run(ComputerUse.use((c) => c.approve(card.id, true)))
    await t.until(t.idle, 'replies')
    // Scout's reply says Tomo approved the first for the user, and why; the second was the user's.
    const scoutThread = (await t.d((x) => x.workerThread(job.id, scout.id)))!
    const said = (await t.d((x) => x.activePath(x.getSession(scoutThread.id)!).map((n) => n.message.content))).join(' ')
    expect(said.match(/Tomo approved for you/g)).toHaveLength(1)
    expect(said).toContain('You let me approve this job.')

    // The user takes it back.
    await t.d((x) => x.setJobApprover(job.id, null))
    expect((await t.d((x) => x.getJob(job.id)))!.approvesForUser).toBeNull()
    await t.runtime.dispose()
  })

  test('told to approve for them in general, Tomo approves on every new job too, until they take it back', async () => {
    const t = setup()
    const scout = await t.addBot({ name: 'Scout', modules: [] })
    await t.addBot({ name: 'Builder', modules: ['computer'] })
    const waiting = () => t.run(ComputerUse.use((c) => Effect.sync(c.waiting)))
    const primary = () => t.d((x) => x.primaryBot())

    // Said in Tomo's own chat, on no job: it holds everywhere.
    await t.send(`Approve things for me from now on
approve {"everywhere":true,"user_words":"approve things for me from now on"}`)
    await t.until(async () => (await primary()).approvesForUser !== null, 'the grant')
    expect((await primary()).approvesForUser).toBe('approve things for me from now on')
    expect(await t.d((x) => x.listJobs())).toHaveLength(0)

    // While Tomo decides, the reply shows that it is; the step after says it approved, and who did.
    const approving: string[] = []
    const off = await t.run(ComputerUse.use((c) => Effect.sync(() => c.onDoing((e) => e.doing?.approving && approving.push(`${e.doing.approving}: ${e.doing.label}`)))))

    // Two new jobs, each asking Builder for more than Scout may do: no card on either.
    for (const task of ['ask Builder | Write the notes file', 'ask Builder | Write the plan file']) {
      await t.send(`start Scout | ${task}`)
      await t.until(async () => (await t.posts(task)).some((p) => p.post?.kind === 'report'), `the report on “${task}”`)
      expect(await waiting()).toBeNull()
      const job = (await t.d((x) => x.listJobs())).find((j) => j.title === task)!
      expect(job.approvesForUser).toBeNull()
      const scoutThread = (await t.d((x) => x.workerThread(job.id, scout.id)))!
      const said = (await t.d((x) => x.activePath(x.getSession(scoutThread.id)!).map((n) => n.message.content))).join(' ')
      expect(said).toContain('Tomo approved for you')
      expect(said).toContain('"by":"Tomo"')
    }
    await t.until(t.idle, 'replies')
    off()
    expect(approving).toHaveLength(2)
    expect(approving.every((a) => a.startsWith('Tomo: '))).toBe(true)

    // Taken back: the next new job asks the user again.
    await t.send('Ask me again\napprove {"everywhere":true,"on":false}')
    await t.until(async () => (await primary()).approvesForUser === null, 'taken back')
    await t.send('start Scout | ask Builder | Write the last file')
    await t.until(async () => (await waiting())?.kind === 'approval', 'the card')
    const card = (await waiting())!
    await t.run(ComputerUse.use((c) => c.approve(card.id, true)))
    await t.until(t.idle, 'replies')
    await t.runtime.dispose()
  })

  test('only the primary keeps the standing approval: words said to one primary do not pass to the next', async () => {
    const t = setup()
    const scout = await t.addBot({ name: 'Scout', modules: [] })
    await t.d((x) => x.setStandingApprover('approve things for me'))
    expect((await t.d((x) => x.primaryBot())).approvesForUser).toBe('approve things for me')
    expect((await t.d((x) => x.getBot(scout.id)))!.approvesForUser).toBeNull()
    await t.d((x) => x.setPrimary(scout.id))
    expect((await t.d((x) => x.primaryBot())).approvesForUser).toBeNull()
    expect((await t.d((x) => x.listBots())).every((b) => b.approvesForUser === null)).toBe(true)
    await t.runtime.dispose()
  })

  test('denied, the request never reaches the other worker', async () => {
    const t = setup()
    await t.addBot({ name: 'Scout', modules: [] })
    const builder = await t.addBot({ name: 'Builder', modules: ['browser'] })
    const waiting = () => t.run(ComputerUse.use((c) => Effect.sync(c.waiting)))
    await t.send('start Scout | ask Builder | Click buy')
    await t.until(async () => (await waiting())?.kind === 'approval', 'the approval card')
    const card = (await waiting())!
    await t.run(ComputerUse.use((c) => c.approve(card.id, false)))
    await t.until(async () => (await t.posts('ask Builder | Click buy')).some((p) => p.post?.kind === 'report'), "Scout's report")
    await t.until(t.idle, 'replies')
    const ps = await t.posts('ask Builder | Click buy')
    expect(ps.map((p) => [p.post!.kind, p.post!.state])).toEqual([
      ['task', null],
      ['message', 'declined'],
      ['report', null]
    ])
    expect(ps.at(-1)!.content).toContain("Error: The user didn't approve passing this on to Builder")
    expect(await t.d((x) => x.workerThread(x.listJobs().find((j) => j.title === 'ask Builder | Click buy')!.id, builder.id))).toBeUndefined()
    await t.runtime.dispose()
  })

  test('the primary delegates freely, even to a worker with more access; a worker with less asks no one', async () => {
    const t = setup()
    await t.addBot({ name: 'Builder', modules: ['computer', 'browser'], rules: { 'files.write': 'allow' } })
    await t.send('start Builder | Write the report')
    await t.until(async () => (await t.posts('Write the report')).some((p) => p.post?.kind === 'report'), 'the report')
    expect(await t.run(ComputerUse.use((c) => Effect.sync(c.waiting)))).toBeNull()
    await t.until(t.idle, 'replies')
    await t.runtime.dispose()
  })

  test('workers run in parallel, each in its own session', async () => {
    const t = setup()
    const scout = await t.addBot({ name: 'Scout' })
    const builder = await t.addBot({ name: 'Builder' })
    await t.send('start Scout | slow a\nstart Builder | slow b')
    await t.until(async () => (await t.run(Chat.use((c) => Effect.sync(c.running)))).filter((r) => r.botId !== 'tomo').length === 2, 'both workers running')
    const running = await t.run(Chat.use((c) => Effect.sync(c.running)))
    expect(new Set(running.filter((r) => r.botId !== 'tomo').map((r) => r.botId))).toEqual(new Set([scout.id, builder.id]))
    const presence = await t.run(Team.use((x) => x.presence))
    expect(presence[scout.id]).toBe('thinking')
    expect(presence[builder.id]).toBe('thinking')
    const sessions = t.replies().filter((c) => botOf(c) !== 'Tomo').map((c) => c.session)
    expect(new Set(sessions).size).toBe(2)
    gate('a').open()
    gate('b').open()
    await t.until(async () => (await t.posts('slow a')).length === 2 && (await t.posts('slow b')).length === 2, 'both reports')
    await t.until(async () => t.tomoAnswers().length === 2, 'Tomo answers both')
    await t.until(t.idle, 'replies')
    const conversation = (await t.conversation()).map((n) => n.message)
    expect(conversation.filter((m) => m.post?.kind === 'report').map((m) => m.content.split('\n').at(-1)).sort()).toEqual(['Builder done: b finished', 'Scout done: a finished'])
    await t.runtime.dispose()
  })

  test("a job Tomo hands itself runs in its own thread; a worker's answer comes back there, and Tomo's report to its chat", async () => {
    const t = setup()
    const scout = await t.addBot({ name: 'Scout' })
    await t.send('start yourself | ask Scout | Check the map\nstart myself | open job')
    const reported = async (title: string) => (await t.posts(title)).some((p) => p.post?.kind === 'report' && p.post.to === 'tomo' && p.authorBotId === 'tomo')
    await t.until(async () => (await reported('ask Scout | Check the map')) && (await reported('open job')), "both of Tomo's own reports", 10_000)
    await t.until(t.idle, 'replies', 10_000)
    const bots = await t.d((x) => x.listBots())
    const jobs = await t.d((x) => x.listJobs())
    const map = jobs.find((j) => j.title === 'ask Scout | Check the map')!
    expect(map.ownerBotId).toBe('tomo')
    const own = (await t.d((x) => x.workerThread(map.id, 'tomo')))!
    expect(own.kind).toBe('worker')
    // In its own thread Tomo works as a worker does: it asked Scout, ended there, and Scout's answer
    // came back to this thread (not to the chat), where Tomo's reply to it is the report.
    expect((await t.d((x) => x.activePath(own))).map((n) => [n.message.role, name(bots, n.message.authorBotId), n.message.post?.kind ?? null])).toEqual([
      ['user', 'Tomo', 'task'],
      ['assistant', 'Tomo', null],
      ['user', 'Scout', 'report'],
      ['assistant', 'Tomo', null]
    ])
    const ownCalls = t.replies().filter((c) => systemOf(c).includes('working on a task you handed yourself'))
    expect(systemOf(ownCalls[0]!)).toContain('This is your own thread on a job you handed yourself.')
    expect(systemOf(ownCalls[0]!)).not.toContain('You lead a team')
    expect(postsAre(bots, await t.posts(map.title))).toEqual([
      ['task', 'Tomo', 'Tomo', null],
      ['message', 'Tomo', 'Scout', null],
      ['report', 'Scout', 'Tomo', null],
      ['report', 'Tomo', 'Tomo', null]
    ])
    expect((await t.d((x) => x.workerThread(map.id, scout.id)))?.kind).toBe('worker')
    // From its own thread it opens no jobs.
    expect((await t.posts('open job')).at(-1)!.content).toContain("Error: You're working on a job in its own thread")
    expect(jobs.map((j) => j.title).sort()).toEqual(['ask Scout | Check the map', 'open job'])
    // Tomo's chat: the hand-off, then its two reports as turns from itself, each answered once.
    const rows = (await shape(t)).filter((r) => r[1] === 'Tomo' && r[2] === 'report')
    expect(rows.map((r) => r[3]).sort()).toEqual([
      "Tomo done: Error: You're working on a job in its own thread: do the work here, or ask one of your bots on this job with message. If it needs a job of its own, say so in your report.",
      'Tomo done: Scout done: Check the map'
    ])
    expect((await t.conversation()).filter((n) => n.message.role === 'assistant' && !n.message.post)).toHaveLength(3)
    await t.runtime.dispose()
  })

  test("Tomo's message to a job it handed itself steers its own thread mid-reply, once, and restarts it when done", async () => {
    const t = setup()
    // A worker on the team, so the job's threads get the team tools.
    await t.addBot({ name: 'Scout' })
    await t.send('start yourself | slow s1 ; list')
    const ownThread = async () => {
      const job = (await t.d((x) => x.listJobs()))[0]
      return job ? ((await t.d((x) => x.workerThread(job.id, 'tomo'))) ?? null) : null
    }
    const ownCalls = () => t.replies().filter((c) => systemOf(c).includes('working on a task you handed yourself'))
    await t.until(async () => ownCalls().length === 1 && !!(await ownThread()), 'its own thread runs')
    const job = (await t.d((x) => x.listJobs()))[0]!
    // Mid-reply (waiting on s1): a correction from Tomo's chat, to everyone on the job.
    await t.send(`tell ${job.id} | Use the blue map`)
    const chatReply = async () => {
      const last = (await t.conversation()).at(-1)!.message
      return last.role === 'assistant' && last.status === 'complete' && last.content.includes('Posted') ? last.content : null
    }
    await t.until(async () => (await chatReply()) !== null, "Tomo's chat reply")
    const told = (await chatReply())!
    expect(told).toContain(`Posted to everyone on the job in “${job.title}”.`)
    expect(told).toContain('Your own thread on the job is mid-reply: it gets this with the result of its next tool call')
    gate('s1').open()
    await t.until(async () => (await t.posts(job.title)).some((p) => p.post?.kind === 'report'), "the own thread's report")
    await t.until(t.idle, 'replies')
    // The running reply took the correction in with its next tool result, and nothing answers it again.
    expect(ownCalls()).toHaveLength(1)
    const own = (await ownThread())!
    const path = (await t.d((x) => x.activePath(own))).map((n) => n.message)
    expect(path.map((m) => [m.role, m.post?.kind ?? null, m.post?.state ?? null])).toEqual([
      ['user', 'task', null],
      ['assistant', null, null],
      ['user', 'message', 'steered']
    ])
    expect(path[1]!.content).toContain('While you were working, this came for you in this thread.')
    expect(path[1]!.content).toContain('<from_bot name="Tomo" kind="message">\nUse the blue map\n</from_bot>')
    expect(await t.d((x) => unanswered(x.activePath(own)))).toBe(false)
    // Done now: another message starts it again, in the same thread.
    await t.send(`tell ${job.id} to Tomo | Now check the red one`)
    await t.until(async () => ownCalls().length === 2, 'the own thread starts again')
    await t.until(t.idle, 'replies')
    expect(asked(ownCalls()[1]!)).toBe('Now check the red one')
    expect((await t.d((x) => x.activePath(own))).at(-1)!.message.content).toBe('Tomo done: Now check the red one')
    await t.runtime.dispose()
  })

  test("a worker's reply failing on OpenAI's API reports why, and how to pick it up again", async () => {
    const t = setup()
    await t.addBot({ name: 'Scout' })
    await t.send('start Scout | fail 500')
    await t.until(async () => t.tomoAnswers().length === 1, "Tomo's answer to the report")
    await t.until(t.idle, 'replies')
    const report = (await t.conversation()).find((n) => n.message.post?.kind === 'report')!.message.content
    expect(report).toContain("Scout's reply stopped on an error: OpenAI's API had a server error (500). That's on OpenAI's side, not a problem with the task or a tool")
    expect(report).toContain('To pick it up, message Scout asking it to carry on: it continues from where it stopped.')
    expect(report).toContain('So far:\nLooking into it.')
    expect(report).not.toContain('{"type"')
    await t.runtime.dispose()
  })

  test('a message that would reach no one says so instead of posting', async () => {
    const t = setup()
    const { job } = await t.d((x) => x.createJob({ title: 'Solo', botId: 'tomo' }))
    await t.send(`tell ${job.id} | Anyone there?`)
    await t.until(t.idle, 'the reply')
    expect((await t.conversation()).at(-1)!.message.content).toContain('No one else is on “Solo”, so a message to everyone would reach no one.')
    expect(await t.posts('Solo')).toEqual([])
    await t.runtime.dispose()
  })

  test('a request bouncing between two bots is stopped, and the user told in the primary’s conversation', async () => {
    const t = setup()
    await t.addBot({ name: 'Scout' })
    await t.addBot({ name: 'Builder' })
    await t.send('start Scout | ask Builder | Do the thing')
    const title = 'ask Builder | Do the thing'
    await t.until(async () => (await t.posts(title)).some((p) => p.post?.state === 'stopped'), 'the bounce is stopped', 15000)
    await t.until(t.idle, 'replies')
    const bots = await t.d((x) => x.listBots())
    const ps = postsAre(bots, await t.posts(title))
    expect(ps).toEqual([
      ['task', 'Tomo', 'Scout', null],
      ['message', 'Scout', 'Builder', null],
      ['report', 'Builder', 'Scout', null],
      ['message', 'Scout', 'Builder', null],
      ['report', 'Builder', 'Scout', null],
      ['message', 'Scout', 'Builder', null],
      ['report', 'Builder', 'Scout', 'stopped'],
      ['report', 'Tomo', 'Tomo', null]
    ])
    // Builder answered three times; its third answer went no further.
    expect(t.replies().filter((c) => botOf(c) === 'Builder')).toHaveLength(3)
    expect(t.replies().filter((c) => botOf(c) === 'Scout')).toHaveLength(3)
    // The user sees the notice in Tomo's conversation, as a card; Tomo doesn't answer its own notice.
    const conversation = (await t.conversation()).map((n) => n.message)
    expect(conversation.some((m) => m.authorBotId === 'tomo' && m.post?.kind === 'report' && m.content.includes('Builder and Scout kept passing the same request back and forth'))).toBe(true)
    expect(t.tomoAnswers()).toHaveLength(0)
    await t.runtime.dispose()
  })
})

describe('what a worker makes goes with its report', () => {
  test("a screenshot a worker's reply saved is on its report: in the job's thread and in Tomo's conversation, where Tomo sees it", async () => {
    const t = setup()
    const scout = await t.addBot({ name: 'Scout', modules: ['browser'] })
    await t.send('start Scout | slow shot')
    // While Scout works, its reply saves a screenshot (what browser_screenshot with save does).
    const job = await (async () => {
      await t.until(async () => (await t.d((x) => x.listJobs())).length === 1, 'the job')
      return (await t.d((x) => x.listJobs()))[0]!
    })()
    const thread = await (async () => {
      await t.until(async () => !!(await t.d((x) => x.workerThread(job.id, scout.id))), "Scout's thread")
      return (await t.d((x) => x.workerThread(job.id, scout.id)))!
    })()
    await t.until(async () => (await t.d((x) => x.streamingIds(thread.id))).length === 1, "Scout's reply")
    const replyId = (await t.d((x) => x.streamingIds(thread.id)))[0]!
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])
    const shot = await t.run(Attachments.use((a) => a.add({ name: 'screenshot-120000.png', mime: 'image/png', data: png.buffer })))
    await t.d((x) => x.bindAttachments([shot.id], replyId))
    gate('shot').open()
    await t.until(async () => t.tomoAnswers().length === 1, "Tomo's answer to the report")
    await t.until(t.idle, 'all replies')

    const filesOf = (id: string) => t.d((x) => (x.storedAttachmentsFor([id]).get(id) ?? []).map((a) => [a.name, a.path]))
    const original = await filesOf(replyId)
    expect(original.map(([n]) => n)).toEqual(['screenshot-120000.png'])
    // The report in the job's shared thread and the turn in Tomo's conversation carry the same file.
    const report = (await t.posts(job.title)).find((p) => p.post?.kind === 'report')!
    expect(await filesOf(report.id)).toEqual(original)
    const turn = (await t.conversation()).find((n) => n.message.post?.kind === 'report')!.message
    expect(turn.attachments.map((a) => a.name)).toEqual(['screenshot-120000.png'])
    expect(await filesOf(turn.id)).toEqual(original)
    // Tomo's reply to the report was given the image with it.
    const answer = t.tomoAnswers()[0]!
    expect(answer.prompt.some((b) => b.type === 'image')).toBe(true)
    await t.runtime.dispose()
  })

  test('a report with nothing attached carries nothing', async () => {
    const t = setup()
    await t.addBot({ name: 'Scout' })
    await t.send('start Scout | Find a flight')
    await t.until(async () => t.tomoAnswers().length === 1, "Tomo's answer to the report")
    await t.until(t.idle, 'all replies')
    const turn = (await t.conversation()).find((n) => n.message.post?.kind === 'report')!.message
    expect(turn.attachments).toEqual([])
    expect(t.tomoAnswers()[0]!.prompt.some((b) => b.type === 'image')).toBe(false)
    await t.runtime.dispose()
  })
})

describe('the primary makes and changes bots, with the user’s OK', () => {
  const waiting = (t: T) => t.run(ComputerUse.use((c) => Effect.sync(c.waiting)))
  const card = async (t: T) => {
    await t.until(async () => (await waiting(t))?.kind === 'approval', 'the approval card')
    const w = (await waiting(t))!
    if (w.kind !== 'approval') throw new Error('not an approval')
    return w
  }
  const lastSaid = async (t: T) => (await t.conversation()).at(-1)!.message.content

  test('create_bot shows what it makes, and makes it only once approved; the window is told', async () => {
    const t = setup()
    const input = { name: 'Scout', instructions: 'Finds things out on the web.\nCites sources.', model: 'Luna', effort: 'low', tools: ['browser'], rules: { 'browser.act': 'ask' } }
    await t.send(`create ${JSON.stringify(input)}`)
    const c = await card(t)
    expect(c.title).toBe('Tomo wants to make a bot, “Scout”')
    expect(c.detail.split('\n')).toEqual([
      'Name: Scout',
      'Model: GPT-6 Luna',
      'Thinking: low',
      'Tools: Browser',
      'Browser · Click and type on pages: asks you',
      'Instructions: Finds things out on the web.',
      'Cites sources.'
    ])
    // Nothing made while the card waits.
    expect((await t.d((x) => x.listBots())).map((b) => b.name)).toEqual(['Tomo'])
    await t.run(ComputerUse.use((x) => x.approve(c.id, true)))
    await t.until(t.idle, 'the reply')
    const scout = (await t.d((x) => x.listBots())).find((b) => b.name === 'Scout')!
    expect(scout).toMatchObject({ isPrimary: false, model: 'gpt-6-luna', effort: 'low', modules: ['browser'], rules: { 'browser.act': 'ask' }, instructions: 'Finds things out on the web.\nCites sources.' })
    expect(t.events.some((e) => e.type === 'bots')).toBe(true)
    expect(await lastSaid(t)).toContain('Made the bot Scout')
    expect(await lastSaid(t)).toContain('::step {"tool":"team_bot","label":"Made the bot Scout"')
    // The next reply's roster has it.
    await t.send('hello')
    await t.until(t.idle, 'the next reply')
    expect(systemOf(t.replies().at(-1)!)).toContain('- Scout: Finds things out on the web. (tools: Browser)')
    await t.runtime.dispose()
  })

  test('denied, nothing is made; a bad input or a taken name never reaches the card', async () => {
    const t = setup()
    await t.send('create {"name":"Scout","tools":["browser"]}')
    const c = await card(t)
    await t.run(ComputerUse.use((x) => x.approve(c.id, false)))
    await t.until(t.idle, 'the reply')
    expect((await t.d((x) => x.listBots())).map((b) => b.name)).toEqual(['Tomo'])
    expect(await lastSaid(t)).toContain("The user didn't approve making this bot")
    expect(await lastSaid(t)).toContain('"denied":true')

    await t.addBot({ name: 'Scout' })
    await t.send('create {"name":"scout"}\ncreate {"name":"Other","tools":["telepathy"]}\ncreate {"name":"Other","model":"gemini-3"}\nedit {"bot":"Tomo","effort":"max"}\nedit {"bot":"Nobody","effort":"max"}\nedit {"bot":"Scout"}')
    await t.until(t.idle, 'the reply')
    const said = await lastSaid(t)
    expect(said).toContain('There is already a bot called “Scout”')
    expect(said).toContain('There is no tool set called “telepathy”')
    expect(said).toContain('“gemini-3” isn\'t an OpenAI model')
    expect(said).toContain("You can't change yourself")
    expect(said).toContain('There is no bot called “Nobody”')
    expect(said).toContain('Nothing to change')
    expect(await waiting(t)).toBeNull()
    await t.runtime.dispose()
  })

  test('edit_bot shows before and after, merges rules, and changes only what it was given', async () => {
    const t = setup()
    const builder = await t.addBot({ name: 'Builder', instructions: 'Builds things.', modules: ['computer'], rules: { 'files.write': 'allow' } })
    await t.send('edit {"bot":"builder","name":"Maker","tools":["computer","browser"],"rules":{"shell.run":"block","shell.irreversible":"allow"}}')
    const c = await card(t)
    expect(c.title).toBe('Tomo wants to change Builder')
    expect(c.detail.split('\n')).toEqual(['Name: Builder → Maker', 'Tools: Computer → Computer, Browser', 'Shell · Other commands: asks you → blocked'])
    await t.run(ComputerUse.use((x) => x.approve(c.id, true)))
    await t.until(t.idle, 'the reply')
    const after = (await t.d((x) => x.getBot(builder.id)))!
    // A locked rule never becomes allow; the rule it had stays.
    expect(after).toMatchObject({ name: 'Maker', instructions: 'Builds things.', modules: ['computer', 'browser'], rules: { 'files.write': 'allow', 'shell.run': 'block', 'shell.irreversible': 'ask' } })
    expect(await lastSaid(t)).toContain('Changed Maker')
    await t.runtime.dispose()
  })

  test("workers, and Tomo on a job's thread, don't get the bot tools", async () => {
    const t = setup()
    await t.addBot({ name: 'Scout' })
    await t.send('start Scout | create {"name":"Spy"}')
    await t.until(async () => t.tomoAnswers().length === 1, "Tomo's answer to the report")
    await t.until(t.idle, 'all replies')
    const scoutCall = t.replies().find((c) => botOf(c) === 'Scout')!
    expect(systemOf(scoutCall)).not.toContain('create_bot')
    expect((await t.d((x) => x.listBots())).map((b) => b.name)).toEqual(['Tomo', 'Scout'])
    expect(await waiting(t)).toBeNull()
    await t.runtime.dispose()
  })
})

describe('the pure parts', () => {
  test('bouncing: six posts back and forth between two bots, each saying the same thing', () => {
    const ab = { from: 'a', to: 'b', text: 'Please do X' }
    const ba = { from: 'b', to: 'a', text: 'No, you do it.' }
    expect(bouncing([ab, ba, ab, ba, ab])).toBe(false)
    expect(bouncing([ab, ba, ab, ba, ab, ba])).toBe(true)
    expect(bouncing([ab, ba, ab, ba, ab, { ...ba, text: '  no, YOU do it. ' }])).toBe(true)
    // Something changed: not a bounce.
    expect(bouncing([ab, ba, ab, { ...ba, text: 'Done half of it.' }, ab, ba])).toBe(false)
    // A third bot in between.
    expect(bouncing([ab, ba, ab, { from: 'c', to: 'a', text: 'No, you do it.' }, ab, ba])).toBe(false)
    // Not addressed to each other.
    expect(bouncing([ab, { ...ba, to: null }, ab, { ...ba, to: null }, ab, { ...ba, to: null }])).toBe(false)
  })

  test('presence: waiting, working, thinking, stuck, done, idle', () => {
    const bot = (id: string, isPrimary = false) => ({ id, isPrimary }) as Bot
    const now = 1_000_000_000
    const latest: Record<string, { status: string; createdAt: number }> = {
      stuck: { status: 'paused', createdAt: now },
      done: { status: 'complete', createdAt: now - 1000 },
      old: { status: 'complete', createdAt: now - DONE_MS - 1 },
      tomo: { status: 'complete', createdAt: now }
    }
    expect(
      presenceOf({
        bots: ['tomo', 'w', 'work', 'think', 'stuck', 'done', 'old'].map((id) => bot(id, id === 'tomo')),
        running: [
          { botId: 'work', working: true },
          { botId: 'think', working: false },
          { botId: 'w', working: true }
        ],
        waitingBot: 'w',
        latest: (id) => latest[id] ?? null,
        now
      })
    ).toEqual({ tomo: 'idle', w: 'waiting', work: 'working', think: 'thinking', stuck: 'stuck', done: 'done', old: 'idle' })
  })

  test("a report is the reply's words, without its steps; an artifact is named, not carried", () => {
    expect(reportText('Looked.\n::step {"tool":"x","label":"Searched","ok":true}\nFound two flights.')).toBe('Looked.\n\nFound two flights.')
    expect(reportText('Here it is.\n<artifact identifier="cats" title="Cats">\n<h1>Cats</h1>\n</artifact>\nDone.')).toBe("Here it is.\n\n(Made “Cats”: it's in the job's thread.)\n\nDone.")
  })

  test('a thread waits on turns nothing answered: user turns after its last reply; posts answer nothing', () => {
    const n = (role: Message['role'], post = false) => ({ message: { role, post: post ? { kind: 'report' as const, to: null, state: null } : null } })
    expect(unanswered([n('root'), n('user'), n('assistant')])).toBe(false)
    expect(unanswered([n('root'), n('user'), n('assistant'), n('user')])).toBe(true)
    expect(unanswered([n('root'), n('user'), n('assistant'), n('user'), n('user')])).toBe(true)
    expect(unanswered([n('root'), n('user'), n('assistant'), n('user'), n('assistant', true)])).toBe(true)
    expect(unanswered([n('root'), n('user'), n('assistant'), n('assistant', true)])).toBe(false)
    expect(unanswered([n('root')])).toBe(false)
  })
})
