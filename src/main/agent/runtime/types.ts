// The contract of Tomo's agent runtime (query.ts), which runs replies on OpenAI's Responses API.
//
// A query takes a user message and options, and yields messages as the reply goes: text as it
// streams (stream_event), each model call's output (assistant), tool results (user), retries and
// rate limits (system, rate_limit_event), and one result at the end. The message shapes follow the
// Messages API's content blocks (text, tool_use, tool_result), which the rest of the app was
// written against; the runtime turns them to and from the Responses API's items.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** An HTTP client: fetch, or Electron's net.fetch (which honours system proxies and certificates). */
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

/** How requests are signed: an OpenAI API key, or a ChatGPT sign-in's access token (fetched per request). */
export type Credentials =
  | { kind: 'apiKey'; key: string }
  /**
   * `invalidate`: OpenAI says the account is disconnected, so the sign-in is dropped.
   * `refresh`: gets a new access token now, for one the API refused (401) before its expiry time.
   */
  | { kind: 'chatgpt'; token: () => Promise<string>; invalidate?: () => void; refresh?: () => Promise<string> }

/** A text, image or PDF block of a user message or tool result. */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'document'; source: { type: 'base64'; media_type: 'application/pdf'; data: string }; title?: string }

export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: unknown }
export type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string | ContentBlock[]; is_error?: boolean }

export interface SDKUserMessage {
  type: 'user'
  message: { role: 'user'; content: string | Array<ContentBlock | ToolResultBlock> }
  parent_tool_use_id: string | null
  uuid?: string
  session_id?: string
}

/** What kind of failure an assistant message reports, when a model call failed. */
export type SDKAssistantMessageError =
  | 'authentication_failed'
  | 'oauth_org_not_allowed'
  | 'billing_error'
  | 'rate_limit'
  | 'overloaded'
  | 'server_error'
  | 'max_output_tokens'
  | 'invalid_request'
  | 'model_not_found'
  | 'account_on_hold'
  | 'verification_required'
  | 'unknown'

export interface CallUsage {
  /** Input not read from the prompt cache. */
  input_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  output_tokens: number
  output_tokens_details?: { thinking_tokens?: number }
}

export interface SDKAssistantMessage {
  type: 'assistant'
  message: { id: string; role: 'assistant'; model?: string; content: Array<{ type: 'text'; text: string } | ToolUseBlock>; usage?: CallUsage }
  error?: SDKAssistantMessageError
  parent_tool_use_id: string | null
  uuid: string
  session_id: string
}

export interface SDKStreamEvent {
  type: 'stream_event'
  event:
    | { type: 'content_block_start'; index: number; content_block: { type: 'text'; text: string } }
    | { type: 'content_block_delta'; index: number; delta: { type: 'text_delta'; text: string } }
  parent_tool_use_id: string | null
  uuid: string
  session_id: string
}

export interface SDKResultMessage {
  type: 'result'
  subtype: 'success' | 'error_during_execution' | 'error_max_turns'
  is_error: boolean
  /** The final text (success), or what went wrong. */
  result: string
  errors: string[]
  num_turns: number
  /** The session's running total in dollars, at API prices, this reply included. */
  total_cost_usd: number
  /** Summed over every model call of the reply. */
  usage: CallUsage
  duration_ms: number
  uuid: string
  session_id: string
}

/** A rate-limit reading: how much of a plan's window is used (ChatGPT sign-in), or that a request was refused. */
export interface SDKRateLimitInfo {
  status: 'allowed' | 'allowed_warning' | 'rejected'
  rateLimitType?: 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet' | 'seven_day_overage_included' | 'overage'
  /** Used, as a fraction (0-1). */
  utilization?: number
  /** Seconds since the epoch. */
  resetsAt?: number
  isUsingOverage?: boolean
  overageStatus?: 'allowed' | 'allowed_warning' | 'rejected'
  overageResetsAt?: number
}

export type SDKMessage =
  | { type: 'system'; subtype: 'init'; tools: string[]; mcp_servers: Array<{ name: string; status: string }>; model: string; session_id: string; uuid: string }
  | { type: 'system'; subtype: 'api_retry'; attempt: number; error: string; session_id: string; uuid: string }
  | SDKStreamEvent
  | SDKAssistantMessage
  | (SDKUserMessage & { uuid: string; session_id: string })
  | SDKResultMessage
  | { type: 'rate_limit_event'; rate_limit_info: SDKRateLimitInfo; uuid: string; session_id: string }

export interface PermissionAllow {
  behavior: 'allow'
  updatedInput?: Record<string, unknown>
}
export interface PermissionDeny {
  behavior: 'deny'
  message: string
  interrupt?: boolean
}
export type PermissionResult = PermissionAllow | PermissionDeny

export type CanUseTool = (name: string, input: Record<string, unknown>, opts: { signal: AbortSignal; toolUseID: string }) => Promise<PermissionResult>

