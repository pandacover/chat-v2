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
import { Cause, Context, Effect, Layer } from 'effect'
import { MAX_ACTIVE_PER_BOT, type Schedule, ruleText } from '@shared/schedules'
import type { Bot, Job, Session } from '@shared/types'
import { type DbError, errorMessage } from '../errors'
import { type ScheduleDeps, type ScheduleInput, type ScheduleResult, scheduleModule } from '../agent/schedule'
import { SELF_NAMES } from '../agent/team'
import type { RunContext } from '../agent/module'
import { afterRun, localTime, planSchedule, readTime } from '../scheduler'
import { Broadcaster, Chat } from './Chat'
import { Db, type DbApi } from './Db'
import { Team } from './Team'

/** The longest the timer waits before it looks again, while any schedule is active. */
export const CHECK_MS = 60_000
/** How much of a schedule's message the list shows a bot. */
const LIST_CHARS = 160
/** The longest message a schedule keeps. */
export const MESSAGE_CHARS = 4000

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
const cut = (s: string, n: number) => {
  const line = s.replace(/\s+/g, ' ').trim()
  return line.length > n ? `${line.slice(0, n - 1).trimEnd()}…` : line
}

/** The turn a due schedule delivers: a line saying what it is, then the message. */
export const wakeText = (s: Schedule, now: number) =>
  `[Scheduled ${s.newJob ? 'task' : 'wake-up'} ${s.id} · ${ruleText(s, localTime)} · run ${s.runs + 1}${s.maxRuns ? ` of ${s.maxRuns}` : ''} · ${localTime(now)}]\n${s.message}`

export interface SchedulerOptions {
  /** The clock (tests move it). */
  now?: () => number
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
    /** Cancels a job's active schedules (the job was finished); returns how many. */
    readonly cancelForJob: (jobId: string, reason: string) => Effect.Effect<number, DbError>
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
        const now = options.now ?? Date.now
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

        /** One run: saved with its next run (or its end), then delivered. */
        const fire = (s: Schedule) =>
          Effect.gen(function* () {
            const at = now()
            // A job that was finished, or is gone, ends its schedules.
            const job = s.jobId ? yield* db.use((d) => d.getJob(s.jobId!)) : undefined
            if (s.jobId && (!job || job.status !== 'open')) {
              yield* db.use((d) => d.endSchedule(s.id, job ? 'The job was finished.' : 'The job is gone.', 'cancelled', at))
              return false
            }
            const runId = yield* db.use((d) => d.recordScheduleRun(s.id, at, afterRun({ ...s, runs: s.runs + 1 }, at)))
            const out = yield* team
              .wake({ botId: s.botId, fromBotId: s.createdBy, jobId: s.jobId, sessionId: s.sessionId, text: wakeText(s, at), title: s.title })
              .pipe(Effect.map((w) => ({ messageId: w.messageId, jobId: w.jobId }) as const), Effect.catch((e) => Effect.succeed({ error: e.message } as const)))
            yield* db.use((d) => d.deliveredScheduleRun(runId, s.id, out))
            if ('error' in out) yield* Effect.logWarning(`Schedule ${s.id} couldn't be delivered: ${out.error}`)
            return true
          })

        const tick: Effect.Effect<number> = Effect.gen(function* () {
          if (firing || closed) return 0
          firing = true
          let ran = 0
          let touched = false
          // Not a JS try/finally: Effect.gen never runs one when a yielded effect fails, so a failed
          // read of due schedules would leave `firing` set and stop every later tick for good.
          yield* Effect.gen(function* () {
            for (const s of yield* db.use((d) => d.dueSchedules(now()))) {
              if (closed) break
              const done = yield* fire(s).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause) ? Effect.succeed(false) : Effect.logWarning(`Schedule ${s.id} failed: ${errorMessage(Cause.squash(cause))}`).pipe(Effect.as(false))
                )
              )
              touched = true
              if (done) ran++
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
        const findBot = (bots: readonly Bot[], name: string) => bots.find((b) => b.id === name || same(b.name, name)) ?? null
        const jobFor = (d: DbApi, ctx: RunContext, thread: string | undefined): Job | null => {
          if (!thread?.trim()) return ctx.jobId ? (d.getJob(ctx.jobId) ?? null) : null
          const t = thread.trim()
          return d.getJob(t) ?? d.listJobs().find((j) => same(j.title, t)) ?? null
        }
        const names = (bots: readonly Bot[]) => new Map(bots.map((b) => [b.id, b.name]))
        const line = (s: Schedule, bots: ReadonlyMap<string, string>, jobs: ReadonlyMap<string, string>) =>
          `- ${s.id} · ${bots.get(s.botId) ?? 'a bot'}${s.newJob ? ` · opens a new job “${s.title ?? cut(s.message, 40)}” each run` : s.jobId ? ` · on “${jobs.get(s.jobId) ?? s.jobId}” [job ${s.jobId}]` : ''} · ${ruleText(s, localTime)} · next ${s.nextRunAt ? localTime(s.nextRunAt) : 'none'} · ran ${s.runs}×${s.lastError ? ` · last run failed: ${s.lastError}` : ''}\n  “${cut(s.message, LIST_CHARS)}”`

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
            return { ok: true, text: `Cancelled ${s.id} (${ruleText(s, localTime)}).`, step: { tool: 'cancel_schedule', label: 'Cancelled a schedule', ok: true, detail: cut(s.message, 120) } }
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
            }),
          cancelForJob: (jobId, reason) =>
            Effect.gen(function* () {
              const n = yield* db.use((d) => d.cancelJobSchedules(jobId, reason, now()))
              if (n > 0) {
                changed()
                arm()
              }
              return n
            })
        })
      })
    )

  static readonly layer = Scheduler.layerWith()
}

