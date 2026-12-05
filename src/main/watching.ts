// Watches (shared/schedules.ts Watch): checking something outside the app for a change, with no
// model, so a bot is woken only when what it waits on has changed (services/Scheduler.ts runs the
// checks on the schedule's interval). Pure apart from the `fetch` it is given.
//
// A check reads a few named values: fields of a JSON answer, or what a pattern matches in a page,
// or, for GitHub, a pull request's state and its checks, or a workflow run's status. "Changed" is a
// settled change, not any difference: a workflow run wakes its bot once it has completed, a pull
// request when it is merged, closed, pushed to, or its checks have all finished. Values seen in
// between are kept, so the wake says what changed since the last one.
//
// Fetching is narrow on purpose: http(s) only, no cookies (Node's fetch, not the app's session),
// a time limit, a size limit, and no redirects when a secret is sent, so a secret goes only to the
// address the user approved.
//
// What a check reads comes from outside: every value is scrubbed of the user's secrets (a page
// that echoes a header back must not hand a bot its token), and loses its angle brackets, so no
// value can close the <watched> fence it is shown to a bot in.
import { Script, createContext } from 'node:vm'
import type { Watch } from '@shared/schedules'
import { stableJson } from './agent/stuck'

export type Values = Record<string, string>

export type CheckResult =
  | { ok: true; values: Values }
  /** `lasting`: the address refuses (gone, or the token is), so watching on won't help. */
  | { ok: false; error: string; lasting: boolean; retryAfterMs?: number }

export interface CheckDeps {
  fetch: (url: string, init: { headers: Record<string, string>; redirect: 'follow' | 'manual'; signal: AbortSignal }) => Promise<Response>
  /** `{{secret:name}}` in a header made its value, or an error naming a missing secret. */
  withSecrets: (text: string) => { text: string } | { error: string }
  /** Masks the user's saved secrets in text read back (agent/secrets.ts scrubSecrets). */
  scrub?: (text: string) => string
  /** Where GitHub's API is (tests: a local server). */
  githubApi?: string
}

export const CHECK_TIMEOUT_MS = 20_000
/** The longest a bot's pattern may run over a page: a bad one mustn't hang the app. */
export const MATCH_TIMEOUT_MS = 250
export const MAX_BODY = 1_000_000
/** How long a value is kept and shown; longer ones are cut. */
const VALUE_CHARS = 120
const GITHUB_API = 'https://api.github.com'

/** A value as kept and shown: one line, no angle brackets (they could close a <watched> fence), cut short. */
const clip = (s: string) => {
  const line = s
    .replace(/\s+/g, ' ')
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .trim()
  return line.length > VALUE_CHARS ? `${line.slice(0, VALUE_CHARS - 1)}…` : line
}

/** A JSON value at a dotted path ("head.sha", "items.0.state"); undefined when it isn't there. */
export const atPath = (value: unknown, path: string): unknown => {
  let v = value
  for (const key of path.split('.')) {
    if (v === null || typeof v !== 'object') return undefined
    v = (v as Record<string, unknown>)[key]
  }
  return v
}

/** What `re` matches in `text` (its first group if it has one), with a time limit; null for none. */
export const matchWithin = (re: RegExp, text: string, ms = MATCH_TIMEOUT_MS): { found: string | null } | { error: string } => {
  try {
    const m = new Script('re.exec(text)').runInContext(createContext({ re, text }), { timeout: ms }) as RegExpExecArray | null
    return { found: m ? (m[1] ?? m[0]) : null }
  } catch {
    return { error: `The pattern took longer than ${ms} ms over the page: make it simpler.` }
  }
}

const shown = (v: unknown) => (v === undefined ? '(missing)' : typeof v === 'string' ? clip(v) : clip(stableJson(v)))

/** Reads a GitHub link or shorthand: a pull request (owner/repo#12, …/pull/12) or a workflow run (…/actions/runs/123). */
export const parseGithub = (text: string): { kind: 'github_pr'; repo: string; number: number } | { kind: 'github_run'; repo: string; runId: number } | null => {
  const t = text.trim()
  const pr = /^(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/pull\/)(\d+)\/?$/.exec(t)
  if (pr) return { kind: 'github_pr', repo: pr[1]!, number: Number(pr[2]) }
  const run = /^(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)(?:\/.*)?$/.exec(t)
  if (run) return { kind: 'github_run', repo: run[1]!, runId: Number(run[2]) }
  return null
}

export { watchAddress } from '@shared/schedules'

