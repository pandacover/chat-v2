// Surviving a bad network and a crash: a quiet stream is dropped, uploads are retried with time
// limits, tool results are saved as each call ends and actions are marked before they start (so a
// crash never tells the model an action that ran didn't), and a user's MCP server that exits is
// started again. scripts/bench/faults.ts runs the same faults many times and measures them.
import { afterEach, describe, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { RequestFailed, requestWithRetry } from '../src/main/http'
import { sseEvents } from '../src/main/agent/runtime/client'
import { INTERRUPTED_RUNNING, inputOf, readEntries, type Entry } from '../src/main/agent/runtime/sessions'
import { createSdkMcpServer, query, sessionFile, tool, type FetchFn, type Options, type SDKMessage, type SDKUserMessage } from '../src/main/agent/runtime'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'tomo-network-'))
  dirs.push(d)
  return d
}

const enc = new TextEncoder()
const USAGE = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 } }
const sse = (events: Array<Record<string, unknown>>) =>
  new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
const text = (t: string) => {
  const m = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: t, annotations: [] }] }
  return sse([
    { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item: m },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [m], usage: USAGE } }
  ])
}
const calls = (list: Array<{ name: string; args?: Record<string, unknown>; id: string }>) => {
  const items = list.map((c) => ({ type: 'function_call', id: `fc_${c.id}`, call_id: c.id, name: c.name, arguments: JSON.stringify(c.args ?? {}), status: 'completed' }))
  return sse([
    { type: 'response.created', response: { id: 'resp_c', status: 'in_progress', output: [] } },
    { type: 'response.completed', response: { id: 'resp_c', status: 'completed', output: items, usage: USAGE } }
  ])
}
const api = (respond: (body: Record<string, any>, n: number) => Response | Promise<Response>) => {
  const bodies: Array<Record<string, any>> = []
  const fetch: FetchFn = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    bodies.push(body)
    return respond(body, bodies.length)
  }
  return { fetch, bodies }
}
const ask = (content: string): AsyncIterable<SDKUserMessage> =>
  (async function* () {
    yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null }
  })()
const opts = (fetch: FetchFn, more: Partial<Options> = {}): Options => ({
  credentials: { kind: 'apiKey', key: 'sk-test' },
  baseURL: 'http://fake.test/v1',
  fetch,
  persistSession: false,
  ...more
})
const collect = async (q: AsyncIterable<SDKMessage>) => {
  const out: SDKMessage[] = []
  for await (const m of q) out.push(m)
  return out
}
const toolResults = (msgs: SDKMessage[]) =>
  msgs.flatMap((m) => (m.type === 'user' && Array.isArray(m.message.content) ? m.message.content : [])).filter((b) => b.type === 'tool_result') as Array<{
    is_error?: boolean
    content: unknown
  }>

describe('a stream that goes quiet', () => {
  test('is cut after the idle time and throws a retryable error', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('data: {"type":"response.created"}\n\n'))
      }
    })
    const seen: string[] = []
    const err = await (async () => {
      for await (const e of sseEvents(body, new AbortController().signal, 50)) seen.push(e.type)
    })().catch((e) => e)
    expect(seen).toEqual(['response.created'])
    expect(err).toMatchObject({ retryable: true, code: 'stream_stalled' })
  })
})

