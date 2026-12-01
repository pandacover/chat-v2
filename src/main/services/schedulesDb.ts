// Schedules in chat.db (services/Scheduler.ts): what each one wakes, when, and how often, and a row
// per run with the turn it delivered, so a bot's reply to its own wake-up is known for one.
//
// A schedule goes with its bot and its job (on delete cascade); finishing a job cancels its
// schedules (Jobs.setStatus). Nothing here runs anything: the scheduler reads what is due.
import { randomUUID } from 'node:crypto'
import type { SQLInputValue } from 'node:sqlite'
import type { Schedule, ScheduleRule, ScheduleStatus } from '@shared/schedules'

export const SCHEDULES_MIGRATION = `create table schedules (
    id text primary key,
    bot_id text not null references bots(id) on delete cascade,
    created_by text references bots(id) on delete set null,
    job_id text references jobs(id) on delete cascade,
    session_id text references sessions(id) on delete set null,
    new_job integer not null default 0,
    title text,
    message text not null,
    kind text not null,
    at integer,
    every_ms integer,
    cron text,
    ends_at integer,
    max_runs integer,
    runs integer not null default 0,
    next_run_at integer,
    last_run_at integer,
    last_job_id text,
    last_error text,
    status text not null default 'active',
    ended_reason text,
    created_at integer not null,
    updated_at integer not null
  );
  create index schedules_due on schedules(status, next_run_at);
  create index schedules_job on schedules(job_id);
  create index schedules_bot on schedules(bot_id, status);
  create table schedule_runs (
    id integer primary key autoincrement,
    schedule_id text not null references schedules(id) on delete cascade,
    message_id text,
    job_id text,
    self integer not null default 0,
    fired_at integer not null,
    error text
  );
  create index schedule_runs_message on schedule_runs(message_id);`

interface ScheduleRow {
  id: string
  bot_id: string
  created_by: string | null
  job_id: string | null
  session_id: string | null
  new_job: number
  title: string | null
  message: string
  kind: string
  at: number | null
  every_ms: number | null
  cron: string | null
  ends_at: number | null
  max_runs: number | null
  runs: number
  next_run_at: number | null
  last_run_at: number | null
  last_job_id: string | null
  last_error: string | null
  status: string
  ended_reason: string | null
  created_at: number
  updated_at: number
}

const ruleOf = (r: ScheduleRow): ScheduleRule =>
  r.kind === 'interval' ? { kind: 'interval', everyMs: r.every_ms ?? 0 } : r.kind === 'cron' ? { kind: 'cron', cron: r.cron ?? '' } : { kind: 'once', at: r.at ?? 0 }

const toSchedule = (r: ScheduleRow): Schedule => ({
  id: r.id,
  botId: r.bot_id,
  createdBy: r.created_by,
  jobId: r.job_id,
  sessionId: r.session_id,
  newJob: r.new_job === 1,
  title: r.title,
  message: r.message,
  rule: ruleOf(r),
  endsAt: r.ends_at,
  maxRuns: r.max_runs,
  runs: r.runs,
  nextRunAt: r.next_run_at,
  lastRunAt: r.last_run_at,
  lastJobId: r.last_job_id,
  lastError: r.last_error,
  status: r.status === 'done' || r.status === 'cancelled' ? r.status : 'active',
  endedReason: r.ended_reason,
  createdAt: r.created_at,
  updatedAt: r.updated_at
})

export interface NewSchedule {
  botId: string
  createdBy: string | null
  jobId: string | null
  sessionId: string | null
  newJob: boolean
  title: string | null
  message: string
  rule: ScheduleRule
  endsAt: number | null
  maxRuns: number | null
  firstRun: number
}

