// Bots' own future work: the schedules they set with the schedule tools (agent/schedule.ts), kept in
// chat.db (schedulesDb.ts) and run here, in the main process, on a plain timer.
//
// The timer is set for the soonest run (checked at least once a minute while any schedule is
// active, so a clock change or a sleeping laptop can't hold a run back long), and no timer is set
// while there are none. Nothing here asks a model: a due run is a turn in the bot's thread, as if
// someone had written to it (Team.wake), and only the reply to it spends tokens.
//
// Each run is saved before it is delivered, with the next run worked out, so a crash in between
// loses a run rather than doubling one. Runs missed while the app was closed run once at startup
// (`start`), not one per missed time, and the next run is worked out from then (scheduler.ts).
//
// A watch (main/watching.ts) is a schedule whose runs are checks: each one reads what it watches,
// with no model, and only a change wakes its bot (saved first, as a run). A check that changes
// nothing just moves its next one on; one that fails tries again later, further apart while it
// keeps failing; one refused for good (gone, the token refused) ends the watch and says so once.
import { Cause, Context, Effect, Layer, Option } from 'effect'
import { MAX_ACTIVE_PER_BOT, MIN_INTERVAL_MINUTES, MIN_INTERVAL_MS, type Schedule, type Watch, everyText, readingsOf, ruleText, watchAddress } from '@shared/schedules'
import { secretRef } from '@shared/asks'
import type { Bot, Session } from '@shared/types'
import { type DbError, errorMessage, quiet } from '../errors'
import { type ScheduleDeps, type ScheduleInput, type ScheduleResult, WATCH_EVERY_MINUTES, type WatchInput, scheduleModule } from '../agent/schedule'
import { scrubSecrets, shownText, withSecrets } from '../agent/secrets'
import { ComputerUse } from '../computer'
import { type Change, type CheckDeps, type CheckResult, type Values, alreadyThere, changes, checkWatch, finished, readWatch, shouldWake, valuesBlock, watchSecrets } from '../watching'
import { SELF_NAMES } from '../agent/team'
import type { RunContext } from '../agent/module'
import { afterRun, localTime, planSchedule, readTime } from '../scheduler'
import { Broadcaster, Chat } from './Chat'
import { Db, type DbApi } from './Db'
import { Team, findBot, jobFor } from './Team'

/** The longest the timer waits before it looks again, while any schedule is active. */
export const CHECK_MS = 60_000
/** How much of a schedule's message the list shows a bot. */
const LIST_CHARS = 160
/** The longest message a schedule keeps. */
export const MESSAGE_CHARS = 4000

const cut = (s: string, n: number) => {
  const line = s.replace(/\s+/g, ' ').trim()
  return line.length > n ? `${line.slice(0, n - 1).trimEnd()}…` : line
}

/** The turn a due schedule delivers: a line saying what it is, then the message. */
export const wakeText = (s: Schedule, now: number) =>
  `[Scheduled ${s.newJob ? 'task' : 'wake-up'} ${s.id} · ${ruleText(s, localTime)} · run ${s.runs + 1}${s.maxRuns ? ` of ${s.maxRuns}` : ''} · ${localTime(now)}]\n${s.message}`

/** What a watch's wake says: what it watches and what changed, then the bot's message; or that it stopped, and why. */
export const watchWakeText = (s: Schedule, how: { changed: Change[]; now: Values } | { stopped: string }, at: number) =>
  'changed' in how
    ? `[Watch ${s.id} · ${watchAddress(s.watch!)} changed · ${localTime(at)}]\n${valuesBlock(how.changed, how.now)}\n${s.message}`
    : `[Watch ${s.id} · ${watchAddress(s.watch!)} · stopped watching · ${localTime(at)}]\n${how.stopped} What you asked to do when it changed:\n${s.message}`

/** The longest a failing watch waits between checks. */
const MAX_BACKOFF_MS = 60 * 60_000

