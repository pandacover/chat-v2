// Settling: finishing, in one go, the jobs that went quiet without being marked finished. The
// sidebar offers it on its Settled section, and Tomo does it when asked (agent/appSettings.ts
// finish_quiet_jobs). Finishing files each job in memory's archive and can be undone (Reopen).
import type { Job, ListedSession } from './types'

/** A job that has been quiet this long may be settled (the sidebar's Settled section: sections.ts SETTLE_AFTER_MS). */
export const QUIET_MS = 60 * 60 * 1000

export interface SettleInput {
  jobs: readonly Job[]
  /** Every thread, the jobs' own and their bots' threads on them. */
  threads: readonly ListedSession[]
  /** Jobs with an active schedule: their work comes back later, and finishing would cancel it. */
  scheduled: ReadonlySet<string>
  /** Threads where something waits on the user (an approval, a Show-me step, a question card). */
  waitingIn: ReadonlySet<string>
  now: number
}

/**
 * The open jobs that can be finished: quiet for an hour, not pinned, no reply running, nothing
 * waiting on the user, no failed or paused reply, nothing unread, and no schedule still to run.
 */
export const settleable = (input: SettleInput): Job[] => {
  const byJob = new Map<string, ListedSession[]>()
  for (const t of input.threads) {
    if (!t.jobId) continue
    const list = byJob.get(t.jobId)
    if (list) list.push(t)
    else byJob.set(t.jobId, [t])
  }
  return input.jobs.filter((job) => {
    if (job.status !== 'open' || input.scheduled.has(job.id)) return false
    const threads = byJob.get(job.id) ?? []
    const own = threads.find((t) => t.id === job.threadId)
    if (!own || own.pinnedAt != null) return false
    const last = Math.max(job.updatedAt, ...threads.map((t) => Math.max(t.updatedAt, t.state.activityAt ?? 0)))
    if (input.now - last < QUIET_MS) return false
    // Unread counts on the job's own thread only, as the sidebar's badge does: bots' own threads are seldom opened.
    if (own.state.activityAt != null && own.state.activityAt > (own.state.readAt ?? 0)) return false
    return !threads.some(
      (t) => t.state.streaming || input.waitingIn.has(t.id) || t.state.lastReply === 'error' || t.state.lastReply === 'paused' || t.state.limitPaused
    )
  })
}
