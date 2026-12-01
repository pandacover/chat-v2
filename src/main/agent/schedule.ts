// The schedule tools: how a bot sets up its own future work, since nothing wakes a bot but a
// message. services/Scheduler.ts does the work behind them and keeps the timers.
//
//   schedule_task(message, when…)  wakes a bot later with `message`, in this thread (or, for the
//                                  primary, on a job it names, or in a new job on each run): once
//                                  (in_minutes, at) or repeating (every_minutes, cron), with an
//                                  optional end (until, max_runs)
//   list_schedules()               the schedules on this job (in Tomo's chat, all of them)
//   cancel_schedule(id)            stops one
//
// Nothing runs between runs: a due schedule is a turn in the bot's thread, as if someone had
// written to it, and only that turn's reply spends tokens.
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { MAX_ACTIVE_PER_BOT, MIN_INTERVAL_MINUTES } from '@shared/schedules'
import type { Step } from '@shared/steps'
import type { RunContext, ToolModuleFactory } from './module'

export interface ScheduleResult {
  ok: boolean
  text: string
  step: Step | null
}

/** What schedule_task is given. */
export interface ScheduleInput {
  message: string
  inMinutes?: number | undefined
  at?: string | undefined
  everyMinutes?: number | undefined
  cron?: string | undefined
  until?: string | undefined
  maxRuns?: number | undefined
  bot?: string | undefined
  thread?: string | undefined
  newJob?: boolean | undefined
  title?: string | undefined
}

export interface ScheduleDeps {
  /** Whether the reply runs as the primary, and where: its chat with the user, a job's shared thread, or a bot's own thread. */
  readonly who: (ctx: RunContext) => { primary: boolean; place: 'chat' | 'thread' | 'own' }
  readonly schedule: (ctx: RunContext, input: ScheduleInput) => Promise<ScheduleResult>
  readonly list: (ctx: RunContext, all: boolean) => Promise<ScheduleResult>
  readonly cancel: (ctx: RunContext, id: string) => Promise<ScheduleResult>
}

const TOOLS = ['schedule_task', 'list_schedules', 'cancel_schedule']
const LOAD = `ToolSearch "select:${TOOLS.map((t) => `mcp__schedule__${t}`).join(',')}"`

/** The prompt section, for where the reply runs. */
export const scheduleInstructions = (primary: boolean, place: 'chat' | 'thread' | 'own') => {
  const limits = `Runs are at least ${MIN_INTERVAL_MINUTES} minutes apart (a one-off at least ${MIN_INTERVAL_MINUTES} minutes from now), a bot has at most ${MAX_ACTIVE_PER_BOT} active schedules, and a job's schedules end when it is finished. list_schedules shows them, with their ids; cancel_schedule(id) stops one.`
  if (place === 'chat')
    return `You can set work to happen later with the schedule tools (load them with ${LOAD}). schedule_task(message, ...) delivers message to a bot at a set time, once (in_minutes, or at a local time) or repeating (every_minutes, or cron in local time), with an optional end (until, max_runs). From here, name the job it wakes a bot on with thread (its job_id) and the bot with bot ("yourself" by default), or set new_job so each run opens a new job for the bot with message as its task (and title as its title). Nothing runs or costs anything in between: when it comes due the message arrives as a turn, as if written to the bot. ${limits}`
  const who = primary ? ' or, for another bot, bot (it wakes in its own thread on this job)' : ''
  const newJob = primary && place !== 'own' ? ' new_job opens a new job for a bot on each run instead.' : ''
  return `You can't wait inside a reply, and nothing wakes you but a message, so schedule your own later work with the schedule tools (load them with ${LOAD}). schedule_task(message, ...) wakes you here later with message, once (in_minutes, or at a local time) or repeating (every_minutes, or cron in local time), with an optional end (until, max_runs)${who}.${newJob} When it comes due, the message arrives in this thread as a turn of its own and you work on it, with this thread's history; nothing runs or costs anything in between. Use it for work that has to be spaced out or done later (the next session of a recurring task, a check after something settles), then end your reply. Write the message as what to do then. The reply to a wake-up you set yourself is kept in the job's thread and goes to no one: message whoever needs to hear. ${limits}`
}

const asContent = async (ctx: RunContext, r: ScheduleResult) => {
  if (r.step) await ctx.step(r.step)
  return { content: [{ type: 'text' as const, text: r.ok ? r.text : `Error: ${r.text}` }], ...(r.ok ? {} : { isError: true }) }
}