export const makeSchedulesDb = (deps: {
  all: <T>(sql: string, ...params: SQLInputValue[]) => T[]
  one: <T>(sql: string, ...params: SQLInputValue[]) => T | undefined
  run: (sql: string, ...params: SQLInputValue[]) => { changes: number | bigint }
  transaction: <A>(f: () => A) => A
}) => {
  const { all, one, run, transaction } = deps
  const getSchedule = (id: string): Schedule | undefined => {
    const row = one<ScheduleRow>('select * from schedules where id = ?', id)
    return row ? toSchedule(row) : undefined
  }
  const end = (id: string, status: Exclude<ScheduleStatus, 'active'>, reason: string, now: number) =>
    Number(run(`update schedules set status = ?, ended_reason = ?, next_run_at = null, updated_at = ? where id = ? and status = 'active'`, status, reason, now, id).changes) > 0

  return {
    getSchedule,
    /** A new active schedule, with a short id of its own. */
    createSchedule: (s: NewSchedule, now = Date.now()): Schedule =>
      transaction(() => {
        let id = randomUUID().slice(0, 8)
        while (one('select 1 from schedules where id = ?', id)) id = randomUUID().slice(0, 8)
        run(
          `insert into schedules (id, bot_id, created_by, job_id, session_id, new_job, title, message, kind, at, every_ms, cron, ends_at, max_runs, next_run_at, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          s.botId,
          s.createdBy,
          s.jobId,
          s.sessionId,
          s.newJob ? 1 : 0,
          s.title,
          s.message,
          s.rule.kind,
          s.rule.kind === 'once' ? s.rule.at : null,
          s.rule.kind === 'interval' ? s.rule.everyMs : null,
          s.rule.kind === 'cron' ? s.rule.cron : null,
          s.endsAt,
          s.maxRuns,
          s.firstRun,
          now,
          now
        )
        return getSchedule(id)!
      }),
    /**
     * Schedules, soonest first: the active ones (or every one with `all`), only a job's or a bot's
     * when given. Ended ones come after, the latest first.
     */
    listSchedules: (filter: { jobId?: string | null; botId?: string | null; all?: boolean } = {}): Schedule[] =>
      all<ScheduleRow>(
        `select * from schedules where (? = 1 or status = 'active') and (? is null or job_id = ?) and (? is null or bot_id = ?)
          order by status != 'active', case when status = 'active' then next_run_at end, updated_at desc`,
        filter.all ? 1 : 0,
        filter.jobId ?? null,
        filter.jobId ?? null,
        filter.botId ?? null,
        filter.botId ?? null
      ).map(toSchedule),
    activeScheduleCount: (botId: string): number => one<{ n: number }>(`select count(*) as n from schedules where bot_id = ? and status = 'active'`, botId)?.n ?? 0,
    /** Active schedules whose next run is at or before `now`, soonest first. */
    dueSchedules: (now: number): Schedule[] =>
      all<ScheduleRow>(`select * from schedules where status = 'active' and next_run_at is not null and next_run_at <= ? order by next_run_at, created_at`, now).map(toSchedule),
    /** When the next active schedule runs; null with none. */
    nextScheduleAt: (): number | null => one<{ t: number | null }>(`select min(next_run_at) as t from schedules where status = 'active'`)?.t ?? null,
    /**
     * A run, saved before it is delivered (a crash in between loses a run rather than doubling one):
     * counted, and the next run set, or the schedule ended with why.
     */
    recordScheduleRun: (id: string, firedAt: number, after: { next: number } | { ended: string }) =>
      transaction(() => {
        run('update schedules set runs = runs + 1, last_run_at = ?, last_error = null, updated_at = ? where id = ?', firedAt, firedAt, id)
        if ('next' in after) run('update schedules set next_run_at = ? where id = ?', after.next, id)
        else end(id, 'done', after.ended, firedAt)
        return Number(one<{ id: number }>('insert into schedule_runs (schedule_id, fired_at, self) select id, ?, coalesce(created_by = bot_id, 0) from schedules where id = ? returning id', firedAt, id)?.id ?? 0)
      }),
    /** What a run delivered: the turn it put in a thread (and the job a new-job run opened), or why it couldn't. */
    deliveredScheduleRun: (runId: number, scheduleId: string, out: { messageId: string; jobId: string } | { error: string }) =>
      transaction(() => {
        if ('error' in out) {
          run('update schedule_runs set error = ? where id = ?', out.error, runId)
          run('update schedules set last_error = ? where id = ?', out.error, scheduleId)
          return
        }
        run('update schedule_runs set message_id = ?, job_id = ? where id = ?', out.messageId, out.jobId, runId)
        run('update schedules set last_job_id = case when new_job = 1 then ? else last_job_id end where id = ?', out.jobId, scheduleId)
      }),
    /** A turn a bot's own schedule delivered to it (its wake-up), whose reply reports to no one. */
    isSelfWake: (messageId: string): boolean => !!one('select 1 from schedule_runs where message_id = ? and self = 1', messageId),
    /** Ends a schedule (cancelled, or done when it can't go on); false when it wasn't active. */
    endSchedule: (id: string, reason: string, status: Exclude<ScheduleStatus, 'active'> = 'cancelled', now = Date.now()) => end(id, status, reason, now),
    /** Cancels every active schedule on a job; returns how many. */
    cancelJobSchedules: (jobId: string, reason: string, now = Date.now()): number =>
      Number(
        run(`update schedules set status = 'cancelled', ended_reason = ?, next_run_at = null, updated_at = ? where job_id = ? and status = 'active'`, reason, now, jobId).changes
      )
  }
}
