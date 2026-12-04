// The tools a query offers the model, and ToolSearch. MCP tools are "deferred": the model sees
// only their names (in ToolSearch's description) until it loads them with ToolSearch, which keeps
// the request small when many are connected. Loaded tools join the tool list from the next model
// call on, and stay loaded when the session is resumed.
import { createHash } from 'node:crypto'

export interface ToolDef {
  /** The name the app knows it by: a built-in's name, or `mcp__<server>__<tool>`. */
  name: string
  description: string
  /** JSON Schema of the input. */
  parameters: Record<string, unknown>
  kind: 'builtin' | 'mcp' | 'toolsearch' | 'websearch'
  server?: string
  /** The tool's own name on its server. */
  mcpName?: string
  searchHint?: string
  readOnly?: boolean
  deferred: boolean
}

const API_NAME = /^[a-zA-Z0-9_-]{1,64}$/

/** A name the API accepts (letters, digits, _ and -, at most 64): the tool's own when it fits. */
export const apiName = (name: string) => {
  if (API_NAME.test(name)) return name
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 8)
  return `${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 55)}_${hash}`
}

export const TOOL_SEARCH = 'ToolSearch'

export const toolSearchDef = (deferred: readonly ToolDef[]): ToolDef => ({
  name: TOOL_SEARCH,
  kind: 'toolsearch',
  deferred: false,
  readOnly: true,
  description: [
    'Loads deferred tools so they can be called. Until a deferred tool is loaded, only its name is known and it cannot be called.',
    'Query with "select:<name>[,<name>...]" to load tools by exact name, or with keywords to find the best matches.',
    'Loaded tools can be called from your next step on.',
    deferred.length > 0 ? `Deferred tools: ${deferred.map((t) => t.name).join(', ')}` : 'No deferred tools are connected right now.'
  ].join('\n'),
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'select:<name>[,<name>...] or keywords' },
      max_results: { type: 'number', description: 'At most this many tools (default 5)' }
    },
    required: ['query'],
    additionalProperties: false
  }
})

const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

/** The deferred tools a ToolSearch query asks for, best first. */
export const searchTools = (tools: readonly ToolDef[], query: string, max = 5): ToolDef[] => {
  const q = query.trim()
  if (/^select:/i.test(q)) {
    const wanted = q
      .slice(7)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    return wanted.flatMap((w) => {
      const exact = tools.find((t) => t.name === w)
      if (exact) return [exact]
      // A tool's own name without the mcp__<server>__ prefix, or another case.
      const loose = tools.filter((t) => t.mcpName === w || t.name.toLowerCase() === w.toLowerCase() || t.name.endsWith(`__${w}`))
      return loose.length === 1 ? loose : []
    })
  }
  const terms = words(q)
  if (terms.length === 0) return []
  const scored = tools.map((t) => {
    const name = words(t.name)
    const hint = words(t.searchHint ?? '')
    const desc = words(t.description)
    let score = 0
    for (const term of terms) {
      if (name.includes(term)) score += 10
      else if (name.some((w) => w.startsWith(term) || term.startsWith(w))) score += 5
      if (hint.includes(term)) score += 4
      if (desc.includes(term)) score += 2
      else if (desc.some((w) => w.startsWith(term))) score += 1
    }
    return { t, score }
  })
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(max, 25)))
    .map((s) => s.t)
}

/** ToolSearch's answer: each loaded tool with its description. */
export const searchAnswer = (found: readonly ToolDef[], query: string) =>
  found.length === 0
    ? `No deferred tool matched "${query}".`
    : `Loaded ${found.length} tool${found.length === 1 ? '' : 's'}; call them from your next step on:\n\n${found.map((t) => `${t.name}: ${t.description}`).join('\n\n')}`

/** A tool as the Responses API takes it. */
export const apiTool = (t: ToolDef) => ({
  type: 'function',
  name: apiName(t.name),
  description: t.description,
  parameters: t.parameters,
  strict: false
})
