// One streamed call of OpenAI's Responses API, with retries. Requests are always streamed and
// stateless (store: false): every call carries the whole conversation, so a ChatGPT sign-in (which
// requires both) and an API key work the same way. Failures come back as ApiError with the kind of
// failure the app words for the user (driver.ts describeFailure).
//
// What can go wrong on the way, and what happens:
// - no answer at all (a hung server or a dead network path): each attempt gets HEADERS_TIMEOUT_MS to
//   answer, then it is tried again;
// - a stream that goes quiet: after IDLE_TIMEOUT_MS without a byte it is cut and reported as a
//   retryable drop (query.ts picks the reply up where it stopped);
// - an access token refused before its expiry (401): a ChatGPT sign-in gets a fresh one and the
//   request goes again, once;
// - 429, 5xx, overload and connection errors: retried with exponential backoff and jitter, or after
//   what Retry-After asked.
import type { Credentials, FetchFn, SDKAssistantMessageError } from './types'

export const DEFAULT_BASE_URL = 'https://api.openai.com/v1'

const envMs = (name: string, fallback: number) => {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? v : fallback
}
/** How long a request may wait for the server to start answering (TOMO_HTTP_HEADERS_TIMEOUT_MS). */
export const headersTimeoutMs = () => envMs('TOMO_HTTP_HEADERS_TIMEOUT_MS', 90_000)
/** How long an open stream may go without a byte before it counts as dropped (TOMO_STREAM_IDLE_TIMEOUT_MS). Reasoning can be quiet for a while, so this is long. */
export const idleTimeoutMs = () => envMs('TOMO_STREAM_IDLE_TIMEOUT_MS', 300_000)
/** The first retry's wait; each next one doubles (TOMO_RETRY_BASE_MS). */
const retryBaseMs = () => envMs('TOMO_RETRY_BASE_MS', 500)

export interface ClientOptions {
  credentials: Credentials
  baseURL?: string
  fetch?: FetchFn
  clientApp?: string
  signal: AbortSignal
  /** Called before each retry, with its number (1, 2, …) and why. */
  onRetry?: (attempt: number, why: string) => void
  /** How many times a failed request is retried before giving up. */
  maxRetries?: number
  /** Called once the response's stream has opened (every retry of the request is behind it). */
  onOpen?: () => void
  /** Overrides headersTimeoutMs() and idleTimeoutMs(). */
  headersTimeoutMs?: number
  idleTimeoutMs?: number
}

/** A Responses API stream event (only the fields read here). */
export interface ResponseEvent {
  type: string
  [k: string]: unknown
}

