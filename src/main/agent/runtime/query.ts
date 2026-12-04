// Tomo's agent runtime: runs a reply on OpenAI's Responses API, calling tools until the model is
// done. It replaces the Claude Agent SDK's `query()` with the same contract (types.ts): the same
// messages, sessions that resume and fork at any message, MCP servers (in-process and the user's
// own), built-in tools, ToolSearch, permission checks, tool hooks, interrupts and retries.
//
// Every model call is streamed and stateless (store: false): it carries the whole conversation,
// read from the session file. Reasoning is kept between calls as encrypted items, and the session
// id is the prompt cache key, so a resumed conversation reads its earlier turns from the cache.
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { BUILTINS } from './builtins'
import { ApiError, abortError, backoff, sleep, streamResponse, type ClientOptions, type ResponseEvent } from './client'
import { SEARCH_HINT, lazyValidator } from './mcp'
import { costOf, reasonsAlways } from './pricing'
import { chainOf, inputOf, readEntries, sessionFile, SessionWriter, type Entry, type Item } from './sessions'
import { apiName, apiTool, searchAnswer, searchTools, TOOL_SEARCH, toolSearchDef, type ToolDef } from './tools'
import type {
  CallUsage,
  ContentBlock,
  HookInput,
  HookJSONOutput,
  McpServerConfig,
  McpServerStatus,
  McpStdioServerConfig,
  Options,
  Query,
  SDKAssistantMessageError,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  ToolResultBlock,
  ToolUseBlock,
  UsageReading
} from './types'

const VERSION = '1.0.0'
/** How long a server of the user's gets to connect (Claude Code's MCP_TIMEOUT default). */
const CONNECT_TIMEOUT_MS = 30_000
/** How long the first model call waits for the user's servers before going without their tools. */
const FIRST_CALL_WAIT_MS = 5_000
/** A tool call on an in-process server, or a user's server with no timeout of its own. */
const TOOL_TIMEOUT_MS = 24 * 60 * 60 * 1000
/** How many times one model call's stream is tried again after it broke (dropped or went quiet). */
const MAX_STREAM_RETRIES = 5
/** Told to the model when its reply's stream broke and the call goes again from what was shown. */
const CONTINUE_NOTE =
  'Your reply above was cut off by a network error. Continue it from exactly where it stopped: do not repeat any of it and do not mention the interruption.'
/** An assistant message holding `text`, as the API takes it back. */
const assistantText = (text: string): Item => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] })

// ---------- a queue the query's messages go through ----------

class Channel<T> {
  private items: T[] = []
  private waiting: Array<(r: IteratorResult<T> | Error) => void> = []
  private closed = false
  private error: Error | null = null

  push(item: T) {
    if (this.closed) return
    const w = this.waiting.shift()
    if (w) w({ value: item, done: false })
    else this.items.push(item)
  }
  end(error?: Error) {
    if (this.closed) return
    this.closed = true
    this.error = error ?? null
    for (const w of this.waiting.splice(0)) w(this.error ?? { value: undefined, done: true })
  }
  async next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) return { value: this.items.shift()!, done: false }
    if (this.closed) {
      if (this.error) throw this.error
      return { value: undefined, done: true }
    }
    const r = await new Promise<IteratorResult<T> | Error>((resolve) => this.waiting.push(resolve))
    if (r instanceof Error) throw r
    return r
  }
}

// ---------- MCP servers ----------

interface Server {
  name: string
  status: McpServerStatus['status']
  error?: string
  serverInfo?: { name: string; version: string }
  client: Client | null
  tools: ToolDef[]
  /** Raw tool list, for mcpServerStatus. */
  listed: McpServerStatus['tools']
  ready: Promise<void>
  external: boolean
  timeout: number
  close: () => Promise<void>
  /** The user's server went away since it connected (its process exited, its connection dropped). */
  lost?: boolean
  /** Set once the query closes it, so its own close isn't taken for the server going away. */
  closing?: boolean
  reconnect?: () => Promise<void>
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string) =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms)
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e))
    )
  })

/** An MCP call that failed because the connection to its server went away (not the tool failing). */
const connectionLost = (e: unknown) => {
  const err = e as { code?: number; message?: string }
  // -32000 is the SDK's ConnectionClosed; a transport that is gone says "Not connected".
  return err?.code === -32000 || /not connected|connection closed|socket hang up|ECONNRESET|EPIPE|fetch failed/i.test(err?.message ?? '')
}

const needsAuth = (e: unknown) => {
  const err = e as { name?: string; code?: number; message?: string }
  return err?.name === 'UnauthorizedError' || err?.code === 401 || /\b401\b|unauthori[sz]ed/i.test(err?.message ?? '')
}

