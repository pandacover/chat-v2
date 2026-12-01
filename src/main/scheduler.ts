// The scheduler's arithmetic, pure: cron rules, when a schedule first runs, when it runs next after
// a run, and what a bot may ask for. services/Scheduler.ts keeps the timers and the database.
//
// Times are local, as the user reads them (cron "0 9 * * 1-5" is 9:00 on weekdays where they are).
// A run that came due while the app was closed runs once when it opens, never as a burst, and the
// next run is worked out from then: an interval counts from when it actually ran, a cron rule takes
// its next match after that moment.
import { MIN_INTERVAL_MS, MIN_INTERVAL_MINUTES, type Schedule, type ScheduleRule } from '@shared/schedules'

/** How far ahead a cron rule is searched for its next run before it counts as never running. */
const CRON_HORIZON_MS = 5 * 366 * 24 * 60 * 60_000
/** The longest interval a schedule may have. */
export const MAX_INTERVAL_MS = 366 * 24 * 60 * 60_000
/** The most runs a schedule may be given. */
export const MAX_RUNS = 10_000

export interface Cron {
  minutes: ReadonlySet<number>
  hours: ReadonlySet<number>
  days: ReadonlySet<number>
  months: ReadonlySet<number>
  weekdays: ReadonlySet<number>
  /** Day of month and day of week were both given (not *): either matching is enough, as cron has it. */
  daysOrWeekdays: boolean
  /** Only the day of week was given. */
  weekdaysOnly: boolean
}

const MACROS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *'
}
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES, base: 1 },
  { name: 'day of week', min: 0, max: 7, names: DAY_NAMES, base: 0 }
] as const

const parseField = (text: string, f: (typeof FIELDS)[number]): Set<number> | string => {
  const out = new Set<number>()
  const value = (v: string): number | null => {
    const low = v.toLowerCase()
    if ('names' in f) {
      const i = (f.names as readonly string[]).indexOf(low)
      if (i >= 0) return i + f.base
    }
    if (!/^\d+$/.test(v)) return null
    const n = Number(v)
    return n >= f.min && n <= f.max ? n : null
  }
  for (const part of text.split(',')) {
    const [range, stepText, extra] = part.split('/')
    if (extra !== undefined || !range) return `“${part}” in the ${f.name} field isn't a value, range or step`
    const step = stepText === undefined ? 1 : /^\d+$/.test(stepText) ? Number(stepText) : 0
    if (step < 1) return `the step in “${part}” (${f.name}) must be a whole number of at least 1`
    let lo: number | null
    let hi: number | null
    if (range === '*') {
      lo = f.min
      hi = f.max
    } else if (range.includes('-')) {
      const [a, b, more] = range.split('-')
      if (more !== undefined) return `“${part}” in the ${f.name} field isn't a range`
      lo = value(a ?? '')
      hi = value(b ?? '')
    } else {
      lo = value(range)
      // "5/15" runs from 5 to the end in steps of 15.
      hi = stepText === undefined ? lo : f.max
    }
    if (lo === null || hi === null) return `“${part}” is out of range for the ${f.name} (${f.min} to ${f.max})`
    if (lo > hi) return `“${part}” in the ${f.name} field runs backwards`
    for (let n = lo; n <= hi; n += step) out.add(n)
  }
  return out
}

/** A cron rule (five fields: minute hour day-of-month month day-of-week, or a macro like @daily), or what is wrong with it. */
export const parseCron = (expr: string): Cron | { error: string } => {
  const text = MACROS[expr.trim().toLowerCase()] ?? expr.trim()
  const parts = text.split(/\s+/).filter(Boolean)
  if (parts.length !== 5)
    return { error: `A cron rule has five fields (minute hour day-of-month month day-of-week), like “0 9 * * 1-5”; “${expr}” has ${parts.length}.` }
  const sets: Set<number>[] = []
  for (const [i, f] of FIELDS.entries()) {
    const set = parseField(parts[i]!, f)
    if (typeof set === 'string') return { error: `The cron rule “${expr}” doesn't read: ${set}.` }
    sets.push(set)
  }
  const [minutes, hours, days, months, weekdays] = sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>]
  // 7 is Sunday too.
  if (weekdays.delete(7)) weekdays.add(0)
  const dayGiven = !parts[2]!.startsWith('*')
  const weekdayGiven = !parts[4]!.startsWith('*')
  return { minutes, hours, days, months, weekdays, daysOrWeekdays: dayGiven && weekdayGiven, weekdaysOnly: weekdayGiven && !dayGiven }
}

const dayMatches = (c: Cron, d: Date) => {
  if (c.daysOrWeekdays) return c.days.has(d.getDate()) || c.weekdays.has(d.getDay())
  if (c.weekdaysOnly) return c.weekdays.has(d.getDay())
  return c.days.has(d.getDate())
}

/** The first minute after `after` that the rule matches (local time), or null when there is none within five years. */
export const cronNext = (c: Cron, after: number): number | null => {
  const d = new Date(after)
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() + 1)
  const limit = after + CRON_HORIZON_MS
  for (let guard = 0; guard < 200_000 && d.getTime() <= limit; guard++) {
    const was = d.getTime()
    if (!c.months.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1)
      d.setHours(0, 0, 0, 0)
    } else if (!dayMatches(c, d)) {
      d.setDate(d.getDate() + 1)
      d.setHours(0, 0, 0, 0)
    } else if (!c.hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0)
    } else if (!c.minutes.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0)
    } else return d.getTime()
    // A clock change can land a step where it started: move on a minute.
    if (d.getTime() <= was) d.setTime(was + 60_000)
  }
  return null
}

