// Schedules: a bot's own future work (services/Scheduler.ts). A schedule wakes a bot in a job's
// thread with a message it wrote ahead of time, once or on a rule, or opens a new job for a bot on
// each run. Shared so the renderer can list them and say when each runs next.

/** When a schedule runs: once at a time, every so many milliseconds, or on a cron rule (local time). */
export type ScheduleRule = { kind: 'once'; at: number } | { kind: 'interval'; everyMs: number } | { kind: 'cron'; cron: string }

export type ScheduleStatus = 'active' | 'done' | 'cancelled'

/**
 * What a watch checks (main/watching.ts): an address, read for a few JSON fields or what a pattern
 * matches, or a GitHub pull request or workflow run. Secrets go in as `{{secret:name}}` (a header's
 * value, or `token`, a secret's name), resolved only when it is fetched.
 */
export type Watch =
  | { kind: 'url'; url: string; headers?: Record<string, string>; fields?: string[]; match?: string; when?: { field: string; is: string[] } }
  | { kind: 'github_pr'; repo: string; number: number; token?: string }
  | { kind: 'github_run'; repo: string; runId: number; token?: string }

/** Where a watch looks, for people: the page, not the API. */
export const watchAddress = (w: Watch) =>
  w.kind === 'url' ? w.url : w.kind === 'github_pr' ? `github.com/${w.repo}/pull/${w.number}` : `github.com/${w.repo}/actions/runs/${w.runId}`

/** What a watch read, as people are shown it: not the count of running checks (`checks` says it), nor a pull request that isn't a draft. */
export const readingsOf = (values: Record<string, string> | null | undefined): Array<[string, string]> =>
  Object.entries(values ?? {}).filter(([f, v]) => f !== 'running' && !(f === 'draft' && v === 'false'))

/** A watch's wake, read back from its text (Scheduler.ts watchWakeText) so a thread can show it as a card. */
export interface WatchWake {
  id: string
  address: string
  /** What changed, field by field (`from` null: a value it read, with nothing to compare). */
  changes: Array<{ field: string; from: string | null; to: string }>
  /** Why it stopped watching, when it did. */
  stopped: string | null
  /** The bot's own message: what to do on a change. */
  message: string
}

const WATCH_HEAD = /^\[Watch (\w+) · (.+?)( changed| · stopped watching) · [^\]\n]+\]\n/

/** A watch's wake from its text, or null when the text isn't one. */
export const parseWatchWake = (text: string): WatchWake | null => {
  const m = WATCH_HEAD.exec(text)
  if (!m) return null
  const rest = text.slice(m[0].length)
  if (m[3] === ' changed') {
    const b = /^<watched>\n([\s\S]*?)\n<\/watched>\n?([\s\S]*)$/.exec(rest)
    if (!b) return null
    const changes = b[1]!
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf(': ')
        const field = at < 0 ? line : line.slice(0, at)
        const value = at < 0 ? '' : line.slice(at + 2)
        const arrow = value.indexOf(' → ')
        return arrow < 0 ? { field, from: null, to: value } : { field, from: value.slice(0, arrow), to: value.slice(arrow + 3) }
      })
    return { id: m[1]!, address: m[2]!, changes, stopped: null, message: b[2]!.trim() }
  }
  const s = /^([\s\S]*?) What you asked to do when it changed:\n([\s\S]*)$/.exec(rest)
  return { id: m[1]!, address: m[2]!, changes: [], stopped: (s ? s[1]! : rest).trim(), message: s ? s[2]!.trim() : '' }
}

/** Where a watch is: what it saw, and how its checks are going. */
export interface WatchState {
  /** The values at its last wake (or when it was set): a change is counted from these. */
  seen: Record<string, string> | null
  /** The values at its last check. */
  latest: Record<string, string> | null
  checkedAt: number | null
  /** Why its last check failed, if it did. */
  error: string | null
  /** Checks failed in a row. */
  failures: number
}