const connectServer = (name: string, config: McpServerConfig, deferred: boolean, timeoutMs: number): Server => {
  const s: Server = {
    name,
    status: 'pending',
    client: null,
    tools: [],
    listed: [],
    ready: Promise.resolve(),
    external: config.type !== 'sdk',
    timeout: (config.type !== 'sdk' && config.timeout) || TOOL_TIMEOUT_MS,
    close: async () => {}
  }
  let stderr = ''
  /** A connected client: the in-process server's pair, or a new transport to the user's server. */
  const connect = async () => {
    const client = new Client({ name: 'tomo', version: VERSION }, { capabilities: {}, jsonSchemaValidator: lazyValidator() })
    if (config.type === 'sdk') {
      const [ours, theirs] = InMemoryTransport.createLinkedPair()
      await config.instance.connect(theirs)
      await client.connect(ours)
      s.close = async () => {
        await client.close().catch(() => undefined)
        await config.instance.close().catch(() => undefined)
      }
    } else {
      let transport
      if (config.type === 'http' || config.type === 'sse') {
        const url = new URL(config.url)
        const requestInit = config.headers ? { headers: config.headers } : undefined
        if (config.type === 'http') {
          const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
          transport = new StreamableHTTPClientTransport(url, requestInit ? { requestInit } : undefined)
        } else {
          const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js')
          transport = new SSEClientTransport(url, requestInit ? { requestInit } : undefined)
        }
      } else {
        const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
        const c = config as McpStdioServerConfig
        // A started server gets the app's environment, as it would from a terminal, with its own env on top.
        const env = Object.fromEntries(Object.entries({ ...process.env, ...(c.env ?? {}) }).filter((e): e is [string, string] => typeof e[1] === 'string'))
        const stdio = new StdioClientTransport({ command: c.command, args: c.args ?? [], env, stderr: 'pipe' })
        stdio.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)))
        transport = stdio
      }
      s.close = async () => {
        s.closing = true
        await client.close().catch(() => undefined)
      }
      // The server going away (it exited, the connection dropped) is noted, so the next call reconnects.
      client.onclose = () => {
        if (s.client === client && !s.closing) s.lost = true
      }
      await withTimeout(client.connect(transport), timeoutMs, `Connecting to ${name}`)
    }
    return client
  }
  /** Starts the user's server again after it went away; one reconnect at a time. */
  let reconnecting: Promise<void> | null = null
  s.reconnect = () =>
    (reconnecting ??= (async () => {
      const old = s.client
      s.client = null
      await old?.close().catch(() => undefined)
      s.client = await connect()
      s.lost = false
    })().finally(() => (reconnecting = null)))
  const run = async () => {
    const client = await connect()
    s.client = client
    s.serverInfo = client.getServerVersion() ? { name: client.getServerVersion()!.name, version: client.getServerVersion()!.version } : undefined
    const listed: Array<{ name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown>; _meta?: Record<string, unknown> }> = []
    let cursor: string | undefined
    do {
      const page = await withTimeout(client.listTools(cursor ? { cursor } : undefined), timeoutMs, `Listing ${name}'s tools`)
      listed.push(...(page.tools as typeof listed))
      cursor = page.nextCursor
    } while (cursor)
    s.listed = listed.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      annotations: { readOnly: t.annotations?.readOnlyHint === true, destructive: t.annotations?.destructiveHint === true }
    }))
    s.tools = listed.map((t) => ({
      name: `mcp__${name}__${t.name}`,
      mcpName: t.name,
      server: name,
      kind: 'mcp' as const,
      description: t.description ?? '',
      parameters: { type: 'object', ...t.inputSchema },
      ...(typeof t._meta?.[SEARCH_HINT] === 'string' ? { searchHint: t._meta[SEARCH_HINT] as string } : {}),
      readOnly: t.annotations?.readOnlyHint === true,
      deferred
    }))
    s.status = 'connected'
  }
  s.ready = run().catch(async (e) => {
    s.status = needsAuth(e) ? 'needs-auth' : 'failed'
    const why = (e as Error)?.message ?? String(e)
    s.error = stderr.trim() && !/timed out/.test(why) ? `${why}: ${stderr.trim().split('\n').slice(-3).join(' ')}` : why
    await s.close()
  })
  return s
}

// ---------- content conversion ----------

const dataUrl = (media: string, data: string) => `data:${media};base64,${data}`

/** A user message's content as Responses API input parts. */
const userParts = (content: SDKUserMessage['message']['content']): Item[] => {
  if (typeof content === 'string') return [{ type: 'input_text', text: content }]
  return content.flatMap((b): Item[] => {
    if (b.type === 'text') return [{ type: 'input_text', text: b.text }]
    if (b.type === 'image') return [{ type: 'input_image', image_url: dataUrl(b.source.media_type, b.source.data), detail: 'auto' }]
    if (b.type === 'document')
      return [{ type: 'input_file', filename: b.title ? `${b.title.replace(/\.pdf$/i, '')}.pdf` : 'document.pdf', file_data: dataUrl('application/pdf', b.source.data) }]
    if (b.type === 'tool_result') return [{ type: 'input_text', text: typeof b.content === 'string' ? b.content : textOf(b.content) }]
    return []
  })
}

const textOf = (blocks: ReadonlyArray<{ type: string; text?: string }>) =>
  blocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n')

