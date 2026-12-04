// Fault injection for Tomo's network paths: each scenario breaks one thing the way a real network,
// server or crash does, many times, and counts how often Tomo still gets the user a whole, correct
// result. Run the same script on two commits to compare them:
//
//   bun scripts/bench/faults.ts --label <name> [--trials 10] [--only drop-mid-text,…]
//
// It saves bench/results/reliability-<label>.json. The model is a fake Responses API (a fetch
// function), so nothing leaves the machine. Timeouts are shortened with environment variables that
// builds without them ignore; a trial that is still waiting after TRIAL_TIMEOUT_MS counts as hung.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Effect, Layer } from 'effect'
import { z } from 'zod'

// Short timeouts for the trials (read by the runtime when it supports them).
process.env.TOMO_HTTP_HEADERS_TIMEOUT_MS ??= '300'
process.env.TOMO_STREAM_IDLE_TIMEOUT_MS ??= '300'
process.env.TOMO_HTTP_TIMEOUT_MS ??= '400'
process.env.TOMO_RETRY_BASE_MS ??= '20'
process.env.ELEVENLABS_API_KEY ??= 'el-test'

const { createSdkMcpServer, query, sessionFile, tool } = await import('../../src/main/agent/runtime')
type Opts = Parameters<typeof query>[0]['options']
type Msg = { type: string; subtype?: string; [k: string]: any }

const ROOT = resolve(import.meta.dir, '../..')
const TRIAL_TIMEOUT_MS = 15_000

// ---------- the fake API ----------