/** Why an address can't be watched, or null. */
export const urlProblem = (url: string, withSecret: boolean): string | null => {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return `“${url}” isn't a web address.`
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'Only http and https addresses can be watched.'
  if (withSecret && u.protocol !== 'https:') return 'A secret is sent only over https.'
  if (u.username || u.password) return 'Put credentials in a header with a secret, not in the address.'
  return null
}

const SECRET_IN = /\{\{secret:/
const SECRET_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/
const MAX_FIELDS = 8
const MAX_HEADERS = 10
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/
/** Header names that carry credentials: their values must be saved secrets, not pasted. */
const CREDENTIAL_HEADER = /auth|token|key|cookie|secret|session|password/i

/** What watch_for_change is given, as far as what it watches goes. */
export interface WatchSpec {
  fields?: string[] | undefined
  match?: string | undefined
  whenField?: string | undefined
  whenIs?: string[] | undefined
  headers?: Record<string, string> | undefined
  token?: string | undefined
}

/** A watch from what a bot asked for, or why it can't be one. */
export const readWatch = (what: string, spec: WatchSpec): { watch: Watch } | { error: string } => {
  const token = spec.token?.trim()
  if (token !== undefined && token !== '' && !SECRET_NAME.test(token))
    return { error: 'token is the name of a saved secret (list_secrets shows them), never the token itself. request_secret asks the user for one.' }
  const gh = parseGithub(what)
  if (gh) {
    if (spec.fields?.length || spec.match || spec.headers || spec.whenField)
      return { error: 'A pull request or run is watched as it is: leave out fields, match, headers and when_field.' }
    const auth = token ? { token } : {}
    return { watch: gh.kind === 'github_pr' ? { kind: 'github_pr', repo: gh.repo, number: gh.number, ...auth } : { kind: 'github_run', repo: gh.repo, runId: gh.runId, ...auth } }
  }
  if (token) return { error: 'token is for a GitHub pull request or run; for an address, send the secret in a header.' }
  const headers = Object.fromEntries(Object.entries(spec.headers ?? {}).map(([k, v]) => [k.trim(), v.trim()]))
  const withSecret = Object.values(headers).some((v) => SECRET_IN.test(v))
  const problem = urlProblem(what, withSecret)
  if (problem) return { error: problem }
  if (Object.keys(headers).length > MAX_HEADERS) return { error: `At most ${MAX_HEADERS} headers.` }
  for (const [k, v] of Object.entries(headers)) {
    if (!HEADER_NAME.test(k)) return { error: `“${k}” isn't a header name.` }
    if (CREDENTIAL_HEADER.test(k) && !SECRET_IN.test(v))
      return { error: `Put ${k}'s value in a saved secret and write {{secret:name}} there, so it stays out of the chat (request_secret asks the user for one).` }
  }
  const fields = [...new Set((spec.fields ?? []).map((f) => f.trim()).filter(Boolean))]
  if (fields.length > MAX_FIELDS) return { error: `At most ${MAX_FIELDS} fields.` }
  if (fields.includes('match')) return { error: '“match” names what the pattern finds: call the field something else.' }
  if (fields.some((f) => /[<>\n]/.test(f) || f.length > 80)) return { error: 'Fields are dotted paths into the JSON, like status or items.0.state.' }
  const match = spec.match?.trim() || undefined
  if (match) {
    try {
      new RegExp(match)
    } catch {
      return { error: `“${match}” isn't a valid regular expression.` }
    }
  }
  if (!fields.length && !match) return { error: 'Say what to compare: fields (dotted paths in its JSON) or match (a pattern for its text).' }
  let when: { field: string; is: string[] } | undefined
  if (spec.whenField !== undefined) {
    const field = spec.whenField.trim()
    const is = (spec.whenIs ?? []).map((v) => v.trim()).filter(Boolean)
    if (!fields.includes(field) && !(field === 'match' && match)) return { error: `when_field is one of the fields watched${match ? ' or "match"' : ''}.` }
    if (!is.length) return { error: 'when_is lists the values to wake on.' }
    when = { field, is }
  } else if (spec.whenIs?.length) return { error: 'when_is goes with when_field.' }
  return {
    watch: {
      kind: 'url',
      url: what,
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(fields.length ? { fields } : {}),
      ...(match ? { match } : {}),
      ...(when ? { when } : {})
    }
  }
}

/** The secrets a watch sends, by name. */
export const watchSecrets = (w: Watch): string[] => {
  const texts = w.kind === 'url' ? Object.values(w.headers ?? {}) : w.token ? [`{{secret:${w.token}}}`] : []
  return [...new Set(texts.flatMap((t) => [...t.matchAll(/\{\{secret:([a-z0-9][a-z0-9_-]{0,47})\}\}/g)].map((m) => m[1]!)))]
}

/** Why a fetch couldn't connect, in words: Node says only "fetch failed", with the reason in its cause. */
const unreachable = (e: unknown) => {
  const cause = (e as { cause?: { code?: string; message?: string } })?.cause
  const code = cause?.code ?? ''
  if (code === 'ECONNREFUSED') return 'nothing is listening there'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'no such host'
  if (code === 'ECONNRESET') return 'the connection was dropped'
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'the connection timed out'
  if (/CERT|SSL|TLS/i.test(code)) return `its certificate isn't trusted (${code})`
  return cause?.message || (e as Error)?.message || String(e)
}

const lasting = (status: number) => status === 401 || status === 404 || status === 410

/** One GET: the parsed answer, or why not. */
const get = async (deps: CheckDeps, url: string, headers: Record<string, string>, secret: boolean): Promise<{ ok: true; text: string; json: unknown } | Extract<CheckResult, { ok: false }>> => {
  const resolved: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    const r = deps.withSecrets(v)
    if ('error' in r) return { ok: false, error: r.error, lasting: true }
    resolved[k] = r.text
  }
  let res: Response
  try {
    res = await deps.fetch(url, { headers: resolved, redirect: secret ? 'manual' : 'follow', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
  } catch (e) {
    const timeout = (e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError'
    return { ok: false, error: timeout ? `No answer within ${CHECK_TIMEOUT_MS / 1000}s.` : `Couldn't reach it: ${unreachable(e)}.`, lasting: false }
  }
  if (res.status >= 300 && res.status < 400) return { ok: false, error: `It redirects (HTTP ${res.status}), and a secret isn't sent on to another address.`, lasting: true }
  // GitHub's rate limit is a 403 or 429 with no requests left: wait, don't stop.
  const limited = res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')
  if (!res.ok) {
    const after = Number(res.headers.get('retry-after'))
    const reset = Number(res.headers.get('x-ratelimit-reset'))
    const retryAfterMs = Number.isFinite(after) && after > 0 ? after * 1000 : limited && Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - Date.now()) : undefined
    return {
      ok: false,
      error: limited ? 'Rate limited by the server.' : `HTTP ${res.status}${lasting(res.status) ? (res.status === 401 ? ': the token was refused' : ': not found') : ''}.`,
      lasting: !limited && lasting(res.status),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
    }
  }
  const size = Number(res.headers.get('content-length'))
  if (Number.isFinite(size) && size > MAX_BODY) return { ok: false, error: `The answer is ${Math.round(size / 1000)} kB; at most ${MAX_BODY / 1000} kB is read.`, lasting: true }
  let text: string
  try {
    // Scrubbed whole, before anything is read out of it or cut short: a secret it echoes stays masked.
    const raw = (await res.text()).slice(0, MAX_BODY)
    text = deps.scrub ? deps.scrub(raw) : raw
  } catch (e) {
    return { ok: false, error: `The answer was cut off: ${(e as Error)?.message ?? e}`, lasting: false }
  }
  let json: unknown = undefined
  try {
    json = JSON.parse(text)
  } catch {
    // Not JSON: patterns read the text.
  }
  return { ok: true, text, json }
}

const githubHeaders = (token?: string): Record<string, string> => ({
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  ...(token ? { Authorization: `Bearer {{secret:${token}}}` } : {})
})

/** What a pull request's checks come to: "3 passed", "1 failed · 2 running". */
export const checksText = (runs: Array<{ status?: string; conclusion?: string | null }>) => {
  if (runs.length === 0) return { text: 'none', running: 0 }
  let running = 0
  const done = new Map<string, number>()
  for (const r of runs) {
    if (r.status !== 'completed') running++
    else {
      const c = r.conclusion === 'success' ? 'passed' : r.conclusion === 'failure' || r.conclusion === 'timed_out' ? 'failed' : (r.conclusion ?? 'done')
      done.set(c, (done.get(c) ?? 0) + 1)
    }
  }
  const order = ['failed', 'passed']
  const parts = [...done].sort(([a], [b]) => (order.indexOf(a) + 1 || 9) - (order.indexOf(b) + 1 || 9)).map(([c, n]) => `${n} ${c}`)
  if (running) parts.push(`${running} running`)
  return { text: parts.join(' · '), running }
}

/** Reads a watch's values now. */
export const checkWatch = async (w: Watch, deps: CheckDeps): Promise<CheckResult> => {
  const secret = watchSecrets(w).length > 0
  if (w.kind === 'url') {
    const problem = urlProblem(w.url, secret || Object.values(w.headers ?? {}).some((v) => SECRET_IN.test(v)))
    if (problem) return { ok: false, error: problem, lasting: true }
    const r = await get(deps, w.url, w.headers ?? {}, secret)
    if (!r.ok) return r
    const values: Values = {}
    if (w.fields?.length) {
      if (r.json === undefined) return { ok: false, error: "The answer isn't JSON, so it has no fields: watch a pattern instead.", lasting: true }
      for (const f of w.fields) values[f] = shown(atPath(r.json, f))
    }
    if (w.match) {
      let re: RegExp
      try {
        re = new RegExp(w.match)
      } catch {
        return { ok: false, error: `“${w.match}” isn't a valid pattern.`, lasting: true }
      }
      const m = matchWithin(re, r.text)
      if ('error' in m) return { ok: false, error: m.error, lasting: true }
      values.match = m.found !== null ? clip(m.found) : '(no match)'
    }
    return { ok: true, values }
  }
  const api = `${deps.githubApi ?? GITHUB_API}/repos/${w.repo}`
  const headers = githubHeaders(w.token)
  if (w.kind === 'github_run') {
    const r = await get(deps, `${api}/actions/runs/${w.runId}`, headers, secret)
    if (!r.ok) return r
    const run = r.json as { status?: string; conclusion?: string | null; name?: string }
    return { ok: true, values: { status: shown(run.status), conclusion: shown(run.conclusion ?? 'none') } }
  }
  const r = await get(deps, `${api}/pulls/${w.number}`, headers, secret)
  if (!r.ok) return r
  const pr = r.json as { state?: string; merged?: boolean; draft?: boolean; head?: { sha?: string } }
  const sha = pr.head?.sha ?? ''
  const values: Values = { state: shown(pr.merged ? 'merged' : pr.state), draft: String(pr.draft === true), head: sha.slice(0, 7) || '(none)' }
  if (sha) {
    const c = await get(deps, `${api}/commits/${sha}/check-runs?per_page=100`, headers, secret)
    if (!c.ok) return c
    const { text, running } = checksText(((c.json as { check_runs?: Array<{ status?: string; conclusion?: string | null }> })?.check_runs ?? []) as never)
    values.checks = text
    values.running = String(running)
  }
  return { ok: true, values }
}

export interface Change {
  field: string
  from: string
  to: string
}

/** What differs between two readings (fields in either). */
export const changes = (before: Values, after: Values): Change[] =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((f) => before[f] !== after[f])
    .map((f) => ({ field: f, from: before[f] ?? '(none)', to: after[f] ?? '(none)' }))

/**
 * Whether a reading should wake the bot: it changed since the last wake, and has settled. A run
 * once it has completed; a pull request when its state, draft or head changes, or its checks change
 * with none still running; a URL when its values change and, with `when`, a field is one of the values asked.
 */
export const shouldWake = (w: Watch, sinceWake: Change[], now: Values): boolean => {
  if (sinceWake.length === 0) return false
  if (w.kind === 'github_run') return now.status === 'completed'
  if (w.kind === 'github_pr') {
    const fields = new Set(sinceWake.map((c) => c.field))
    if (fields.has('state') || fields.has('draft') || fields.has('head')) return true
    return fields.has('checks') && now.running === '0'
  }
  if (w.when) return w.when.is.some((v) => v.toLowerCase() === (now[w.when!.field] ?? '').toLowerCase())
  return true
}

/** Whether there is nothing left to watch for: a run that has completed, a pull request merged or closed. Why, or null. */
export const finished = (w: Watch, now: Values): string | null => {
  if (w.kind === 'github_run') return now.status === 'completed' ? `The run finished (${now.conclusion}).` : null
  if (w.kind === 'github_pr') return now.state === 'merged' ? 'The pull request was merged.' : now.state === 'closed' ? 'The pull request was closed.' : null
  return null
}

/** Whether a watch would wake at once, as it is set: it's already as asked (a `when` met, a run done). */
export const alreadyThere = (w: Watch, now: Values): string | null => {
  const done = finished(w, now)
  if (done) return done
  if (w.kind === 'url' && w.when && w.when.is.some((v) => v.toLowerCase() === (now[w.when!.field] ?? '').toLowerCase()))
    return `${w.when.field} is already ${now[w.when.field]}.`
  return null
}

/** The values as a bot reads them: one per line, inside tags that say they came from outside. */
export const valuesBlock = (changed: Change[], now: Values) => {
  const lines = changed.length
    ? changed.filter((c) => c.field !== 'running').map((c) => `${c.field}: ${c.from} → ${c.to}`)
    : Object.entries(now).filter(([f]) => f !== 'running').map(([f, v]) => `${f}: ${v}`)
  return `<watched>\n${lines.join('\n')}\n</watched>`
}