export class ApiError extends Error {
  constructor(
    readonly kind: SDKAssistantMessageError,
    message: string,
    readonly status: number | null = null,
    readonly code: string | null = null,
    /** Worth trying again (a dropped connection, an overload, a 5xx, a short rate limit). */
    readonly retryable = false,
    /** Seconds the server asked to wait. */
    readonly retryAfter: number | null = null
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export const abortError = () => Object.assign(new Error('The reply was stopped'), { name: 'AbortError' })

/** The kind of failure an HTTP status and error code mean. */
export const classify = (status: number | null, code: string | null, message: string): { kind: SDKAssistantMessageError; retryable: boolean } => {
  const c = code ?? ''
  if (c === 'subscription_sharing_usage_limit_exceeded' || c === 'usage_limit_reached') return { kind: 'rate_limit', retryable: false }
  if (c === 'subscription_sharing_usage_unavailable') return { kind: 'overloaded', retryable: true }
  if (c === 'subscription_sharing_invalid_user' || c === 'invalid_api_key' || status === 401) return { kind: 'authentication_failed', retryable: false }
  if (c === 'insufficient_quota' || c === 'billing_hard_limit_reached' || status === 402) return { kind: 'billing_error', retryable: false }
  if (c === 'model_not_found' || (status === 404 && /model/i.test(message))) return { kind: 'model_not_found', retryable: false }
  if (status === 403) return { kind: 'oauth_org_not_allowed', retryable: false }
  if (status === 429) return { kind: 'rate_limit', retryable: true }
  if (c === 'server_is_overloaded' || c === 'slow_down' || status === 503 || status === 529) return { kind: 'overloaded', retryable: true }
  if (c === 'context_length_exceeded') return { kind: 'invalid_request', retryable: false }
  if (status !== null && status >= 500) return { kind: 'server_error', retryable: true }
  if (status !== null && status >= 400) return { kind: 'invalid_request', retryable: false }
  return { kind: 'server_error', retryable: true }
}

/**
 * What a failed response said. OpenAI's usual body is `{ error: { message, code, param } }`, but a
 * ChatGPT sign-in can also answer `{ detail: "..." }` (or a list of `{ msg }`), and a proxy plain
 * text, so each is read; the status text is often empty, so it is never the only words.
 */
export const errorFrom = async (res: Response): Promise<ApiError> => {
  let raw = ''
  try {
    raw = await res.text()
  } catch {
    // No body.
  }
  let message = ''
  let code: string | null = null
  try {
    const body = JSON.parse(raw) as { error?: { message?: string; code?: string | null; type?: string; param?: string | null } | string; detail?: unknown; message?: unknown }
    const e = body.error && typeof body.error === 'object' ? body.error : null
    if (e?.message) message = e.message
    else if (typeof body.error === 'string') message = body.error
    else if (typeof body.detail === 'string') message = body.detail
    else if (Array.isArray(body.detail))
      message = body.detail
        .map((d) => (typeof d === 'string' ? d : typeof d?.msg === 'string' ? d.msg : ''))
        .filter(Boolean)
        .join('; ')
    else if (typeof body.message === 'string') message = body.message
    code = e?.code ?? e?.type ?? null
    if (e?.param && !message.includes(e.param)) message = `${message || 'Invalid parameter'} (parameter: ${e.param})`
    if (!message && code) message = code
  } catch {
    // Not JSON: the text itself.
    message = raw.replace(/\s+/g, ' ').trim().slice(0, 300)
  }
  if (!message) message = res.statusText.trim() || 'No details were given.'
  const after = Number(res.headers.get('retry-after'))
  const { kind, retryable } = classify(res.status, code, message)
  return new ApiError(kind, `API Error: ${res.status} ${message}`, res.status, code, retryable, Number.isFinite(after) && after > 0 ? after : null)
}

/** A stream that went `ms` without a byte: dropped, as far as the reply is concerned. */
export const stalledError = (ms: number) =>
  new ApiError('server_error', `The connection went quiet for ${Math.round(ms / 1000)}s, so it was dropped.`, null, 'stream_stalled', true)

/**
 * Server-sent events from a response body: one parsed JSON object per `data:` event. With `idleMs`,
 * a body that sends nothing for that long is cancelled and throws a retryable stalledError.
 */
export async function* sseEvents(body: ReadableStream<Uint8Array>, signal: AbortSignal, idleMs?: number): AsyncGenerator<ResponseEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let stalled = false
  let idle: ReturnType<typeof setTimeout> | undefined
  const stop = () => void reader.cancel().catch(() => undefined)
  const arm = () => {
    if (!idleMs) return
    clearTimeout(idle)
    idle = setTimeout(() => ((stalled = true), stop()), idleMs)
  }
  signal.addEventListener('abort', stop)
  try {
    for (;;) {
      arm()
      const { value, done } = await reader.read().catch((e) => {
        if (stalled || signal.aborted) return { value: undefined, done: true as const }
        throw e
      })
      clearTimeout(idle)
      if (signal.aborted) throw abortError()
      if (stalled) throw stalledError(idleMs!)
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let end: number
      while ((end = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const block = buffer.slice(0, end)
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '')
        const data = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n')
        if (!data || data === '[DONE]') continue
        try {
          yield JSON.parse(data) as ResponseEvent
        } catch {
          // A malformed event: skip it.
        }
      }
    }
  } finally {
    clearTimeout(idle)
    signal.removeEventListener('abort', stop)
    // An event loop left early (an error event, the caller stopped): the body is closed, not left open.
    if (!signal.aborted) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/** Waits `ms`, or throws an AbortError as soon as `signal` aborts. */
export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(abortError())
    const t = setTimeout(() => (signal.removeEventListener('abort', on), resolve()), ms)
    const on = () => (clearTimeout(t), reject(abortError()))
    signal.addEventListener('abort', on, { once: true })
  })

/** How long to wait before retry `attempt` (1-based): exponential with jitter, or what the server asked. */
export const backoff = (attempt: number, retryAfter: number | null) =>
  retryAfter !== null ? Math.min(retryAfter * 1000, 60_000) : Math.min(retryBaseMs() * 2 ** (attempt - 1), 30_000) * (0.5 + Math.random())

const bearer = async (c: Credentials) => (c.kind === 'apiKey' ? c.key : await c.token())

/** An opened stream, and how to close the request behind it. */
interface Opened {
  body: ReadableStream<Uint8Array>
  /** Ends this request's connection (its own controller, apart from the caller's signal). */
  close: () => void
}

/**
 * Opens a streamed Responses API call: the events, once the server has accepted it. A failure
 * before any event arrived is retried (`maxRetries`, default 8); `stream` handles the rest. Each
 * attempt has its own controller, so a server that never answers is given up on after the headers
 * timeout without stopping the reply.
 */
const open = async (path: string, body: unknown, o: ClientOptions): Promise<Opened> => {
  const f = o.fetch ?? fetch
  const url = `${(o.baseURL ?? process.env.OPENAI_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '')}${path}`
  const max = o.maxRetries ?? 8
  const waitMs = o.headersTimeoutMs ?? headersTimeoutMs()
  const payload = JSON.stringify(body)
  let refreshed = false
  for (let attempt = 0; ; attempt++) {
    if (o.signal.aborted) throw abortError()
    let failure: ApiError
    const request = new AbortController()
    const onAbort = () => request.abort()
    o.signal.addEventListener('abort', onAbort, { once: true })
    let timedOut = false
    const timer = setTimeout(() => ((timedOut = true), request.abort()), waitMs)
    const close = () => (o.signal.removeEventListener('abort', onAbort), request.abort())
    try {
      const token = await bearer(o.credentials)
      const res = await f(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(o.clientApp ? { 'user-agent': o.clientApp } : {})
        },
        body: payload,
        signal: request.signal
      })
      clearTimeout(timer)
      if (res.ok && res.body) return { body: res.body, close }
      failure = res.ok ? new ApiError('server_error', 'The API sent an empty response.', res.status, null, true) : await errorFrom(res)
      close()
      if (failure.code === 'subscription_sharing_invalid_user' && o.credentials.kind === 'chatgpt') o.credentials.invalidate?.()
      // A ChatGPT token refused before its expiry (revoked, clock skew): a fresh one, once.
      else if (failure.status === 401 && o.credentials.kind === 'chatgpt' && o.credentials.refresh && !refreshed) {
        refreshed = true
        try {
          await o.credentials.refresh()
        } catch (e) {
          if ((e as { code?: string }).code === 'reauth_required') throw new ApiError('authentication_failed', (e as Error).message)
          throw failure
        }
        o.onRetry?.(attempt + 1, 'The sign-in was refreshed.')
        continue
      }
    } catch (e) {
      clearTimeout(timer)
      close()
      if (o.signal.aborted) throw abortError()
      if (e instanceof ApiError) throw e
      // A sign-in that can't produce a token is not worth retrying.
      if ((e as { code?: string }).code === 'reauth_required') throw new ApiError('authentication_failed', (e as Error).message)
      failure = timedOut
        ? new ApiError('server_error', `The API didn't answer within ${Math.round(waitMs / 1000)}s.`, null, 'headers_timeout', true)
        : new ApiError('server_error', `Connection error: ${(e as Error).message}`, null, null, true)
    }
    if (!failure.retryable || attempt >= max) throw failure
    o.onRetry?.(attempt + 1, failure.message)
    await sleep(backoff(attempt + 1, failure.retryAfter), o.signal)
  }
}