type Ev = Record<string, unknown> & { type: string }
interface Req {
  body: Record<string, any>
  headers: Headers
  signal: AbortSignal | undefined
}
const enc = new TextEncoder()
const frame = (e: Ev) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`
const USAGE = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 } }
let ids = 0

/** A stream of these events; `stall` keeps it open (sending nothing) after them; `garbage` mixes in broken blocks. */
const stream = (events: Ev[], o: { stall?: boolean; garbage?: boolean } = {}) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const e of events) {
          if (o.garbage && Math.random() < 0.5) c.enqueue(enc.encode(Math.random() < 0.5 ? 'data: {not json\n\n' : ': keep-alive\n\n'))
          c.enqueue(enc.encode(frame(e)))
        }
        if (!o.stall) c.close()
      }
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  )

/** A response writing `deltas`; `cut` events stop after that many deltas (no completion). */
const textEvents = (deltas: string[], cut?: number): Ev[] => {
  const rid = `resp_${++ids}`
  const mid = `msg_${ids}`
  const full = deltas.join('')
  const done = { type: 'message', id: mid, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: full, annotations: [] }] }
  const shown = cut === undefined ? deltas : deltas.slice(0, cut)
  return [
    { type: 'response.created', response: { id: rid, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...done, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: mid, part: { type: 'output_text', text: '', annotations: [] } },
    ...shown.map((delta) => ({ type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: mid, delta })),
    ...(cut === undefined
      ? [
          { type: 'response.output_item.done', output_index: 0, item: done },
          { type: 'response.completed', response: { id: rid, status: 'completed', output: [done], usage: USAGE } }
        ]
      : [])
  ]
}
const text = (...deltas: string[]) => stream(textEvents(deltas))
const calls = (list: Array<{ name: string; args?: Record<string, unknown>; id?: string }>) => {
  const rid = `resp_${++ids}`
  const items = list.map((c) => ({ type: 'function_call', id: `fc_${c.id ?? ++ids}`, call_id: c.id ?? `call_${++ids}`, name: c.name, arguments: JSON.stringify(c.args ?? {}), status: 'completed' }))
  return stream([
    { type: 'response.created', response: { id: rid, status: 'in_progress', output: [] } },
    ...items.map((item, i) => ({ type: 'response.output_item.done', output_index: i, item })),
    { type: 'response.completed', response: { id: rid, status: 'completed', output: items, usage: USAGE } }
  ])
}
const httpError = (status: number, code: string | null, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { code, message, type: 'error' } }), { status, headers: { 'content-type': 'application/json', ...headers } })
/** A request that gets no answer at all until it is aborted. */
const never = (req: Req) =>
  new Promise<Response>((_, reject) => {
    const fail = () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }))
    if (req.signal?.aborted) return fail()
    req.signal?.addEventListener('abort', fail, { once: true })
  })

type Responder = (req: Req, n: number) => Response | Promise<Response>
const fakeApi = (respond: Responder) => {
  const requests: Req[] = []
  const fetch = async (_url: string, init?: RequestInit) => {
    const req: Req = { body: JSON.parse(String(init?.body ?? '{}')), headers: new Headers(init?.headers), signal: init?.signal ?? undefined }
    requests.push(req)
    return respond(req, requests.length)
  }
  return { fetch, requests }
}

const ask = (content: string) =>
  (async function* () {
    yield { type: 'user' as const, message: { role: 'user' as const, content }, parent_tool_use_id: null }
  })()
const opts = (fetch: Opts['fetch'], more: Partial<Opts> = {}): Opts => ({
  credentials: { kind: 'apiKey', key: 'sk-test' },
  baseURL: 'http://fake.test/v1',
  fetch,
  model: 'gpt-6.2-sol',
  persistSession: false,
  includePartialMessages: true,
  ...more
})
const collect = async (q: AsyncIterable<unknown>) => {
  const out: Msg[] = []
  for await (const m of q) out.push(m as Msg)
  return out
}
const resultOf = (msgs: Msg[]) => msgs.find((m) => m.type === 'result')
/** What the user saw stream in. */
const streamed = (msgs: Msg[]) =>
  msgs
    .filter((m) => m.type === 'stream_event' && m.event?.type === 'content_block_delta')
    .map((m) => m.event.delta.text)
    .join('')
const toolResults = (msgs: Msg[]) => msgs.flatMap((m) => (m.type === 'user' && Array.isArray(m.message?.content) ? m.message.content : [])).filter((b: any) => b.type === 'tool_result')
const okReply = (msgs: Msg[], full: string) => {
  const r = resultOf(msgs)
  if (!r || r.is_error) return `ended with an error: ${r?.result ?? r?.errors?.join(' ') ?? 'no result'}`
  if (streamed(msgs) !== full) return `the user saw "${streamed(msgs)}" instead of "${full}"`
  return true
}
const rand = (lo: number, hi: number) => lo + Math.floor(Math.random() * (hi - lo + 1))
const WORDS = ['The ', 'reply ', 'arrives ', 'in ', 'several ', 'small ', 'pieces ', 'over ', 'the ', 'network.']
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), `tomo-faults-${prefix}-`))

// ---------- scenarios ----------

type Trial = () => Promise<true | string>
interface Scenario {
  id: string
  fault: string
  trial: Trial
}

/** A reply whose first requests fail with `fail(i)` (i from 1), then succeeds. */
const failsThenText = (failures: number, fail: (req: Req, i: number) => Response | Promise<Response>): Trial => async () => {
  const api = fakeApi((req, n) => (n <= failures ? fail(req, n) : text(...WORDS)))
  return okReply(await collect(query({ prompt: ask('hi'), options: opts(api.fetch) })), WORDS.join(''))
}

const scenarios: Scenario[] = [
  {
    id: 'http-5xx',
    fault: '1 to 3 HTTP 500/502/503 answers before the stream opens',
    trial: () => failsThenText(rand(1, 3), () => httpError([500, 502, 503][rand(0, 2)]!, null, 'Upstream error'))()
  },
  {
    id: 'rate-limit-429',
    fault: 'HTTP 429 with Retry-After, 1 to 2 times',
    trial: () => failsThenText(rand(1, 2), () => httpError(429, 'rate_limit_exceeded', 'Slow down', { 'retry-after': '0.05' }))()
  },
  {
    id: 'connection-refused',
    fault: 'the connection fails before any answer (fetch rejects), 1 to 3 times',
    trial: () =>
      failsThenText(rand(1, 3), () => {
        throw new TypeError('fetch failed: ECONNRESET')
      })()
  },
  {
    id: 'malformed-sse',
    fault: 'broken JSON events and keep-alive comments mixed into the stream',
    trial: async () => {
      const api = fakeApi(() => stream(textEvents(WORDS), { garbage: true }))
      return okReply(await collect(query({ prompt: ask('hi'), options: opts(api.fetch) })), WORDS.join(''))
    }
  },
  {
    id: 'drop-before-text',
    fault: 'the stream closes after it opened, before any text',
    trial: async () => {
      const api = fakeApi((_, n) => (n === 1 ? stream(textEvents(WORDS, 0).slice(0, rand(1, 3))) : text(...WORDS)))
      return okReply(await collect(query({ prompt: ask('hi'), options: opts(api.fetch) })), WORDS.join(''))
    }
  },
  {
    id: 'drop-mid-text',
    fault: 'the stream closes in the middle of the reply text',
    trial: async () => {
      const cut = rand(1, WORDS.length - 1)
      const api = fakeApi((_, n) => (n === 1 ? stream(textEvents(WORDS, cut)) : text(...WORDS.slice(cut))))
      return okReply(await collect(query({ prompt: ask('hi'), options: opts(api.fetch) })), WORDS.join(''))
    }
  },
  {
    id: 'hung-before-headers',
    fault: 'the server accepts the request and never answers',
    trial: async () => {
      const api = fakeApi((req, n) => (n === 1 ? never(req) : text(...WORDS)))
      return okReply(await collect(query({ prompt: ask('hi'), options: opts(api.fetch) })), WORDS.join(''))
    }
  },
  {
    id: 'stall-before-text',
    fault: 'the stream opens, then goes silent forever before any text',
    trial: async () => {
      const api = fakeApi((_, n) => (n === 1 ? stream(textEvents(WORDS, 0).slice(0, 2), { stall: true }) : text(...WORDS)))
      return okReply(await collect(query({ prompt: ask('hi'), options: opts(api.fetch) })), WORDS.join(''))
    }
  },
  {
    id: 'stall-mid-text',
    fault: 'the stream goes silent forever in the middle of the reply text',
    trial: async () => {
      const cut = rand(1, WORDS.length - 1)
      const api = fakeApi((_, n) => (n === 1 ? stream(textEvents(WORDS, cut), { stall: true }) : text(...WORDS.slice(cut))))
      return okReply(await collect(query({ prompt: ask('hi'), options: opts(api.fetch) })), WORDS.join(''))
    }
  },
  {
    id: 'chatgpt-token-expired',
    fault: 'a ChatGPT access token is refused as expired (401) before its expiry time',
    trial: async () => {
      let token = 'old-token'
      const api = fakeApi((req) => (req.headers.get('authorization') === 'Bearer old-token' ? httpError(401, 'token_expired', 'Your access token has expired.') : text(...WORDS)))
      const credentials = { kind: 'chatgpt' as const, token: async () => token, refresh: async () => ((token = 'new-token'), token) }
      return okReply(await collect(query({ prompt: ask('hi'), options: opts(api.fetch, { credentials }) })), WORDS.join(''))
    }
  },
  {
    id: 'web-search-drop',
    fault: "the web search's own stream closes mid-text",
    trial: async () => {
      let searches = 0
      const api = fakeApi((req) => {
        if ((req.body.tools ?? []).some((t: any) => t.type === 'web_search')) return ++searches === 1 ? stream(textEvents(['Found ', 'three ', 'results.'], rand(1, 2))) : text('Found ', 'three ', 'results.')
        const answered = (req.body.input ?? []).some((i: any) => i.type === 'function_call_output')
        return answered ? text('Done.') : calls([{ name: 'WebSearch', args: { query: 'tomo' } }])
      })
      const msgs = await collect(query({ prompt: ask('search'), options: opts(api.fetch, { tools: ['WebSearch'] }) }))
      const [r] = toolResults(msgs)
      if (!r) return 'no search result'
      if (r.is_error) return `the search failed: ${JSON.stringify(r.content).slice(0, 120)}`
      return okReply(msgs, 'Done.')
    }
  },
  {
    id: 'mcp-server-crash',
    fault: "a user's stdio MCP server exits right after answering a call; the model calls it again",
    trial: async () => {
      const dir = temp('mcp')
      try {
        const starts = join(dir, 'starts')
        writeFileSync(starts, '')
        let n = 0
        const api = fakeApi(async () => {
          n++
          if (n === 2) await new Promise((r) => setTimeout(r, 300)) // the server has died by now
          return n <= 2 ? calls([{ name: 'mcp__flaky__ping' }]) : text('Done.')
        })
        const msgs = await collect(
          query({
            prompt: ask('ping twice'),
            options: opts(api.fetch, {
              mcpServers: { flaky: { type: 'stdio', command: process.execPath, args: [join(ROOT, 'scripts/bench/fault-mcp-server.ts')], env: { FAULT_MCP_STARTS: starts } } }
            })
          })
        )
        const results = toolResults(msgs)
        if (results.length !== 2) return `${results.length} tool results`
        const bad = results.find((r: any) => r.is_error)
        if (bad) return `a call failed: ${JSON.stringify(bad.content).slice(0, 120)}`
        return okReply(msgs, 'Done.')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  },
  {
    id: 'restart-mid-action',
    fault: 'the app dies while the second of two actions (tools with effects) runs; the reply is then continued',
    trial: async () => {
      const live = temp('live')
      const after = temp('after')
      try {
        let release = () => {}
        let started = () => {}
        const secondStarted = new Promise<void>((r) => (started = r))
        const server = createSdkMcpServer({
          name: 'act',
          tools: [
            tool('send', 'Sends a message', { to: z.string() }, async ({ to }) => {
              if (to === 'b') {
                started()
                await new Promise<void>((r) => (release = r))
              }
              return { content: [{ type: 'text', text: `sent to ${to}` }] }
            })
          ]
        })
        const api = fakeApi(() =>
          calls([
            { name: 'mcp__act__send', args: { to: 'a' }, id: 'call_a' },
            { name: 'mcp__act__send', args: { to: 'b' }, id: 'call_b' }
          ])
        )
        const q = query({ prompt: ask('send both'), options: opts(api.fetch, { persistSession: true, sessionsDir: live, mcpServers: { act: server } }) })
        let sessionId = ''
        const reading = (async () => {
          for await (const m of q as AsyncIterable<Msg>) if (m.type === 'system' && m.subtype === 'init') sessionId = m.session_id
        })().catch(() => undefined)
        await Promise.race([secondStarted, new Promise((r) => setTimeout(r, 3000))])
        await new Promise((r) => setTimeout(r, 50))
        // The crash: what is on disk now is all the next run has.
        mkdirSync(dirname(sessionFile(after, sessionId)), { recursive: true })
        copyFileSync(sessionFile(live, sessionId), sessionFile(after, sessionId))
        ;(q as unknown as { close: () => void }).close()
        release()
        await reading
        const api2 = fakeApi(() => text('Done.'))
        await collect(query({ prompt: ask('continue'), options: opts(api2.fetch, { persistSession: true, sessionsDir: after, resume: sessionId }) }))
        const outputs = new Map(
          ((api2.requests[0]?.body.input ?? []) as any[]).filter((i) => i.type === 'function_call_output').map((i) => [i.call_id, typeof i.output === 'string' ? i.output : JSON.stringify(i.output)])
        )
        if (!/sent to a/.test(outputs.get('call_a') ?? '')) return `the finished action's result was lost; the model was told: "${outputs.get('call_a')}"`
        if (/before this tool call ran/.test(outputs.get('call_b') ?? '')) return `the model was told the running action never ran: "${outputs.get('call_b')}"`
        return true
      } finally {
        rmSync(live, { recursive: true, force: true })
        rmSync(after, { recursive: true, force: true })
      }
    }
  }
]