const guarded = (ctx: RunContext, f: () => Promise<ScheduleResult>) =>
  f().then(
    (r) => asContent(ctx, r),
    (e: unknown) => asContent(ctx, { ok: false, text: e instanceof Error ? e.message : String(e), step: null })
  )

/** The tool set, for a reply on a job or in the primary's chat with the user. */
export const scheduleModule =
  (deps: ScheduleDeps): ToolModuleFactory =>
  (ctx) => {
    const { primary, place } = deps.who(ctx)
    const scheduleTask = tool(
      'schedule_task',
      `Sets work to happen later: when it comes due, message arrives as a turn in a bot's thread (yours here, by default), as if written to it, and the bot works on it then. Once: in_minutes or at. Repeating: every_minutes or cron, from in_minutes or at if given, until until or max_runs. At least ${MIN_INTERVAL_MINUTES} minutes apart; nothing runs in between.`,
      {
        message: z.string().describe('What to do when it comes due, self-contained: the bot reads it then, with its thread’s history'),
        in_minutes: z.number().optional().describe(`A one-off this many minutes from now (at least ${MIN_INTERVAL_MINUTES}); with every_minutes or cron, when the first run is`),
        at: z.string().optional().describe('A one-off at this time, ISO 8601 (local time unless it has an offset), e.g. 2026-12-01T15:30; with every_minutes or cron, the first run'),
        every_minutes: z.number().optional().describe(`Repeats every this many minutes (at least ${MIN_INTERVAL_MINUTES}), counted from each run`),
        cron: z.string().optional().describe('Repeats on a cron rule in local time: minute hour day-of-month month day-of-week, e.g. "0 9 * * 1-5" for 9:00 on weekdays, or @daily / @hourly / @weekly'),
        until: z.string().optional().describe('A repeating schedule stops after this time, ISO 8601'),
        max_runs: z.number().int().optional().describe('A repeating schedule stops after this many runs'),
        ...(primary
          ? {
              bot: z.string().optional().describe('The bot it wakes, by name; yourself when left out'),
              thread: z.string().optional().describe('The job, by its id from list_jobs; the one this conversation is on when left out'),
              ...(place !== 'own'
                ? {
                    new_job: z.boolean().optional().describe('Each run opens a new job for the bot, with message as its task, instead of waking it on a job'),
                    title: z.string().optional().describe('With new_job: 2 to 6 words naming the jobs it opens')
                  }
                : {})
            }
          : {})
      },
      (a) => {
        const p = a as typeof a & { bot?: string; thread?: string; new_job?: boolean; title?: string }
        return guarded(ctx, () =>
          deps.schedule(ctx, {
            message: p.message,
            inMinutes: p.in_minutes,
            at: p.at,
            everyMinutes: p.every_minutes,
            cron: p.cron,
            until: p.until,
            maxRuns: p.max_runs,
            bot: p.bot,
            thread: p.thread,
            newJob: p.new_job,
            title: p.title
          })
        )
      },
      { searchHint: 'schedule_task: schedule, remind, wake up later, repeat every so often, cron, timer, do this again in 90 minutes, recurring task' }
    )
    const listSchedules = tool(
      'list_schedules',
      place === 'chat' ? 'The active schedules: id, which bot, which job, when each runs next and its rule.' : 'The active schedules on this job: id, which bot, when each runs next and its rule.',
      { all: z.boolean().optional().describe('Every active schedule, not only this job’s') },
      (a) => guarded(ctx, () => deps.list(ctx, a.all === true)),
      { searchHint: 'list_schedules: see scheduled tasks, upcoming wake-ups, reminders', annotations: { readOnlyHint: true } }
    )
    const cancelSchedule = tool(
      'cancel_schedule',
      'Stops a schedule, by its id from list_schedules or schedule_task. A bot cancels its own schedules; the primary any.',
      { id: z.string().describe('The schedule’s id') },
      (a) => guarded(ctx, () => deps.cancel(ctx, a.id)),
      { searchHint: 'cancel_schedule: stop, remove or delete a scheduled task or reminder' }
    )
    return {
      name: 'schedule',
      instructions: scheduleInstructions(primary, place),
      server: createSdkMcpServer({ name: 'schedule', version: '1.0.0', tools: [scheduleTask, listSchedules, cancelSchedule] })
    }
  }