/** An MCP tool result as the app's content blocks. */
const blocksOfMcp = (r: CallToolResult): ContentBlock[] =>
  (r.content ?? []).flatMap((c): ContentBlock[] => {
    if (c.type === 'text') return [{ type: 'text', text: c.text }]
    if (c.type === 'image') return [{ type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } }]
    if (c.type === 'resource') {
      const res = c.resource as { text?: string; uri: string; blob?: string; mimeType?: string }
      if (typeof res.text === 'string') return [{ type: 'text', text: res.text }]
      if (res.blob && res.mimeType?.startsWith('image/')) return [{ type: 'image', source: { type: 'base64', media_type: res.mimeType, data: res.blob } }]
      return [{ type: 'text', text: `[Resource: ${res.uri}]` }]
    }
    if (c.type === 'resource_link') return [{ type: 'text', text: `[Resource: ${c.uri}]` }]
    if (c.type === 'audio') return [{ type: 'text', text: '[Audio the model cannot hear]' }]
    return []
  })

/** Tool output for the API: plain text, or parts when it carries images or files. */
const outputOf = (blocks: ContentBlock[]): string | Item[] => {
  if (blocks.every((b) => b.type === 'text')) return textOf(blocks)
  return blocks.map((b): Item => {
    if (b.type === 'text') return { type: 'input_text', text: b.text }
    if (b.type === 'image') return { type: 'input_image', image_url: dataUrl(b.source.media_type, b.source.data), detail: 'auto' }
    return { type: 'input_file', filename: b.title ?? 'document.pdf', file_data: dataUrl('application/pdf', b.source.data) }
  })
}

const parseArgs = (raw: unknown): Record<string, unknown> => {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const zeroUsage = (): CallUsage => ({
  input_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  output_tokens: 0,
  output_tokens_details: { thinking_tokens: 0 }
})

const addUsage = (a: CallUsage, b: CallUsage) => {
  a.input_tokens += b.input_tokens
  a.cache_read_input_tokens += b.cache_read_input_tokens
  a.output_tokens += b.output_tokens
  a.output_tokens_details = { thinking_tokens: (a.output_tokens_details?.thinking_tokens ?? 0) + (b.output_tokens_details?.thinking_tokens ?? 0) }
}

/** The Responses API's usage in the shape the app reads (input split into uncached and cached). */
const usageOf = (u: Record<string, unknown> | undefined): CallUsage => {
  const input = Number(u?.input_tokens ?? 0)
  const cached = Number((u?.input_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens ?? 0)
  const output = Number(u?.output_tokens ?? 0)
  const reasoning = Number((u?.output_tokens_details as { reasoning_tokens?: number } | undefined)?.reasoning_tokens ?? 0)
  return {
    input_tokens: Math.max(0, input - cached),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: output,
    output_tokens_details: { thinking_tokens: reasoning }
  }
}

// ---------- the query ----------

const BUILTIN_NAMES = new Set(['Read', 'Glob', 'Grep', 'Bash'])

const WEB_SEARCH_DEF: ToolDef = {
  name: 'WebSearch',
  kind: 'websearch',
  deferred: false,
  readOnly: true,
  description: 'Searches the web and answers with what it found, with the source URLs. Use it for anything current or outside what you know.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to search for' },
      allowed_domains: { type: 'array', items: { type: 'string' }, description: 'Only results from these domains' },
      blocked_domains: { type: 'array', items: { type: 'string' }, description: 'No results from these domains' }
    },
    required: ['query'],
    additionalProperties: false
  }
}

interface CallOutcome {
  block: ToolResultBlock
  item: Item
  stop: boolean
  stopReason?: string
  loaded: ToolDef[]
}