export interface Schedule {
  /** Short, so a bot can name it: 8 hex characters. */
  id: string
  /** The bot it wakes (or opens a new job for). */
  botId: string
  /** The bot that made it; null once that bot is gone. */
  createdBy: string | null
  /** The job it wakes the bot on; null for a schedule that opens a new job on each run. */
  jobId: string | null
  /** The thread it delivers into (the bot's own thread on the job, or the job's shared thread); found again when null. */
  sessionId: string | null
  /** Each run opens a new job for the bot, `title` its title, the message its task. */
  newJob: boolean
  title: string | null
  message: string
  rule: ScheduleRule
  /** No run after this time. */
  endsAt: number | null
  /** No more runs once it has run this many times. */
  maxRuns: number | null
  runs: number
  /** The next run; null once it has ended. */
  nextRunAt: number | null
  lastRunAt: number | null
  /** The job its last run opened (new-job schedules). */
  lastJobId: string | null
  /** Why its last run couldn't be delivered, if it couldn't. */
  lastError: string | null
  status: ScheduleStatus
  /** Why it ended, in a few words. */
  endedReason: string | null
  /** A watch: the app checks this on each run, with no model, and wakes the bot only when it changes. */
  watch: Watch | null
  watchState: WatchState | null
  createdAt: number
  updatedAt: number
}

/** The shortest gap a schedule may run at, and how far ahead a one-off must be. */
export const MIN_INTERVAL_MINUTES = 5
export const MIN_INTERVAL_MS = MIN_INTERVAL_MINUTES * 60_000
/** Active schedules one bot may have. */
export const MAX_ACTIVE_PER_BOT = 10

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** An interval in words: "every 90 minutes", "every 2 hours", "every day". */
export const everyText = (ms: number) => {
  // Only tests check this often (CHAT_V2_WATCH_EVERY_MS); bots' schedules are minutes apart at least.
  if (ms < 60_000) return `every ${plural(Math.max(1, Math.round(ms / 1000)), 'second')}`
  const minutes = Math.round(ms / 60_000)
  if (minutes % (24 * 60) === 0) return minutes === 24 * 60 ? 'every day' : `every ${plural(minutes / (24 * 60), 'day')}`
  if (minutes % 60 === 0) return minutes === 60 ? 'every hour' : `every ${plural(minutes / 60, 'hour')}`
  return `every ${plural(minutes, 'minute')}`
}

/** When a run is, for a list: "in 12 min", "in 3 h", "tomorrow 09:00", "Fri 09:00", or a date; "due now" once it is. */
export const nextRunText = (at: number | null, now: number) => {
  if (at === null) return 'not again'
  const ms = at - now
  if (ms <= 30_000) return 'due now'
  if (ms < 60 * 60_000) return `in ${Math.max(1, Math.round(ms / 60_000))} min`
  const d = new Date(at)
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (ms < 6 * 60 * 60_000) return `in ${Math.round(ms / (60 * 60_000))} h · ${time}`
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((day(d) - day(new Date(now))) / (24 * 60 * 60_000))
  if (days === 0) return `today ${time}`
  if (days === 1) return `tomorrow ${time}`
  if (days < 7) return `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`
}

/** A schedule's rule in a few words, for the list and the bots. */
export const ruleText = (s: Pick<Schedule, 'rule' | 'endsAt' | 'maxRuns'>, time: (ms: number) => string = (ms) => new Date(ms).toLocaleString()) => {
  const base = s.rule.kind === 'once' ? `once, at ${time(s.rule.at)}` : s.rule.kind === 'interval' ? everyText(s.rule.everyMs) : `on cron “${s.rule.cron}”`
  const ends = [s.maxRuns ? `${plural(s.maxRuns, 'run')} at most` : '', s.endsAt ? `until ${time(s.endsAt)}` : ''].filter(Boolean)
  return s.rule.kind === 'once' || ends.length === 0 ? base : `${base}, ${ends.join(', ')}`
}
