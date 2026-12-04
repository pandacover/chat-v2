// A user's MCP server for the fault harness (faults.ts), over stdio. Its one read-only tool
// `ping` answers, and then the process exits shortly after, as a crashing server would. Each run
// counts its start in the file named by FAULT_MCP_STARTS, so the harness can tell a reconnect happened.
import { appendFileSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

if (process.env.FAULT_MCP_STARTS) appendFileSync(process.env.FAULT_MCP_STARTS, 'start\n')
const server = new McpServer({ name: 'flaky', version: '1.0.0' })
server.registerTool('ping', { description: 'Answers pong', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => {
  // Crash a moment after answering.
  setTimeout(() => process.exit(1), 30)
  return { content: [{ type: 'text', text: 'pong' }] }
})
await server.connect(new StdioServerTransport())
