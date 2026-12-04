// One HTTP request that is safe to send again (an upload whose answer is all that matters, like a
// transcription), made to survive a bad network: each try has a time limit that covers the answer's
// body too, and a dropped connection, a time-out, 408, 429 and 5xx are tried again with backoff and
// jitter (or after what Retry-After asked). Anything else comes back as the server sent it.
import { backoff, sleep } from './agent/runtime/client'

export interface Answer {
  status: number
  ok: boolean
  headers: Headers
  text: string
}

export interface RetryOptions {
  /** Tries in all (default 3). */
  attempts?: number
  /** Per try, from sending to the last byte of the answer. TOMO_HTTP_TIMEOUT_MS overrides it. */
  timeoutMs: number
  /** Stops the whole thing (the caller gave up). */
  signal?: AbortSignal
}

const retryableStatus = (s: number) => s === 408 || s === 429 || s >= 500

/** Thrown when every try failed without an answer (connection errors, time-outs). */
export class RequestFailed extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RequestFailed'
  }
}

export const requestWithRetry = async (send: (signal: AbortSignal) => Promise<Response>, o: RetryOptions): Promise<Answer> => {
  const attempts = Math.max(1, o.attempts ?? 3)
  const env = Number(process.env.TOMO_HTTP_TIMEOUT_MS)
  const timeoutMs = Number.isFinite(env) && env > 0 ? env : o.timeoutMs
  for (let attempt = 1; ; attempt++) {
    if (o.signal?.aborted) throw o.signal.reason ?? new Error('Stopped')
    const ctl = new AbortController()
    const stop = () => ctl.abort()
    o.signal?.addEventListener('abort', stop, { once: true })
    let timedOut = false
    const timer = setTimeout(() => ((timedOut = true), ctl.abort()), timeoutMs)
    let answer: Answer | null = null
    let why: string
    try {
      const res = await send(ctl.signal)
      answer = { status: res.status, ok: res.ok, headers: res.headers, text: await res.text() }
      if (!retryableStatus(answer.status)) return answer
      why = `HTTP ${answer.status}`
    } catch (e) {
      if (o.signal?.aborted) throw e
      why = timedOut ? `no answer within ${Math.round(timeoutMs / 1000)}s` : (e as Error)?.message || String(e)
    } finally {
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', stop)
    }
    if (attempt >= attempts) {
      if (answer) return answer
      throw new RequestFailed(why)
    }
    const after = Number(answer?.headers.get('retry-after'))
    await sleep(backoff(attempt, Number.isFinite(after) && after > 0 ? after : null), o.signal ?? new AbortController().signal)
  }
}