// ElevenLabs Scribe (voice input): a local stand-in that fails the first request.
const scribeScenario = (id: string, fault: string, first: 'error' | 'hang'): Scenario => ({
  id,
  fault,
  trial: async () => {
    let n = 0
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        await req.arrayBuffer()
        if (++n === 1) {
          if (first === 'error') return new Response(JSON.stringify({ detail: 'Service unavailable' }), { status: 503 })
          await new Promise((r) => setTimeout(r, 60_000))
        }
        return Response.json({ text: 'hello there' })
      }
    })
    const dir = temp('scribe')
    const prev = process.env.ELEVENLABS_BASE_URL
    process.env.ELEVENLABS_BASE_URL = `http://localhost:${server.port}`
    try {
      const { ElevenLabs } = await import('../../src/main/services/ElevenLabs')
      const { SettingsStore } = await import('../../src/main/services/SettingsStore')
      const { AppPaths } = await import('../../src/main/services/AppPaths')
      const layer = ElevenLabs.layer.pipe(Layer.provide(SettingsStore.layer({ encrypt: (s: string) => s, decrypt: (s: string) => s }).pipe(Layer.provide(AppPaths.layer(dir)))))
      const said = await Effect.runPromise(
        Effect.gen(function* () {
          const el = yield* ElevenLabs
          return yield* el.transcribe(new Uint8Array(1000) as Uint8Array<ArrayBuffer>, 'audio/webm')
        }).pipe(Effect.provide(layer))
      ).catch((e) => `error: ${(e as Error)?.message ?? e}`)
      return said === 'hello there' ? true : `transcription gave "${said}"`
    } finally {
      if (prev === undefined) delete process.env.ELEVENLABS_BASE_URL
      else process.env.ELEVENLABS_BASE_URL = prev
      server.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
scenarios.push(
  scribeScenario('voice-5xx', 'the speech-to-text service answers 503 once', 'error'),
  scribeScenario('voice-hung', 'the speech-to-text service never answers the first request', 'hang')
)

// ---------- running ----------

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const label = arg('label') ?? 'current'
const trials = Number(arg('trials') ?? 10)
const only = arg('only')?.split(',')

const withTimeout = (t: Trial) =>
  Promise.race([t().catch((e) => `threw: ${(e as Error)?.message ?? e}`), new Promise<string>((r) => setTimeout(() => r(`hung (no result after ${TRIAL_TIMEOUT_MS / 1000}s)`), TRIAL_TIMEOUT_MS))])

const rows: Array<{ id: string; fault: string; passed: number; trials: number; medianMs: number; failures: string[] }> = []
for (const s of scenarios) {
  if (only && !only.includes(s.id)) continue
  const n = s.id.startsWith('voice') || s.id === 'mcp-server-crash' || s.id === 'restart-mid-action' ? Math.min(trials, 5) : trials
  const once = async () => {
    const t0 = performance.now()
    const r = await withTimeout(s.trial)
    return { r, ms: performance.now() - t0 }
  }
  // Voice trials point the service at their own server through the environment, so they run one at a time.
  const results: Array<{ r: true | string; ms: number }> = []
  if (s.id.startsWith('voice')) for (let i = 0; i < n; i++) results.push(await once())
  else results.push(...(await Promise.all(Array.from({ length: n }, once))))
  const ms = results.map((x) => x.ms).sort((a, b) => a - b)
  const failures = [...new Set(results.filter((x) => x.r !== true).map((x) => x.r as string))]
  const row = { id: s.id, fault: s.fault, passed: results.filter((x) => x.r === true).length, trials: results.length, medianMs: Math.round(ms[Math.floor(ms.length / 2)]!), failures }
  rows.push(row)
  console.log(`${row.passed === row.trials ? 'ok  ' : 'FAIL'} ${row.id.padEnd(22)} ${row.passed}/${row.trials}  median ${row.medianMs} ms${failures.length ? `  (${failures[0]})` : ''}`)
}
const commit = (() => {
  try {
    return Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], { cwd: ROOT }).stdout.toString().trim()
  } catch {
    return null
  }
})()
const total = rows.reduce((a, r) => a + r.passed, 0)
const all = rows.reduce((a, r) => a + r.trials, 0)
console.log(`\n${total}/${all} trials ended with the whole, correct result`)
const out = join(ROOT, 'bench/results', `reliability-${label}.json`)
writeFileSync(out, JSON.stringify({ label, commit, date: new Date().toISOString(), runtime: `bun ${Bun.version}`, trialsPassed: total, trials: all, scenarios: rows }, null, 2) + '\n')
console.log(`Saved ${out}`)
// MCP children and stalled streams must not keep the process alive.
process.exit(0)