/** A streamed `POST /responses`: every event until the response ends. Throws ApiError when it fails. */
export async function* streamResponse(body: Record<string, unknown>, o: ClientOptions): AsyncGenerator<ResponseEvent> {
  const opened = await open('/responses', { ...body, stream: true, store: false }, o)
  o.onOpen?.()
  try {
    yield* events(opened.body, o)
  } finally {
    opened.close()
  }
}

/** The events of an opened stream, until it ends; throws ApiError when it fails or is cut off. */
async function* events(stream: ReadableStream<Uint8Array>, o: ClientOptions): AsyncGenerator<ResponseEvent> {
  let ended = false
  const failed = (err: { code?: string; message?: string } | undefined, fallback: string) => {
    const { kind, retryable } = classify(null, err?.code ?? null, err?.message ?? '')
    return new ApiError(kind, err?.message ?? fallback, null, err?.code ?? null, retryable)
  }
  for await (const e of sseEvents(stream, o.signal, o.idleTimeoutMs ?? idleTimeoutMs())) {
    if (e.type === 'error') throw failed(e as { code?: string; message?: string }, 'The API stopped with an error.')
    if (e.type === 'response.failed') throw failed((e.response as { error?: { code?: string; message?: string } } | undefined)?.error, 'The response failed.')
    yield e
    if (e.type === 'response.completed' || e.type === 'response.incomplete') ended = true
  }
  // A stream that ends without its last event was cut off.
  if (!ended) throw new ApiError('server_error', 'The connection closed before the response finished.', null, null, true)
}
