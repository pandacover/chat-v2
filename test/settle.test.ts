import { describe, expect, test } from 'bun:test'
import { QUIET_MS, settleable } from '../src/shared/settle'
import type { Job, ListedSession, ThreadState } from '../src/shared/types'

const NOW = 10_000_000_000
const OLD = NOW - QUIET_MS - 1

const job = (id: string, over: Partial<Job> = {}): Job => ({
  id,
  title: id,
  status: 'open',
  ownerBotId: null,
  parentJobId: null,
  summary: null,
  approvesForUser: null,
  usage: null,
  createdAt: OLD,
  updatedAt: OLD,
  threadId: `t-${id}`,
  ...over
})
const thread = (jobId: string, id = `t-${jobId}`, state: Partial<ThreadState> = {}, over: Partial<ListedSession> = {}) =>
  ({
    id,
    jobId,
    updatedAt: OLD,
    pinnedAt: null,
    state: { readAt: OLD, activityAt: OLD - 5, streaming: false, lastReply: 'complete', limitPaused: false, ...state },
    ...over
  }) as unknown as ListedSession

const run = (jobs: Job[], threads: ListedSession[], o: { scheduled?: string[]; waitingIn?: string[] } = {}) =>
  settleable({ jobs, threads, scheduled: new Set(o.scheduled ?? []), waitingIn: new Set(o.waitingIn ?? []), now: NOW }).map((j) => j.id)

describe('settling quiet jobs', () => {
  test('a quiet open job settles; a finished, recent, pinned or scheduled one does not', () => {
    const jobs = [job('quiet'), job('done', { status: 'done' }), job('recent', { updatedAt: NOW - 1000 }), job('pinned'), job('scheduled')]
    const threads = [thread('quiet'), thread('done'), thread('recent'), thread('pinned', undefined, {}, { pinnedAt: OLD }), thread('scheduled')]
    expect(run(jobs, threads, { scheduled: ['scheduled'] })).toEqual(['quiet'])
  })

  test("anything going on in any of a job's threads keeps it open", () => {
    const jobs = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => job(id))
    const threads = [
      thread('a'),
      thread('a', 'bot-a', { streaming: true }),
      thread('b'),
      thread('b', 'bot-b', { lastReply: 'error' }),
      thread('c'),
      thread('c', 'bot-c', { limitPaused: true }),
      thread('d'),
      thread('d', 'bot-d'),
      thread('e', undefined, { activityAt: OLD + 10, readAt: OLD }),
      thread('f'),
      thread('f', 'bot-f', { activityAt: NOW - 1000 })
    ]
    expect(run(jobs, threads, { waitingIn: ['bot-d'] })).toEqual([])
  })

  test("a bot's own thread never opened doesn't count as unread", () => {
    expect(run([job('j')], [thread('j'), thread('j', 'bot-j', { readAt: null, activityAt: OLD })])).toEqual(['j'])
  })
})