export interface SchedulerOptions {
  /** The clock (tests move it). */
  now?: () => number
  /** How watches fetch (tests answer for the web). */
  fetch?: CheckDeps['fetch']
  /** Every watch checks this often, whatever it asks (tests: CHAT_V2_WATCH_EVERY_MS). */
  watchEveryMs?: number
  /** Where GitHub's API is (tests: CHAT_V2_GITHUB_API, a local server). */
  githubApi?: string
}

export class Scheduler extends Context.Service<
  Scheduler,
  {
    /** Runs what came due while the app was closed (once each) and sets the timer. Once, at startup. */
    readonly start: Effect.Effect<void>
    /** Runs every schedule due now; returns how many ran. The timer calls it; so can tests. */
    readonly tick: Effect.Effect<number>
    /** Active schedules (every one with `all`), only a job's when given. */
    readonly list: (filter?: { jobId?: string | null; all?: boolean }) => Effect.Effect<Schedule[], DbError>
    /** Cancels a schedule; null when there is none by that id. */
    readonly cancel: (id: string, reason?: string) => Effect.Effect<Schedule | null, DbError>
  }
>()('chat-v2/Scheduler') {
  static readonly layerWith = (options: SchedulerOptions = {}) =>
    Layer.effect(
      Scheduler,
      Effect.gen(function* () {
        const db = yield* Db
        const chat = yield* Chat
        const team = yield* Team
        const broadcaster = yield* Broadcaster
        // Approvals for watches that send a secret; optional, so a test without it runs as before.
        const computer = Option.getOrNull(yield* Effect.serviceOption(ComputerUse))
        const now = options.now ?? Date.now
        const checkDeps: CheckDeps = { fetch: options.fetch ?? ((url, init) => fetch(url, init)), withSecrets, scrub: scrubSecrets, ...(options.githubApi ? { githubApi: options.githubApi } : {}) }
        const check = (w: Watch) =>
          Effect.promise(() => checkWatch(w, checkDeps).catch((e): CheckResult => ({ ok: false, error: `The check failed: ${errorMessage(e)}`, lasting: false })))
        const sync = <A>(f: (d: DbApi) => A): A => Effect.runSync(db.use(f))
        const changed = () => broadcaster.send({ type: 'schedules' })

        let started = false
        let closed = false
        let firing = false
        let timer: ReturnType<typeof setTimeout> | undefined

        /** Sets the timer for the soonest run, or none while nothing is scheduled. */
        const arm = () => {
          clearTimeout(timer)
          timer = undefined
          if (!started || closed) return
          const next = Effect.runSync(db.use((d) => d.nextScheduleAt()).pipe(Effect.orElseSucceed(() => null)))
          if (next === null) return
          const wait = Math.min(Math.max(0, next - now()), CHECK_MS)
          timer = setTimeout(() => void Effect.runPromise(tick), wait)
        }

        /** A finished or missing job ends its schedules: true when it did. */
        const jobEnded = (s: Schedule, at: number) =>
          Effect.gen(function* () {
            if (!s.jobId) return false
            const job = yield* db.use((d) => d.getJob(s.jobId!))
            if (job && job.status === 'open') return false
            yield* db.use((d) => d.endSchedule(s.id, job ? 'The job was finished.' : 'The job is gone.', 'cancelled', at))
            return true
          })

        /** A run, already saved, delivered: `text` to the schedule's bot. */
        const deliver = (s: Schedule, runId: number, text: string) =>
          Effect.gen(function* () {
            const out = yield* team
              .wake({ botId: s.botId, fromBotId: s.createdBy, jobId: s.jobId, sessionId: s.sessionId, text, title: s.title })
              .pipe(Effect.map((w) => ({ messageId: w.messageId, jobId: w.jobId }) as const), Effect.catch((e) => Effect.succeed({ error: e.message } as const)))
            yield* db.use((d) => d.deliveredScheduleRun(runId, s.id, out))
            if ('error' in out) yield* Effect.logWarning(`Schedule ${s.id} couldn't be delivered: ${out.error}`)
          })

        /** One run: saved with its next run (or its end), then delivered. */
        const fire = (s: Schedule) =>
          Effect.gen(function* () {
            const at = now()
            if (yield* jobEnded(s, at)) return false
            const runId = yield* db.use((d) => d.recordScheduleRun(s.id, at, afterRun({ ...s, runs: s.runs + 1 }, at)))
            yield* deliver(s, runId, wakeText(s, at))
            return true
          })

        /**
         * One watch's check: no change moves its next check on; a settled change is saved as a run
         * (what it saw kept, so the next change counts from it) and wakes the bot; a lasting refusal
         * or its end time ends it, waking the bot once to say so. True when it woke the bot.
         */
        const fireWatch = (s: Schedule) =>
          Effect.gen(function* () {
            const w = s.watch!
            const state = s.watchState
            if (yield* jobEnded(s, now())) return false
            const r = yield* check(w)
            const at = now()
            // Stopped (or ended) while its check was out: nothing more of it.
            if ((yield* db.use((d) => d.getSchedule(s.id)))?.status !== 'active') return false
            const every = s.rule.kind === 'interval' ? s.rule.everyMs : MIN_INTERVAL_MS
            const stop = (why: string) =>
              Effect.gen(function* () {
                const runId = yield* db.use((d) => d.recordScheduleRun(s.id, at, { ended: why }))
                yield* deliver(s, runId, watchWakeText(s, { stopped: why }, at))
                return true
              })
            const later = (next: number, out: { values: Values } | { error: string }, rebase = false) =>
              s.endsAt !== null && next > s.endsAt
                ? stop(`Watched until ${localTime(s.endsAt)}, and nothing it watched for happened.`)
                : db.use((d) => d.watchChecked(s.id, at, out, next, rebase)).pipe(Effect.as(false))
            const wake = (changed: Change[], values: Values) =>
              Effect.gen(function* () {
                const done = finished(w, values)
                const after = done ? { ended: done } : afterRun({ ...s, runs: s.runs + 1 }, at)
                const runId = yield* db.use((d) => d.recordScheduleRun(s.id, at, after, values))
                yield* deliver(s, runId, watchWakeText(s, { changed, now: values }, at))
                return true
              })
            if (!r.ok) {
              if (r.lasting) return yield* stop(`It couldn't be checked: ${r.error}`)
              // Further apart while it keeps failing (a server down, a rate limit), never ended by it.
              const failures = (state?.failures ?? 0) + 1
              const wait = Math.max(Math.min(every * 2 ** Math.min(failures - 1, 4), Math.max(every, MAX_BACKOFF_MS)), r.retryAfterMs ?? 0)
              return yield* later(at + wait, { error: r.error })
            }
            // Its first reading (it couldn't be read when set): what changes count from, unless it is
            // already what the bot waits for (a run done, a when met), which wakes it at once.
            const seen = state?.seen
            if (!seen) return alreadyThere(w, r.values) ? yield* wake([], r.values) : yield* later(at + every, { values: r.values })
            const since = changes(seen, r.values)
            if (shouldWake(w, since, r.values)) return yield* wake(since, r.values)
            // A when-watch counts from the last reading that wasn't one it waits for, so going back
            // to one after leaving it wakes the bot again.
            const left = w.kind === 'url' && !!w.when && !alreadyThere(w, r.values)
            return yield* later(at + every, { values: r.values }, left)
          }).pipe(
            // Whatever goes wrong, its next check moves on: a due watch left due would spin the timer.
            Effect.catchCause((cause) =>
              db
                .use((d) => d.watchChecked(s.id, now(), { error: `The check failed: ${errorMessage(Cause.squash(cause))}` }, now() + MIN_INTERVAL_MS))
                .pipe(Effect.orElseSucceed(() => undefined), Effect.as(false))
            )
          )

        // While a tick is out (watches wait on servers), another does nothing, and doesn't set the
        // timer either: the soonest run is still due, so it would fire again at once, over and over.
        const tick: Effect.Effect<number> = Effect.suspend(() => (firing || closed ? Effect.succeed(0) : running))
        const running: Effect.Effect<number> = Effect.gen(function* () {
          firing = true
          let ran = 0
          let touched = false
          // Not a JS try/finally: Effect.gen never runs one when a yielded effect fails, so a failed
          // read of due schedules would leave `firing` set and stop every later tick for good.
          yield* Effect.gen(function* () {
            const due = yield* db.use((d) => d.dueSchedules(now()))
            for (const s of due.filter((s) => !s.watch)) {
              if (closed) break
              const done = yield* fire(s).pipe(quiet(`Schedule ${s.id} failed`, false))
              touched = true
              if (done) ran++
            }
            // Watches next, a few at once: each check waits on a server.
            const watches = due.filter((s) => s.watch)
            if (watches.length && !closed) {
              const woke = yield* Effect.forEach(watches, (s) => fireWatch(s), { concurrency: 4 })
              touched = true
              ran += woke.filter(Boolean).length
            }
          }).pipe(Effect.ensuring(Effect.sync(() => void (firing = false))))
          if (touched) changed()
          return ran
        }).pipe(
          Effect.catchCause((cause) => Effect.logWarning(`The scheduler failed: ${errorMessage(Cause.squash(cause))}`).pipe(Effect.as(0))),
          Effect.ensuring(Effect.sync(arm))
        )

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true
            clearTimeout(timer)
          })
        )

        // ── The tools ──────────────────────────────────────────────────────────────────────
        const fail = (text: string): ScheduleResult => ({ ok: false, text, step: null })
        const placeOf = (kind: Session['kind'] | undefined) => (kind === 'primary' ? 'chat' : kind === 'worker' ? 'own' : 'thread') as 'chat' | 'thread' | 'own'
        const who = (ctx: RunContext) =>
          sync((d) => {
            const session = d.getSession(ctx.sessionId)
            const me = d.botOf(ctx.sessionId)
            return { session, me, place: placeOf(session?.kind), bots: d.listBots() }
          })
        const names = (bots: readonly Bot[]) => new Map(bots.map((b) => [b.id, b.name]))
        const line = (s: Schedule, bots: ReadonlyMap<string, string>, jobs: ReadonlyMap<string, string>) =>
          s.watch
            ? `- ${s.id} · ${bots.get(s.botId) ?? 'a bot'} watches ${watchAddress(s.watch)}${s.jobId ? ` · on “${jobs.get(s.jobId) ?? s.jobId}” [job ${s.jobId}]` : ' · from the chat'} · ${ruleText(s, localTime).replace(/^every/, 'checked every')} · woke ${s.runs}×${s.watchState?.error ? ` · last check failed: ${s.watchState.error}` : ''}${s.watchState?.latest ? `\n  reads: ${readingsOf(s.watchState.latest).map(([f, v]) => `${f}: ${v}`).join('; ')}` : ''}\n  then: “${cut(s.message, LIST_CHARS)}”`
            : `- ${s.id} · ${bots.get(s.botId) ?? 'a bot'}${s.newJob ? ` · opens a new job “${s.title ?? cut(s.message, 40)}” each run` : s.jobId ? ` · on “${jobs.get(s.jobId) ?? s.jobId}” [job ${s.jobId}]` : ''} · ${ruleText(s, localTime)} · next ${s.nextRunAt ? localTime(s.nextRunAt) : 'none'} · ran ${s.runs}×${s.lastError ? ` · last run failed: ${s.lastError}` : ''}\n  “${cut(s.message, LIST_CHARS)}”`

        const deps: ScheduleDeps = {
          who: (ctx) => {
            const { me, place } = who(ctx)
            return { primary: me.isPrimary, place }
          },

          schedule: async (ctx, input: ScheduleInput) => {
            const { session, me, place, bots } = who(ctx)
            if (!session) return fail('This conversation is gone.')
            const message = input.message.trim()
            if (!message) return fail('The message is empty: say what to do when it comes due.')
            if (message.length > MESSAGE_CHARS) return fail(`The message is ${message.length} characters; keep it under ${MESSAGE_CHARS}.`)
            if (input.inMinutes !== undefined && input.at !== undefined) return fail('Give in_minutes or at, not both.')
            const at = now()
            const first = input.inMinutes !== undefined ? at + input.inMinutes * 60_000 : input.at !== undefined ? readTime(input.at) : undefined
            if (input.at !== undefined && Number.isNaN(first)) return fail(`“${input.at}” doesn't read as a date and time: use ISO 8601, like 2026-12-01T15:30.`)
            const endsAt = input.until !== undefined ? readTime(input.until) : undefined
            if (input.until !== undefined && Number.isNaN(endsAt)) return fail(`“${input.until}” doesn't read as a date and time: use ISO 8601, like 2026-12-31T18:00.`)
            const plan = planSchedule(
              { at: first, everyMs: input.everyMinutes !== undefined ? input.everyMinutes * 60_000 : undefined, cron: input.cron, endsAt, maxRuns: input.maxRuns },
              at
            )
            if ('error' in plan) return fail(plan.error)

            // Whom it wakes, and where.
            const named = input.bot?.trim()
            const bot = !named || SELF_NAMES.test(named) ? me : findBot(bots, named)
            if (!bot) return fail(`There is no bot called “${named}”. The bots: ${bots.map((b) => b.name).join(', ')}.`)
            if (bot.id !== me.id && !me.isPrimary) return fail('You schedule only your own work. To have another bot do something later, ask the primary bot.')
            const newJob = input.newJob === true
            let jobId: string | null = null
            let sessionId: string | null = null
            let jobTitle = ''
            if (newJob) {
              if (!me.isPrimary || place === 'own') return fail("Only the primary bot opens jobs, from its chat with the user or a job's shared thread.")
            } else {
              const job = sync((d) => jobFor(d, ctx, input.thread))
              if (!job) return fail(input.thread ? `There is no job “${input.thread}”. list_jobs shows them.` : "This conversation isn't on a job: name one with thread, or set new_job.")
              if (!me.isPrimary && job.id !== ctx.jobId) return fail('You schedule work only on the job you are working on.')
              if (job.status !== 'open') return fail(`“${job.title}” is finished: reopen it first, or set new_job.`)
              jobId = job.id
              jobTitle = job.title
              // Here, when it wakes the bot this reply runs as, on this reply's job; else found when it runs.
              if (bot.id === me.id && session.jobId === job.id) sessionId = session.id
            }
            const count = sync((d) => d.activeScheduleCount(bot.id))
            if (count >= MAX_ACTIVE_PER_BOT)
              return fail(`${bot.id === me.id ? 'You have' : `${bot.name} has`} ${count} active schedules, the most a bot may. Cancel one first (list_schedules shows them).`)
            const s = sync((d) =>
              d.createSchedule(
                {
                  botId: bot.id,
                  createdBy: me.id,
                  jobId,
                  sessionId,
                  newJob,
                  title: newJob ? input.title?.trim().slice(0, 80) || null : null,
                  message,
                  rule: plan.rule,
                  endsAt: plan.endsAt,
                  maxRuns: plan.maxRuns,
                  firstRun: plan.firstRun
                },
                at
              )
            )
            changed()
            arm()
            const whom = bot.id === me.id ? (sessionId ? 'you, in this thread' : `you, on “${jobTitle}”`) : newJob ? `${bot.name}, in a new job each run` : `${bot.name}, in its own thread on “${jobTitle}”`
            const rule = ruleText(s, localTime)
            return {
              ok: true,
              text: `Scheduled ${s.id}: ${rule}, first at ${localTime(plan.firstRun)} (it is ${localTime(at)} now). It wakes ${whom} with your message.${bot.id === me.id ? ' End your reply when you are done for now: nothing more happens until then.' : ''} cancel_schedule("${s.id}") stops it.`,
              step: { tool: 'schedule_task', label: `Scheduled ${bot.id === me.id ? 'a wake-up' : bot.name}: ${rule}`, ok: true, detail: cut(message, 120) }
            }
          },

          list: async (ctx, everything) => {
            const { place } = who(ctx)
            const jobId = everything || place === 'chat' ? null : (ctx.jobId ?? null)
            const { list, bots, jobs } = sync((d) => ({
              list: d.listSchedules({ jobId }),
              bots: names(d.listBots()),
              jobs: new Map(d.listJobs().map((j) => [j.id, j.title]))
            }))
            const where = jobId ? ' on this job' : ''
            return {
              ok: true,
              text: list.length ? `It is ${localTime(now())} now. Active schedules${where}:\n${list.map((s) => line(s, bots, jobs)).join('\n')}` : `There are no active schedules${where}.`,
              step: { tool: 'list_schedules', label: 'Looked over the schedules', ok: true }
            }
          },

          cancel: async (ctx, id) => {
            const { me } = who(ctx)
            const s = sync((d) => d.getSchedule(id.trim()))
            if (!s) return fail(`There is no schedule “${id}”. list_schedules shows them.`)
            if (!me.isPrimary && s.botId !== me.id && s.createdBy !== me.id) return fail("That schedule isn't yours: ask the primary bot to cancel it.")
            if (s.status !== 'active') return { ok: true, text: `${s.id} had already ended: ${s.endedReason ?? s.status}.`, step: null }
            sync((d) => d.endSchedule(s.id, `Cancelled by ${me.name}.`, 'cancelled', now()))
            changed()
            arm()
            return {
              ok: true,
              text: `Cancelled ${s.id} (${s.watch ? `watching ${watchAddress(s.watch)}` : ruleText(s, localTime)}).`,
              step: { tool: 'cancel_schedule', label: s.watch ? 'Stopped a watch' : 'Cancelled a schedule', ok: true, detail: cut(s.message, 120) }
            }
          },

          watch: async (ctx, input: WatchInput) => {
            const { session, me, place } = who(ctx)
            if (!session) return fail('This conversation is gone.')
            const message = input.message.trim()
            if (!message) return fail('The message is empty: say what to do when it changes.')
            if (message.length > MESSAGE_CHARS) return fail(`The message is ${message.length} characters; keep it under ${MESSAGE_CHARS}.`)
            const what = input.what.trim()
            const watch = readWatch(what, input)
            if ('error' in watch) return fail(watch.error)
            const w = watch.watch

            // How often, and until when.
            if (input.everyMinutes !== undefined && !(input.everyMinutes >= MIN_INTERVAL_MINUTES))
              return fail(`every_minutes is at least ${MIN_INTERVAL_MINUTES}: a watch checks no more often than that.`)
            const every = options.watchEveryMs ?? Math.round((input.everyMinutes ?? WATCH_EVERY_MINUTES) * 60_000)
            const at = now()
            const endsAt = input.until !== undefined ? readTime(input.until) : null
            if (input.until !== undefined && Number.isNaN(endsAt)) return fail(`“${input.until}” doesn't read as a date and time: use ISO 8601, like 2026-12-31T18:00.`)
            if (endsAt !== null && endsAt < at + every) return fail(`until is before the first check (${localTime(at + every)}): give a later time.`)

            // Where it wakes the bot: this chat, or this thread on its job.
            let jobId: string | null = null
            if (place !== 'chat') {
              const job = session.jobId ? sync((d) => d.getJob(session.jobId!)) : undefined
              if (!job) return fail("This conversation isn't on a job.")
              if (job.status !== 'open') return fail(`“${job.title}” is finished: reopen it first.`)
              jobId = job.id
            }
            const count = sync((d) => d.activeScheduleCount(me.id))
            if (count >= MAX_ACTIVE_PER_BOT) return fail(`You have ${count} active schedules and watches, the most a bot may. Cancel one first (list_schedules shows them).`)

            // A secret it sends: saved, and the user's OK for sending it there on every check.
            const secrets = watchSecrets(w)
            for (const name of secrets) {
              const r = withSecrets(secretRef(name))
              if ('error' in r) return fail(`${r.error} request_secret asks the user for one.`)
            }
            if (secrets.length) {
              if (!computer) return fail("A watch that sends a secret needs the user's OK, and there's no way to ask here.")
              const host = new URL(w.kind === 'url' ? w.url : 'https://api.github.com').host
              const sent = w.kind === 'url' ? Object.entries(w.headers ?? {}).map(([k, v]) => `Header ${k}: ${shownText(v)}`) : [`Header Authorization: Bearer «${w.token}»`]
              const ok = await Effect.runPromise(
                computer.ask(
                  { sessionId: ctx.sessionId, messageId: ctx.messageId },
                  `Let ${me.name} send ${secrets.map((n) => `«${n}»`).join(', ')} to ${host} ${everyText(every)}?`,
                  [`To watch ${watchAddress(w)}`, ...sent, 'Sent only there, never on to a redirect.', 'Stop it any time in Settings › Scheduled.'].join('\n')
                ),
                { signal: ctx.signal }
              ).catch(() => false)
              if (!ok) return fail('The user said no: nothing is being watched.')
            }

            // What it reads now: what changes count from.
            const first = await Effect.runPromise(check(w))
            if (!first.ok && first.lasting) return fail(`Couldn't watch ${watchAddress(w)}: ${first.error}`)
            if (first.ok) {
              const there = alreadyThere(w, first.values)
              if (there)
                return {
                  ok: true,
                  text: `${there} There is nothing to wait for, so nothing is being watched. It reads now:\n${valuesBlock([], first.values)}`,
                  step: { tool: 'watch_for_change', label: `Checked ${watchAddress(w)}`, ok: true, detail: there }
                }
            }
            const s = sync((d) =>
              d.createSchedule(
                {
                  botId: me.id,
                  createdBy: me.id,
                  jobId,
                  sessionId: session.id,
                  newJob: false,
                  title: null,
                  message,
                  rule: { kind: 'interval', everyMs: every },
                  endsAt,
                  maxRuns: null,
                  firstRun: at + every,
                  watch: w,
                  seen: first.ok ? first.values : null
                },
                at
              )
            )
            changed()
            arm()
            const when = w.kind === 'github_run' ? 'when the run completes' : w.kind === 'github_pr' ? 'when it is merged, closed or pushed to, or its checks all finish' : w.kind === 'url' && w.when ? `when ${w.when.field} is ${w.when.is.join(' or ')}` : 'when what it reads changes'
            return {
              ok: true,
              text: `Watching ${watchAddress(w)} (${s.id}): the app checks it ${everyText(every)} with no model and wakes you here with your message and what changed, ${when}${endsAt ? `, until ${localTime(endsAt)}` : ''}. ${first.ok ? `It reads now:\n${valuesBlock([], first.values)}` : `It couldn't be read just now (${first.error}); each check tries again, and the first reading is what changes count from.`}\nEnd your reply when you are done for now: nothing more happens until it changes. cancel_schedule("${s.id}") stops it.`,
              step: { tool: 'watch_for_change', label: `Watching ${watchAddress(w)}`, ok: true, detail: cut(message, 120) }
            }
          }
        }

        // Every reply on a job, and the primary's chat with the user, gets the schedule tools.
        const module = scheduleModule(deps)
        chat.provideTools((session) => (session.kind === 'primary' || session.jobId ? [module] : []))

        return Scheduler.of({
          start: Effect.gen(function* () {
            if (started) return
            started = true
            yield* tick
          }),
          tick,
          list: (filter = {}) => db.use((d) => d.listSchedules({ jobId: filter.jobId ?? null, all: filter.all === true })),
          cancel: (id, reason = 'Cancelled by you.') =>
            Effect.gen(function* () {
              const ended = yield* db.use((d) => (d.endSchedule(id, reason, 'cancelled', now()), d.getSchedule(id) ?? null))
              changed()
              arm()
              return ended
            })
        })
      })
    )

  static readonly layer = Scheduler.layerWith()
}