/** The shortest gap between a rule's runs, over its next `count` runs from `from` (Infinity with fewer than two). */
export const cronMinGap = (c: Cron, from: number, count = 400): number => {
  let gap = Infinity
  let last = cronNext(c, from)
  for (let i = 1; last !== null && i < count; i++) {
    const next = cronNext(c, last)
    if (next === null) break
    gap = Math.min(gap, next - last)
    last = next
  }
  return gap
}

/** What a bot asks schedule_task for, its times already read (ms since the epoch). */
export interface ScheduleAsk {
  /** A one-off: at this time; with `everyMs` or `cron`, the first run (not before it, for cron). */
  at?: number | undefined
  everyMs?: number | undefined
  cron?: string | undefined
  endsAt?: number | undefined
  maxRuns?: number | undefined
}

/** A schedule's rule, ends and first run, or what is wrong with what was asked. */
export const planSchedule = (
  ask: ScheduleAsk,
  now: number
): { rule: ScheduleRule; firstRun: number; endsAt: number | null; maxRuns: number | null } | { error: string } => {
  const min = `${MIN_INTERVAL_MINUTES} minutes`
  if (ask.everyMs !== undefined && ask.cron !== undefined) return { error: 'Give every_minutes or cron, not both.' }
  if (ask.at !== undefined && !Number.isFinite(ask.at)) return { error: "The time it should run at doesn't read as a date and time." }
  if (ask.at !== undefined && ask.at < now + MIN_INTERVAL_MS - 1000)
    return { error: `Its first run must be at least ${min} from now (it is ${new Date(now).toString()} now).` }
  if (ask.endsAt !== undefined && !Number.isFinite(ask.endsAt)) return { error: "The end time doesn't read as a date and time." }
  if (ask.maxRuns !== undefined && (!Number.isInteger(ask.maxRuns) || ask.maxRuns < 1 || ask.maxRuns > MAX_RUNS))
    return { error: `max_runs is a whole number from 1 to ${MAX_RUNS}.` }
  let rule: ScheduleRule
  let firstRun: number
  if (ask.everyMs !== undefined) {
    if (!Number.isFinite(ask.everyMs) || ask.everyMs < MIN_INTERVAL_MS - 1000) return { error: `A schedule runs at most every ${min}.` }
    if (ask.everyMs > MAX_INTERVAL_MS) return { error: 'A schedule runs at least once a year.' }
    rule = { kind: 'interval', everyMs: Math.round(ask.everyMs) }
    firstRun = ask.at ?? now + rule.everyMs
  } else if (ask.cron !== undefined) {
    const cron = parseCron(ask.cron)
    if ('error' in cron) return cron
    const first = cronNext(cron, Math.max(now + MIN_INTERVAL_MS - 60_000, (ask.at ?? 0) - 60_000))
    if (first === null) return { error: `The cron rule “${ask.cron}” never matches a date in the next five years.` }
    if (cronMinGap(cron, first - 60_000) < MIN_INTERVAL_MS) return { error: `The cron rule “${ask.cron}” runs more often than every ${min}, the most a schedule may.` }
    rule = { kind: 'cron', cron: ask.cron.trim() }
    firstRun = first
  } else if (ask.at !== undefined) {
    rule = { kind: 'once', at: ask.at }
    firstRun = ask.at
  } else return { error: 'Say when it runs: in_minutes or at for once, every_minutes or cron to repeat.' }
  const endsAt = rule.kind === 'once' ? null : (ask.endsAt ?? null)
  if (endsAt !== null && endsAt < firstRun) return { error: 'It would end before its first run.' }
  return { rule, firstRun, endsAt, maxRuns: rule.kind === 'once' ? null : (ask.maxRuns ?? null) }
}

/**
 * After a run at `firedAt` (its `runs` counting this one): when it runs next, or why it is over.
 * An interval counts from when it ran, so a run caught up late isn't followed by another at once.
 */
export const afterRun = (s: Pick<Schedule, 'rule' | 'endsAt' | 'maxRuns' | 'runs'>, firedAt: number): { next: number } | { ended: string } => {
  if (s.rule.kind === 'once') return { ended: 'Ran once, as asked.' }
  if (s.maxRuns !== null && s.runs >= s.maxRuns) return { ended: `Ran ${s.runs} time${s.runs === 1 ? '' : 's'}, as many as asked.` }
  let next: number | null
  if (s.rule.kind === 'interval') next = firedAt + s.rule.everyMs
  else {
    const cron = parseCron(s.rule.cron)
    next = 'error' in cron ? null : cronNext(cron, firedAt)
  }
  if (next === null) return { ended: 'Its rule has no later run.' }
  if (s.endsAt !== null && next > s.endsAt) return { ended: 'Past its end time.' }
  return { next }
}

/**
 * A time a bot gave: an ISO date and time (with or without an offset; without, it is local), or
 * NaN when it doesn't read.
 */
export const readTime = (text: string): number => {
  const t = text.trim()
  // "2026-12-01 15:30" reads as local time once the space is a T.
  const iso = /^\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}/.test(t) ? t.replace(' ', 'T') : t
  if (!/^\d{4}-\d{2}-\d{2}/.test(iso)) return NaN
  return Date.parse(iso)
}

/** A time as the bots read it: local, with the weekday and the offset from UTC. */
export const localTime = (ms: number) => {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const day = d.toLocaleDateString('en-US', { weekday: 'short' })
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} ${day} (UTC${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)})`
}