describe('requestWithRetry', () => {
  test('a 503 is tried again; a 400 is not', async () => {
    let n = 0
    const r = await requestWithRetry(async () => (++n === 1 ? new Response('busy', { status: 503, headers: { 'retry-after': '0.01' } }) : new Response('fine')), { timeoutMs: 1000 })
    expect([n, r.status, r.text]).toEqual([2, 200, 'fine'])

    let m = 0
    const bad = await requestWithRetry(async () => (m++, new Response('no', { status: 400 })), { timeoutMs: 1000 })
    expect([m, bad.status]).toEqual([1, 400])
  })

  test('a request with no answer times out and goes again; one that never answers fails', async () => {
    let n = 0
    const hang = (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
    const r = await requestWithRetry((signal) => (++n === 1 ? hang(signal) : Promise.resolve(new Response('ok'))), { timeoutMs: 50 })
    expect([n, r.text]).toEqual([2, 'ok'])
    const failed = await requestWithRetry(hang, { timeoutMs: 20, attempts: 2 }).catch((e) => e)
    expect(failed).toBeInstanceOf(RequestFailed)
  })
})

describe('tool calls across a crash', () => {
  test('a call that started but has no result is reported as maybe done; one never started as not run', () => {
    const entry = (o: Partial<Entry>): Entry => ({ uuid: crypto.randomUUID(), parentUuid: null, kind: 'tools', items: [], cost: 0, at: '', ...o })
    const fc = (id: string) => ({ type: 'function_call', call_id: id, name: 'send', arguments: '{}' })
    const chain = [entry({ kind: 'assistant', items: [fc('a'), fc('b')] }), entry({ running: ['a'] })]
    const outs = inputOf(chain)
      .filter((i) => i.type === 'function_call_output')
      .sort((x, y) => String(x.call_id).localeCompare(String(y.call_id)))
    expect(outs).toEqual([
      { type: 'function_call_output', call_id: 'a', output: INTERRUPTED_RUNNING },
      { type: 'function_call_output', call_id: 'b', output: 'The user stopped the reply before this tool call ran.' }
    ])
  })

  test('each result is saved as its call ends, so a crash mid-batch keeps the finished ones', async () => {
    const live = tempDir()
    const after = tempDir()
    let started = () => {}
    let release = () => {}
    const second = new Promise<void>((r) => (started = r))
    const server = createSdkMcpServer({
      name: 'act',
      tools: [
        tool('send', 'Sends', { to: z.string() }, async ({ to }) => {
          if (to === 'b') {
            started()
            await new Promise<void>((r) => (release = r))
          }
          return { content: [{ type: 'text', text: `sent to ${to}` }] }
        })
      ]
    })
    const first = api(() =>
      calls([
        { name: 'mcp__act__send', args: { to: 'a' }, id: 'call_a' },
        { name: 'mcp__act__send', args: { to: 'b' }, id: 'call_b' }
      ])
    )
    const q = query({ prompt: ask('send both'), options: opts(first.fetch, { persistSession: true, sessionsDir: live, mcpServers: { act: server } }) })
    let sessionId = ''
    const reading = (async () => {
      for await (const m of q) if (m.type === 'system' && m.subtype === 'init') sessionId = m.session_id
    })().catch(() => undefined)
    await second
    await Bun.sleep(20)
    // The crash: the next run has only what is on disk now.
    mkdirSync(after, { recursive: true })
    copyFileSync(sessionFile(live, sessionId), sessionFile(after, sessionId))
    q.close()
    release()
    await reading

    const onDisk = readEntries(sessionFile(after, sessionId))
    expect(onDisk.filter((e) => e.running).flatMap((e) => e.running)).toEqual(['call_a', 'call_b'])

    const next = api(() => text('Checked.'))
    await collect(query({ prompt: ask('go on'), options: opts(next.fetch, { persistSession: true, sessionsDir: after, resume: sessionId }) }))
    const outputs = Object.fromEntries((next.bodies[0]!.input as any[]).filter((i) => i.type === 'function_call_output').map((i) => [i.call_id, i.output]))
    expect(outputs).toEqual({ call_a: 'sent to a', call_b: INTERRUPTED_RUNNING })
  })

  test('read-only calls are not marked, and a finished reply has every result', async () => {
    const dir = tempDir()
    const server = createSdkMcpServer({
      name: 'srv',
      tools: [tool('look', 'Reads', {}, async () => ({ content: [{ type: 'text', text: 'seen' }] }), { annotations: { readOnlyHint: true } })]
    })
    const a = api((body) => ((body.input as any[]).some((i) => i.type === 'function_call_output') ? text('Done.') : calls([{ name: 'mcp__srv__look', id: 'c1' }, { name: 'mcp__srv__look', id: 'c2' }])))
    const msgs = await collect(query({ prompt: ask('look'), options: opts(a.fetch, { persistSession: true, sessionsDir: dir, mcpServers: { srv: server } }) }))
    const sid = (msgs.find((m) => m.type === 'system' && m.subtype === 'init') as { session_id: string }).session_id
    const entries = readEntries(sessionFile(dir, sid))
    expect(entries.some((e) => e.running)).toBe(false)
    expect(entries.filter((e) => e.kind === 'tools').flatMap((e) => e.items.map((i) => i.call_id)).sort()).toEqual(['c1', 'c2'])
    expect(toolResults(msgs).every((r) => !r.is_error)).toBe(true)
  })
})

describe("a user's MCP server that exits", () => {
  test('is started again for the next call', async () => {
    const dir = tempDir()
    const starts = join(dir, 'starts')
    writeFileSync(starts, '')
    let n = 0
    const a = api(async () => {
      n++
      if (n === 2) await Bun.sleep(300)
      return n <= 2 ? calls([{ name: 'mcp__flaky__ping', id: `p${n}` }]) : text('Done.')
    })
    const msgs = await collect(
      query({
        prompt: ask('ping twice'),
        options: opts(a.fetch, {
          mcpServers: { flaky: { type: 'stdio', command: process.execPath, args: [resolve(import.meta.dir, '../scripts/bench/fault-mcp-server.ts')], env: { FAULT_MCP_STARTS: starts } } }
        })
      })
    )
    const results = toolResults(msgs)
    expect(results).toHaveLength(2)
    expect(results.every((r) => !r.is_error)).toBe(true)
    expect(readFileSync(starts, 'utf8').trim().split('\n')).toHaveLength(2)
  })
})