export const query = ({ prompt, options: o }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): Query => {
  const out = new Channel<SDKMessage>()
  const userAbort = o.abortController ?? new AbortController()
  /** Aborted by interrupt() (the reply ends with its work kept) or by the user's abort. */
  const step = new AbortController()
  let interrupted = false
  let closed = false
  const onAbort = () => step.abort()
  userAbort.signal.addEventListener('abort', onAbort)

  const model = o.model ?? 'gpt-6.2-sol'
  const offered = new Set(o.tools ?? [])
  const toolSearch = offered.has(TOOL_SEARCH)
  const persist = o.persistSession !== false
  const sessionsDir = o.sessionsDir ?? null

  // The session: the chain resumed (or none), and the file new entries go to.
  let chain: Entry[] = []
  let baseCost = 0
  const fromFile = o.resume && sessionsDir ? readEntries(sessionFile(sessionsDir, o.resume)) : []
  let setupError: Error | null = null
  try {
    if (o.resume && sessionsDir) {
      if (fromFile.length === 0) throw Object.assign(new Error(`No conversation found with session ID: ${o.resume}`), { code: 'no_session' })
      chain = chainOf(fromFile, o.resumeSessionAt)
      baseCost = fromFile.reduce((m, e) => Math.max(m, e.cost), 0)
    }
  } catch (e) {
    setupError = e as Error
  }
  const sessionId = o.resume && !o.forkSession ? o.resume : (o.sessionId ?? randomUUID())
  const writer = persist && sessionsDir ? SessionWriter.create(sessionsDir, sessionId) : null
  // A fork starts as a copy of the chain it continues.
  if (writer && o.resume && o.forkSession && chain.length > 0) writer.write(chain)
  let parent: string | null = chain.at(-1)?.uuid ?? null
  let cost = baseCost
  const loaded = new Set(chain.flatMap((e) => e.loaded ?? []))
  const record = (kind: Entry['kind'], items: Item[], uuid: string = randomUUID(), extra: Pick<Entry, 'error' | 'failed' | 'running'> = {}) => {
    const e: Entry = { uuid, parentUuid: parent, kind, items, cost, ...extra, ...(loaded.size > 0 ? { loaded: [...loaded] } : {}), at: new Date().toISOString() }
    chain.push(e)
    parent = uuid
    writer?.write([e])
    return e
  }

  // MCP servers start connecting at once.
  const servers = Object.entries(o.mcpServers ?? {}).map(([name, config]) => connectServer(name, config, toolSearch, CONNECT_TIMEOUT_MS))

  const builtins: ToolDef[] = [...offered]
    .filter((n) => BUILTIN_NAMES.has(n))
    .map((n) => {
      const b = BUILTINS[n]!
      return { name: n, kind: 'builtin' as const, description: b.description, parameters: b.parameters, readOnly: n !== 'Bash', deferred: false }
    })
  const allMcp = () => servers.flatMap((s) => (s.status === 'connected' ? s.tools : []))
  /** The tools a model call is offered, and every tool it may call by its API name. */
  const toolsNow = () => {
    const mcp = allMcp()
    const visible: ToolDef[] = [...builtins]
    if (offered.has('WebSearch')) visible.push(WEB_SEARCH_DEF)
    if (toolSearch) visible.push(toolSearchDef(mcp.filter((t) => t.deferred)))
    visible.push(...mcp.filter((t) => !t.deferred || loaded.has(t.name)))
    return visible
  }

  const clientOptions = (signal: AbortSignal): ClientOptions => {
    if (!o.credentials) throw new ApiError('authentication_failed', 'Not signed in: add an OpenAI API key or sign in with ChatGPT.')
    return {
      credentials: o.credentials,
      ...(o.baseURL ? { baseURL: o.baseURL } : {}),
      ...(o.fetch ? { fetch: o.fetch } : {}),
      ...(o.clientApp ? { clientApp: o.clientApp } : {}),
      signal,
      onRetry: (attempt, why) => out.push({ type: 'system', subtype: 'api_retry', attempt, error: why, session_id: sessionId, uuid: randomUUID() })
    }
  }

  const reasoning = () => {
    if (o.thinking?.type === 'disabled') return { effort: reasonsAlways(model) ? 'low' : 'none' }
    return { effort: o.effort ?? 'medium' }
  }

  // ---------- tools ----------

  const runHooks = async (input: HookInput): Promise<HookJSONOutput[]> => {
    const list = o.hooks?.[input.hook_event_name] ?? []
    const answers: HookJSONOutput[] = []
    for (const m of list)
      for (const h of m.hooks) {
        try {
          answers.push(await h(input, input.tool_use_id, { signal: step.signal }))
        } catch {
          // A hook that fails changes nothing.
        }
      }
    return answers
  }

  const webSearch = async (input: Record<string, unknown>, signal: AbortSignal): Promise<{ blocks: ContentBlock[]; isError: boolean }> => {
    const q = String(input.query ?? '').trim()
    if (!q) return { blocks: [{ type: 'text', text: 'Give a query to search for.' }], isError: true }
    const allowed = Array.isArray(input.allowed_domains) ? (input.allowed_domains as string[]) : []
    const blocked = Array.isArray(input.blocked_domains) ? (input.blocked_domains as string[]) : []
    let text = ''
    const sources = new Map<string, string>()
    // A search only reads, so a stream that breaks is simply run again, from the start.
    for (let attempt = 0; ; attempt++) {
      text = ''
      sources.clear()
      try {
        await searchOnce()
        break
      } catch (e) {
        if (signal.aborted || attempt >= 3 || (e instanceof ApiError && !e.retryable)) throw e
        await sleep(backoff(attempt + 1, e instanceof ApiError ? e.retryAfter : null), signal)
      }
    }
    async function searchOnce() {
      for await (const e of streamResponse(
        {
          model,
          instructions: `Search the web and report what you find, concisely and factually, citing sources.${blocked.length ? ` Leave out results from: ${blocked.join(', ')}.` : ''}`,
          input: [{ role: 'user', content: [{ type: 'input_text', text: q }] }],
          tools: [{ type: 'web_search', ...(allowed.length ? { filters: { allowed_domains: allowed } } : {}) }],
          reasoning: { effort: reasonsAlways(model) ? 'low' : 'none' }
        },
        clientOptions(signal)
      )) {
        if (e.type === 'response.output_text.delta') text += String(e.delta ?? '')
        if (e.type === 'response.output_text.annotation.added') {
          const a = e.annotation as { type?: string; url?: string; title?: string }
          if (a?.type === 'url_citation' && a.url) sources.set(a.url, a.title ?? a.url)
        }
        if (e.type === 'response.completed') {
          for (const item of ((e.response as { output?: Item[] })?.output ?? []) as Item[])
            for (const part of (item.content as Array<{ annotations?: Array<{ type: string; url?: string; title?: string }> }>) ?? [])
              for (const a of part.annotations ?? []) if (a.type === 'url_citation' && a.url) sources.set(a.url, a.title ?? a.url)
        }
      }
    }
    const list = [...sources].map(([url, title]) => `- ${title}: ${url}`).join('\n')
    return { blocks: [{ type: 'text', text: `Web search results for "${q}":\n\n${text.trim()}${list ? `\n\nSources:\n${list}` : ''}` }], isError: false }
  }

  // Calls that only read run side by side, but they ask permission one at a time: an approval
  // card shows one question, and computer use answered an earlier question from the same reply
  // with "denied" when a newer one came, so all but the last of a parallel batch were refused.
  // Each ask still ends when the reply's signal aborts (Stop), so the queue can't outlive the reply.
  let asked: Promise<unknown> = Promise.resolve()
  const askInTurn = <A>(f: () => Promise<A>): Promise<A> => {
    const next = asked.then(f, f)
    asked = next.catch(() => undefined)
    return next
  }

  const callTool = async (call: { call_id: string; name: string; input: Record<string, unknown>; def: ToolDef | undefined }): Promise<CallOutcome> => {
    const finish = (blocks: ContentBlock[], isError: boolean, extra: Partial<CallOutcome> = {}): CallOutcome => ({
      block: { type: 'tool_result', tool_use_id: call.call_id, content: blocks, ...(isError ? { is_error: true } : {}) },
      item: { type: 'function_call_output', call_id: call.call_id, output: outputOf(blocks.length > 0 ? blocks : [{ type: 'text', text: '(no output)' }]) },
      stop: false,
      loaded: [],
      ...extra
    })
    const def = call.def
    if (!def) return finish([{ type: 'text', text: `<tool_use_error>No such tool: ${call.name}. Load deferred tools with ToolSearch first.</tool_use_error>` }], true)
    let input = call.input
    if (def.kind !== 'toolsearch' && o.canUseTool) {
      const ask = o.canUseTool
      const answer = await askInTurn(() => ask(def.name, input, { signal: step.signal, toolUseID: call.call_id }))
      if (answer.behavior === 'deny') return finish([{ type: 'text', text: answer.message }], true, answer.interrupt ? { stop: true } : {})
      if (answer.updatedInput) input = answer.updatedInput
    }
    if (step.signal.aborted) return finish([{ type: 'text', text: 'The user stopped the reply before this tool call ran.' }], true)
    let blocks: ContentBlock[]
    let isError = false
    let response: unknown
    let loadedNow: ToolDef[] = []
    try {
      if (def.kind === 'toolsearch') {
        // Servers still connecting may hold the tool asked for.
        await Promise.race([Promise.all(servers.map((s) => s.ready)), new Promise((r) => setTimeout(r, CONNECT_TIMEOUT_MS))])
        const q = String(input.query ?? '')
        loadedNow = searchTools(
          allMcp().filter((t) => t.deferred),
          q,
          Number(input.max_results ?? 5) || 5
        )
        blocks = [{ type: 'text', text: searchAnswer(loadedNow, q) }]
        response = { matches: loadedNow.map((t) => t.name), query: q }
      } else if (def.kind === 'builtin') {
        const r = await BUILTINS[def.name]!.run(input, { cwd: o.cwd ?? process.cwd(), signal: step.signal, ...(o.trackProcess ? { track: o.trackProcess } : {}) })
        blocks = r.content
        isError = r.isError ?? false
        response = { content: r.content, isError }
      } else if (def.kind === 'websearch') {
        const r = await webSearch(input, step.signal)
        blocks = r.blocks
        isError = r.isError
        response = { content: blocks, isError }
      } else {
        const server = servers.find((s) => s.name === def.server)
        if (!server?.client) throw new Error(`${def.server} isn't connected.`)
        const r = await callMcp(server, def, input)
        blocks = blocksOfMcp(r)
        isError = r.isError === true
        response = r
      }
    } catch (e) {
      const interrupt = step.signal.aborted
      const error = interrupt ? 'The user stopped the reply while this tool ran.' : ((e as Error)?.message ?? String(e))
      const answers = interrupt
        ? []
        : await runHooks({
            hook_event_name: 'PostToolUseFailure',
            session_id: sessionId,
            tool_name: def.name,
            tool_input: input,
            tool_use_id: call.call_id,
            error,
            is_interrupt: interrupt
          })
      return applyHooks(finish([{ type: 'text', text: `<tool_use_error>${error}</tool_use_error>` }], true), answers)
    }
    const answers = await runHooks({
      hook_event_name: 'PostToolUse',
      session_id: sessionId,
      tool_name: def.name,
      tool_input: input,
      tool_use_id: call.call_id,
      tool_response: response
    })
    return applyHooks(finish(blocks, isError, { loaded: loadedNow }), answers)
  }

  /**
   * A call on an MCP server. A user's server that went away is started again first. One that goes
   * away during the call is started again and the call repeated only when the tool only reads; a
   * call that may change things isn't repeated, and the model is told it may have taken effect.
   */
  const callMcp = async (server: Server, def: ToolDef, input: Record<string, unknown>): Promise<CallToolResult> => {
    const once = () => server.client!.callTool({ name: def.mcpName!, arguments: input }, undefined, { signal: step.signal, timeout: server.timeout, resetTimeoutOnProgress: true }) as Promise<CallToolResult>
    const reconnect = () => withTimeout(server.reconnect!(), CONNECT_TIMEOUT_MS, `Reconnecting to ${server.name}`)
    if (server.external && server.lost && server.reconnect) await reconnect()
    try {
      return await once()
    } catch (e) {
      if (step.signal.aborted || !server.external || !server.reconnect || !connectionLost(e)) throw e
      // Never sent (the connection was already gone): safe to send again whatever the tool does.
      const sent = !/not connected/i.test((e as Error)?.message ?? '')
      if (sent && !def.readOnly) throw new Error(`${server.name} disconnected during this call, so it may or may not have taken effect. Check before running it again.`)
      await reconnect()
      return await once()
    }
  }

  /** What hooks said: context for the model rides along with the result; continue: false stops the reply. */
  const applyHooks = (r: CallOutcome, answers: HookJSONOutput[]): CallOutcome => {
    const context = answers.map((a) => a.hookSpecificOutput?.additionalContext?.trim()).filter(Boolean)
    const stop = answers.find((a) => a.continue === false)
    if (context.length > 0) {
      const note = `<system-reminder>\n${context.join('\n\n')}\n</system-reminder>`
      const output = r.item.output
      r.item = { ...r.item, output: typeof output === 'string' ? `${output}\n\n${note}` : [...(output as Item[]), { type: 'input_text', text: note }] }
    }
    if (stop) return { ...r, stop: true, ...(stop.stopReason ? { stopReason: stop.stopReason } : {}) }
    return r
  }

  // ---------- one model call ----------

  interface CallResult {
    items: Item[]
    text: string
    calls: Array<{ call_id: string; name: string; input: Record<string, unknown>; def: ToolDef | undefined }>
    usage: CallUsage
    incomplete: string | null
    id: string
  }

  const modelCall = async (): Promise<CallResult> => {
    const tools = toolsNow()
    const byApiName = new Map(tools.map((t) => [apiName(t.name), t]))
    const body: Record<string, unknown> = {
      model,
      input: inputOf(chain),
      ...(o.systemPrompt?.prompt ? { instructions: o.systemPrompt.prompt } : {}),
      ...(tools.length > 0 ? { tools: tools.map(apiTool), tool_choice: 'auto', parallel_tool_calls: true } : {}),
      reasoning: reasoning(),
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: sessionId,
      // Past the context window, the oldest turns are dropped instead of the call failing.
      truncation: 'auto'
    }
    const items: Item[] = []
    let text = ''
    let usage = zeroUsage()
    let incomplete: string | null = null
    let id: string = randomUUID()
    let block = -1
    /** All the text the user has seen stream in for this call, across dropped connections. */
    let shown = ''
    /**
     * After a drop mid-text the call goes again as a continuation of what was shown (the API keeps
     * nothing between calls: store is false). `tail` is that text; until the new stream has clearly
     * gone past it (`checking`), its text is held back, so a model that starts over isn't shown twice.
     */
    let tail = ''
    let checking = false
    let pending = ''
    let resumedBlock = false
    // The client retries a request that fails before its stream opens. A stream that breaks after
    // opening is tried again here: from scratch before any text was shown, as a continuation after.
    for (let attempt = 0; ; attempt++) {
      let opened = false
      try {
        for await (const e of streamResponse(body, { ...clientOptions(step.signal), onOpen: () => (opened = true) })) {
          handleEvent(e)
        }
        // A continuation that only repeated what was shown has nothing new to add.
        checking = false
        pending = ''
        break
      } catch (err) {
        if (step.signal.aborted || !opened || attempt >= MAX_STREAM_RETRIES) throw err
        // A dropped connection mid-stream may surface as a plain error rather than an ApiError.
        if (err instanceof ApiError && !err.retryable) throw err
        items.length = 0
        if (shown) {
          tail = shown
          checking = true
          pending = ''
          resumedBlock = false
          body.input = [...inputOf(chain), assistantText(tail), { type: 'message', role: 'developer', content: [{ type: 'input_text', text: CONTINUE_NOTE }] }]
        } else block = -1
        out.push({ type: 'system', subtype: 'api_retry', attempt: attempt + 1, error: (err as Error)?.message ?? String(err), session_id: sessionId, uuid: randomUUID() })
        await sleep(backoff(attempt + 1, err instanceof ApiError ? err.retryAfter : null), step.signal)
      }
    }
    function showDelta(delta: string) {
      if (!delta) return
      shown += delta
      if (!o.includePartialMessages) return
      out.push({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: Math.max(0, block), delta: { type: 'text_delta', text: delta } },
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: sessionId
      })
    }
    function handleEvent(e: ResponseEvent) {
      if (e.type === 'response.created') id = String((e.response as { id?: string })?.id ?? id)
      else if (e.type === 'response.content_part.added' && (e.part as { type?: string })?.type === 'output_text') {
        // The first text of a continuation carries on the block already shown.
        if (tail && !resumedBlock) return void (resumedBlock = true)
        if (!o.includePartialMessages) return
        block++
        out.push({
          type: 'stream_event',
          event: { type: 'content_block_start', index: block, content_block: { type: 'text', text: '' } },
          parent_tool_use_id: null,
          uuid: randomUUID(),
          session_id: sessionId
        })
      } else if (e.type === 'response.output_text.delta') {
        const delta = String(e.delta ?? '')
        if (!delta) return
        if (!checking) return showDelta(delta)
        pending += delta
        if (pending.length < tail.length && tail.startsWith(pending)) return
        checking = false
        showDelta(pending.startsWith(tail) ? pending.slice(tail.length) : pending)
        pending = ''
      } else if (e.type === 'response.output_item.done') {
        items.push(e.item as Item)
      } else if (e.type === 'response.completed' || e.type === 'response.incomplete') {
        const r = e.response as { output?: Item[]; usage?: Record<string, unknown>; incomplete_details?: { reason?: string } }
        // The final list is authoritative; the per-item events are a fallback.
        if (Array.isArray(r?.output) && r.output.length > 0) items.splice(0, items.length, ...r.output)
        usage = usageOf(r?.usage)
        if (e.type === 'response.incomplete') incomplete = r?.incomplete_details?.reason ?? 'incomplete'
      }
    }
    // A continued reply is one message: what was shown before the drop, then what came after it.
    if (tail) {
      const first = items.findIndex((i) => i.type === 'message')
      if (first < 0) items.unshift(assistantText(tail))
      else {
        const parts = (items[first]!.content as Array<{ type: string; text?: string }>) ?? []
        const p = parts.findIndex((c) => c.type === 'output_text')
        const said = p >= 0 ? (parts[p]!.text ?? '') : ''
        const rest = said.startsWith(tail) ? said.slice(tail.length) : tail.startsWith(said) ? '' : said
        const content = p >= 0 ? parts.map((c, n) => (n === p ? { ...c, text: tail + rest } : c)) : [{ type: 'output_text', text: tail, annotations: [] }, ...parts]
        items[first] = { ...items[first]!, content }
      }
    }
    // Items go back as the API sent them, less what it won't take as input.
    const kept = items.filter((i) => i.type === 'message' || i.type === 'reasoning' || i.type === 'function_call')
    const calls = kept
      .filter((i) => i.type === 'function_call')
      .map((i) => {
        const def = byApiName.get(String(i.name)) ?? tools.find((t) => t.name === i.name) ?? allMcp().find((t) => apiName(t.name) === i.name)
        return {
          call_id: String(i.call_id),
          name: def?.name ?? String(i.name),
          input: parseArgs(i.arguments),
          def: def && (!def.deferred || loaded.has(def.name)) ? def : undefined
        }
      })
    for (const i of kept)
      if (i.type === 'message')
        for (const p of (i.content as Array<{ type: string; text?: string }>) ?? []) if (p.type === 'output_text') text += (text ? '\n\n' : '') + (p.text ?? '')
    cost += costOf(model, { uncached: usage.input_tokens, cached: usage.cache_read_input_tokens, output: usage.output_tokens })
    return { items: kept, text, calls, usage, incomplete, id }
  }

  // ---------- the turn loop ----------

  const started = Date.now()
  const result = (r: Partial<SDKResultMessage> & Pick<SDKResultMessage, 'subtype' | 'is_error' | 'result'>, turns: number, usage: CallUsage): SDKResultMessage => ({
    type: 'result',
    errors: [],
    num_turns: turns,
    total_cost_usd: cost,
    usage,
    duration_ms: Date.now() - started,
    uuid: randomUUID(),
    session_id: sessionId,
    ...r
  })

  const runTurn = async (user: SDKUserMessage) => {
    const usage = zeroUsage()
    let turns = 0
    let lastText = ''
    const entry = record('user', [{ type: 'message', role: 'user', content: userParts(user.message.content) }], user.uuid)
    void entry
    // The user's servers get a moment to connect before the first call goes without their tools.
    if (servers.some((s) => s.status === 'pending')) await Promise.race([Promise.all(servers.map((s) => s.ready)), new Promise((r) => setTimeout(r, FIRST_CALL_WAIT_MS))])
    for (;;) {
      if (o.maxTurns !== undefined && turns >= o.maxTurns) {
        out.push(result({ subtype: 'error_max_turns', is_error: true, result: '', errors: [`Reached the maximum number of turns (${o.maxTurns})`] }, turns, usage))
        return
      }
      turns++
      let call: CallResult
      try {
        call = await modelCall()
      } catch (e) {
        if (userAbort.signal.aborted) throw abortError()
        if (interrupted) {
          out.push(result({ subtype: 'error_during_execution', is_error: true, result: '', errors: ['The reply was interrupted.'] }, turns, usage))
          return
        }
        const kind: SDKAssistantMessageError = e instanceof ApiError ? e.kind : 'unknown'
        const message = (e as Error)?.message ?? String(e)
        out.push({
          type: 'assistant',
          message: { id: randomUUID(), role: 'assistant', model, content: [{ type: 'text', text: message }] },
          error: kind,
          parent_tool_use_id: null,
          uuid: record('assistant', [], undefined, { error: message }).uuid,
          session_id: sessionId
        })
        out.push(result({ subtype: 'success', is_error: true, result: message }, turns, usage))
        return
      }
      addUsage(usage, call.usage)
      const content: Array<{ type: 'text'; text: string } | ToolUseBlock> = []
      if (call.text) content.push({ type: 'text', text: call.text })
      for (const c of call.calls) content.push({ type: 'tool_use', id: c.call_id, name: c.name, input: c.input })
      const a = record('assistant', call.items)
      out.push({ type: 'assistant', message: { id: call.id, role: 'assistant', model, content, usage: call.usage }, parent_tool_use_id: null, uuid: a.uuid, session_id: sessionId })
      if (call.text) lastText = call.text
      if (call.incomplete) {
        const message = call.incomplete === 'max_output_tokens' ? "The reply hit the model's output limit." : `The model stopped early (${call.incomplete}).`
        out.push({
          type: 'assistant',
          message: { id: randomUUID(), role: 'assistant', model, content: [{ type: 'text', text: message }] },
          error: call.incomplete === 'max_output_tokens' ? 'max_output_tokens' : 'unknown',
          parent_tool_use_id: null,
          uuid: record('assistant', [], undefined, { error: message }).uuid,
          session_id: sessionId
        })
        out.push(result({ subtype: 'success', is_error: true, result: message }, turns, usage))
        return
      }
      if (call.calls.length === 0) {
        out.push(result({ subtype: 'success', is_error: false, result: lastText }, turns, usage))
        return
      }
      if (interrupted) {
        out.push(result({ subtype: 'error_during_execution', is_error: true, result: '', errors: ['The reply was interrupted.'] }, turns, usage))
        return
      }
      // Calls that only read run side by side; any other call runs alone, in order. Each result is
      // saved as it comes, and a call that can change things is noted on disk before it starts, so
      // after a crash the model hears which actions finished and which may have (sessions.ts inputOf).
      const outcomes: CallOutcome[] = []
      let last: Entry | null = null
      const save = (r: CallOutcome) => {
        for (const t of r.loaded) loaded.add(t.name)
        last = record('tools', [r.item], undefined, r.block.is_error ? { failed: [r.block.tool_use_id] } : {})
        return r
      }
      const journaled = async (c: CallResult['calls'][number]) => {
        if (!c.def?.readOnly && writer) {
          record('tools', [], undefined, { running: [c.call_id] })
          await writer.flush().catch(() => undefined)
        }
        return save(await callTool(c))
      }
      if (call.calls.every((c) => c.def?.readOnly)) outcomes.push(...(await Promise.all(call.calls.map(journaled))))
      else for (const c of call.calls) outcomes.push(await journaled(c))
      if (userAbort.signal.aborted) throw abortError()
      const u = last ?? record('tools', [])
      out.push({ type: 'user', message: { role: 'user', content: outcomes.map((r) => r.block) }, parent_tool_use_id: null, uuid: u.uuid, session_id: sessionId })
      if (interrupted) {
        out.push(result({ subtype: 'error_during_execution', is_error: true, result: '', errors: ['The reply was interrupted.'] }, turns, usage))
        return
      }
      const stop = outcomes.find((r) => r.stop)
      if (stop) {
        out.push(result({ subtype: 'success', is_error: false, result: stop.stopReason ?? lastText }, turns, usage))
        return
      }
    }
  }

  const main = async () => {
    try {
      if (setupError) throw setupError
      out.push({
        type: 'system',
        subtype: 'init',
        tools: [...builtins.map((t) => t.name), ...(offered.has('WebSearch') ? ['WebSearch'] : []), ...(toolSearch ? [TOOL_SEARCH] : [])],
        mcp_servers: servers.map((s) => ({ name: s.name, status: s.status })),
        model,
        session_id: sessionId,
        uuid: randomUUID()
      })
      for await (const user of prompt) {
        if (userAbort.signal.aborted) throw abortError()
        await runTurn(user)
        await writer?.flush()
        if (interrupted) break
      }
      await writer?.flush()
      out.end()
    } catch (e) {
      await writer?.flush().catch(() => undefined)
      out.end(userAbort.signal.aborted ? abortError() : (e as Error))
    } finally {
      await shutdown()
    }
  }

  let shut: Promise<void> | null = null
  const shutdown = () =>
    (shut ??= (async () => {
      closed = true
      userAbort.signal.removeEventListener('abort', onAbort)
      await Promise.allSettled(servers.map((s) => s.ready.then(() => s.close())))
    })())

  void main()

  const iterator: AsyncGenerator<SDKMessage, void> = {
    next: () => out.next() as Promise<IteratorResult<SDKMessage, void>>,
    return: async () => {
      close()
      return { value: undefined, done: true }
    },
    throw: async (e) => {
      close()
      throw e
    },
    [Symbol.asyncIterator]() {
      return this
    },
    [Symbol.asyncDispose]: async () => close()
  } as AsyncGenerator<SDKMessage, void>

  const close = () => {
    if (!closed) {
      userAbort.abort()
      out.end()
    }
    void shutdown()
  }

  return Object.assign(iterator, {
    interrupt: async () => {
      interrupted = true
      step.abort()
    },
    mcpServerStatus: async (): Promise<McpServerStatus[]> =>
      servers.map((s) => ({
        name: s.name,
        status: s.status,
        ...(s.error ? { error: s.error } : {}),
        ...(s.serverInfo ? { serverInfo: s.serverInfo } : {}),
        ...(s.status === 'connected' ? { tools: s.listed } : {})
      })),
    accountUsage: async (): Promise<UsageReading> => ({
      // OpenAI shows no usage meter to apps: a ChatGPT plan's limits only show when a request is refused.
      rate_limits_available: false,
      subscription_type: o.credentials?.kind === 'chatgpt' ? 'chatgpt' : null,
      rate_limits: null
    }),
    close
  }) as Query
}

/** For tests. */
export const __internal = { userParts, outputOf, usageOf, blocksOfMcp }