export type HookInput =
  | { hook_event_name: 'PostToolUse'; session_id: string; tool_name: string; tool_input: unknown; tool_use_id: string; tool_response: unknown; agent_id?: string }
  | {
      hook_event_name: 'PostToolUseFailure'
      session_id: string
      tool_name: string
      tool_input: unknown
      tool_use_id: string
      error: string
      is_interrupt?: boolean
      agent_id?: string
    }

export interface HookJSONOutput {
  /** false ends the reply after this tool result. */
  continue?: boolean
  stopReason?: string
  hookSpecificOutput?: { hookEventName: 'PostToolUse' | 'PostToolUseFailure'; additionalContext?: string }
}

export type HookCallback = (input: HookInput, toolUseId: string | undefined, opts: { signal: AbortSignal }) => Promise<HookJSONOutput>
export type Hooks = Partial<Record<'PostToolUse' | 'PostToolUseFailure', Array<{ hooks: HookCallback[] }>>>

/** An MCP server running in this process (createSdkMcpServer). */
export interface McpSdkServerConfigWithInstance {
  type: 'sdk'
  name: string
  instance: McpServer
}
export interface McpStdioServerConfig {
  type?: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
  /** Per tool call, in milliseconds. */
  timeout?: number
}
export interface McpRemoteServerConfig {
  type: 'http' | 'sse'
  url: string
  headers?: Record<string, string>
  timeout?: number
}
export type McpServerConfig = McpSdkServerConfigWithInstance | McpStdioServerConfig | McpRemoteServerConfig

export interface McpServerStatus {
  name: string
  status: 'connected' | 'failed' | 'needs-auth' | 'pending'
  error?: string
  serverInfo?: { name: string; version: string }
  tools?: Array<{ name: string; description?: string; annotations?: { readOnly?: boolean; destructive?: boolean } }>
}

export interface Options {
  /** How requests are signed. */
  credentials?: Credentials
  /** The Responses API's base URL (default: OPENAI_BASE_URL, or https://api.openai.com/v1). */
  baseURL?: string
  /** Sent as the User-Agent's product, e.g. "tomo/0.1.0". */
  clientApp?: string
  fetch?: FetchFn
  /** Told of every process a built-in tool starts (Bash), so the app can stop it on quit. */
  trackProcess?: (child: import('node:child_process').ChildProcess) => void
  /** Where sessions are kept, one `<id>.jsonl` each. */
  sessionsDir?: string
  /** The working directory of the built-in tools (Bash, Read, Glob, Grep). */
  cwd?: string
  model?: string
  effort?: Effort
  /** Disabled: no reasoning at all, where the model allows it (one-off asks). */
  thinking?: { type: 'disabled' | 'enabled' }
  systemPrompt?: { type: 'custom'; prompt: string }
  /** Built-in tools on offer ('ToolSearch', 'Read', 'Glob', 'Grep', 'Bash', 'WebSearch'); MCP tools come from `mcpServers`. */
  tools?: string[]
  mcpServers?: Record<string, McpServerConfig>
  canUseTool?: CanUseTool
  hooks?: Hooks
  /** Stream text as it is written (stream_event). */
  includePartialMessages?: boolean
  abortController?: AbortController
  /** Continue this session, from its entry `resumeSessionAt` (the newest when absent). */
  resume?: string
  resumeSessionAt?: string
  /** Continue on a copy, `sessionId`, rather than in place. */
  forkSession?: boolean
  /** The new session's id (or the fork's). */
  sessionId?: string
  /** false: nothing is written (one-off asks, probes). */
  persistSession?: boolean
  /** At most this many model calls. */
  maxTurns?: number
}

export interface UsageWindow {
  /** Used, in percent (0-100). */
  utilization: number | null
  resets_at: string | null
}

/**
 * What an account's usage meter says, as accountUsage() reads it. OpenAI shows no meter to apps
 * (a ChatGPT plan's limits only show when a request is refused), so the runtime reports none; the
 * shape is kept so the app's meter works with any provider that has one.
 */
export interface UsageReading {
  rate_limits_available: boolean
  subscription_type: string | null
  rate_limits: {
    five_hour?: UsageWindow | null
    seven_day?: UsageWindow | null
    seven_day_opus?: UsageWindow | null
    seven_day_sonnet?: UsageWindow | null
    seven_day_oauth_apps?: UsageWindow | null
    model_scoped?: Array<UsageWindow & { display_name: string }> | null
    extra_usage?: { is_enabled: boolean; monthly_limit: number | null; used_credits: number | null; utilization: number | null; currency?: string | null } | null
  } | null
}
export type SDKControlGetUsageResponse = UsageReading

export interface Query extends AsyncGenerator<SDKMessage, void> {
  /** Ends the reply at the next step, with the work so far kept. */
  interrupt(): Promise<void>
  /** How each MCP server of the query is doing, with its tools once connected. */
  mcpServerStatus(): Promise<McpServerStatus[]>
  /** Reads the account's plan usage, without calling a model. */
  accountUsage(): Promise<UsageReading>
  /** Stops the query and every server it started. */
  close(): void
}

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => AsyncIterable<SDKMessage>
