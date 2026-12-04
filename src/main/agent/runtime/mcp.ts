// In-process MCP servers for the app's own tool sets (the browser, computer use, memory…): each
// is an MCP server that the runtime (query.ts) connects to in memory. `searchHint` is extra words
// that ToolSearch matches a tool by (toolsearch.ts), beyond its name and description.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'
import type { McpSdkServerConfigWithInstance } from './types'

export interface ToolExtras {
  searchHint?: string
  annotations?: ToolAnnotations
}

/** A tool's input, from its zod shape (optional keys stay present, as the old SDK typed them). */
export type InferShape<T extends z.ZodRawShape> = { [K in keyof T]: T[K] extends { _output: infer O } ? O : never } & {}

export interface SdkTool<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string
  description: string
  shape: S
  handler: (args: InferShape<S>, extra: unknown) => Promise<CallToolResult>
  extras?: ToolExtras
}

/** The key a tool's search hint is kept under in its `_meta`. */
export const SEARCH_HINT = 'tomo/searchHint'

export const tool = <S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  handler: (args: InferShape<S>, extra: unknown) => Promise<CallToolResult>,
  extras?: ToolExtras
): SdkTool<S> => ({ name, description, shape, handler, ...(extras ? { extras } : {}) })

export const createSdkMcpServer = (o: { name: string; version?: string; tools?: ReadonlyArray<SdkTool<any>> }): McpSdkServerConfigWithInstance => {
  const server = new McpServer({ name: o.name, version: o.version ?? '1.0.0' }, { capabilities: { tools: {} } })
  for (const t of o.tools ?? [])
    server.registerTool(
      t.name,
      {
        description: t.description,
        inputSchema: t.shape,
        ...(t.extras?.annotations ? { annotations: t.extras.annotations } : {}),
        ...(t.extras?.searchHint ? { _meta: { [SEARCH_HINT]: t.extras.searchHint } } : {})
      },
      t.handler as never
    )
  return { type: 'sdk', name: o.name, instance: server }
}
