// The work behind the app tools (agent/appSettings.ts): Tomo changing the app's settings and MCP
// servers when the user asks, each change only once the user approves it on the card. Settings kept
// in the window (theme, text size) are sent to it as an event; the rest are saved here, and the
// window is told to read them again. Only the primary has the tools, in its chat with the user.
import { Effect, Layer } from 'effect'
import { type McpPairInput, type McpServerInput, mcpNameProblem } from '@shared/mcp'
import type { Settings } from '@shared/types'
import { appSettingsModule, type McpServerChange, type SettingId } from '../agent/appSettings'
import type { ToolResult } from '../agent/module'
import { withSecrets } from '../agent/secrets'
import { ComputerUse } from '../computer'
import { Broadcaster, Chat } from './Chat'
import { Jobs } from './Jobs'
import { McpStore } from './McpStore'
import { SettingsStore } from './SettingsStore'

const fail = (text: string): ToolResult => ({ ok: false, text, step: null })
const message = (e: unknown) => (e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : String(e))

/** Pairs for the store, each `{{secret:name}}` replaced by its value (saved encrypted there). */
const pairsOf = (pairs: Record<string, string> | undefined): McpPairInput[] | { error: string } | undefined => {
  if (!pairs) return undefined
  const out: McpPairInput[] = []
  for (const [key, raw] of Object.entries(pairs)) {
    const v = withSecrets(raw)
    if ('error' in v) return v
    out.push({ key, value: v.text })
  }
  return out
}

const inputOf = (c: McpServerChange): McpServerInput | { error: string } => {
  const env = pairsOf(c.env)
  const headers = pairsOf(c.headers)
  if (env && 'error' in env) return env
  if (headers && 'error' in headers) return headers
  return {
    ...(c.name !== undefined ? { name: c.name } : {}),
    ...(c.note !== undefined ? { note: c.note } : {}),
    ...(c.command !== undefined ? { transport: 'stdio' as const, command: c.command } : {}),
    ...(c.url !== undefined ? { transport: 'http' as const, url: c.url } : {}),
    ...(c.args !== undefined ? { args: c.args } : {}),
    ...(env ? { env } : {}),
    ...(headers ? { headers } : {}),
    ...(c.enabled !== undefined ? { enabled: c.enabled } : {})
  }
}

/** The window's own settings, as the app tools change them. */
export type WindowSetting = { theme: 'system' | 'light' | 'dark' } | { textSize: 'compact' | 'default' | 'large' }

export const appSettingsLayer = (hooks: { settingsChanged: (s: Settings) => void }) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const chat = yield* Chat
      const computer = yield* ComputerUse
      const settingsStore = yield* SettingsStore
      const mcp = yield* McpStore
      const broadcaster = yield* Broadcaster
      const jobs = yield* Jobs
      const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(e))

      const serverId = async (name: string) => {
        const r = await run(mcp.list)
        if (r._tag === 'Failure') return null
        const n = name.trim().toLowerCase()
        return r.success.find((s) => s.name.toLowerCase() === n) ?? null
      }

      const saved = (text: string, label: string): ToolResult => ({ ok: true, text, step: { tool: 'app', label, ok: true } })

      const module = appSettingsModule({
        approve: (ctx, title, detail) =>
          Effect.runPromise(computer.ask({ sessionId: ctx.sessionId, messageId: ctx.messageId }, title, detail), { signal: ctx.signal }).catch(() => false),

        changeSetting: async (setting: SettingId, value: string) => {
          if (setting === 'theme' || setting === 'text_size') {
            broadcaster.send({ type: 'appearance', ...(setting === 'theme' ? { theme: value as 'system' } : { textSize: value as 'default' }) })
            return saved(`Done: ${setting.replace('_', ' ')} is ${value} now.`, `${setting === 'theme' ? 'Theme' : 'Text size'}: ${value}`)
          }
          const patch: Partial<Settings> =
            setting === 'always_on_top'
              ? { alwaysOnTop: value === 'on' }
              : setting === 'default_model'
                ? { defaultModel: value }
                : setting === 'effort'
                  ? { effort: value as Settings['effort'] }
                  : { artifactsEnabled: value === 'on' }
          const r = await run(settingsStore.update({ settings: patch }))
          if (r._tag === 'Failure') return fail(`Couldn't save it: ${message(r.failure)}`)
          hooks.settingsChanged(r.success.settings)
          broadcaster.send({ type: 'settings' })
          return saved(`Done: ${setting.replace(/_/g, ' ')} is ${value} now.`, `Changed ${setting.replace(/_/g, ' ')}`)
        },

        listServers: async () => {
          const r = await run(mcp.list)
          return r._tag === 'Failure' ? [] : r.success.map((s) => ({ name: s.name, enabled: s.enabled, transport: s.transport, command: s.command, args: s.args, url: s.url }))
        },

        addServer: async (change) => {
          const input = inputOf(change)
          if ('error' in input) return fail(input.error)
          const r = await run(mcp.create({ enabled: true, ...input }))
          if (r._tag === 'Failure') return fail(message(r.failure))
          broadcaster.send({ type: 'settings' })
          return saved(
            `Connected ${change.name}. Its tools reach your replies from the next one on; each call asks the user first until they allow it in Settings › Connections.`,
            `Connected ${change.name}`
          )
        },

        editServer: async (server, change) => {
          const found = await serverId(server)
          if (!found) return fail(`There is no MCP server called “${server}”. list_mcp_servers names them.`)
          const input = inputOf(change)
          if ('error' in input) return fail(input.error)
          const r = await run(mcp.update(found.id, input))
          if (r._tag === 'Failure') return fail(message(r.failure))
          broadcaster.send({ type: 'settings' })
          return saved(`Changed ${found.name}.`, `Changed ${found.name}`)
        },

        findServer: async (name) => (await serverId(name))?.name ?? null,

        nameProblem: async (name) => {
          const r = await run(mcp.list)
          return mcpNameProblem(name, r._tag === 'Failure' ? [] : r.success.map((s) => s.name))
        },

        settleQuiet: async (dryRun) => {
          const found = await run(jobs.quiet)
          if (found._tag === 'Failure') return fail(message(found.failure))
          const list = found.success
          const names = list.map((j) => `- ${j.title}`).join('\n')
          const jobsWord = (n: number) => (n === 1 ? 'job' : 'jobs')
          if (list.length === 0)
            return { ok: true, text: 'No job is quiet enough to finish: every open job has something running, waiting, unread or scheduled, or was active in the last hour.', step: null }
          if (dryRun) return { ok: true, text: `${list.length} quiet ${jobsWord(list.length)} could be finished:\n${names}`, step: null }
          const r = await run(jobs.settle(list.map((j) => j.id)))
          if (r._tag === 'Failure') return fail(message(r.failure))
          return saved(`Finished ${r.success} quiet ${jobsWord(r.success)} (each can be reopened):\n${names}`, `Finished ${r.success} quiet ${jobsWord(r.success)}`)
        },

        removeServer: async (server) => {
          const found = await serverId(server)
          if (!found) return fail(`There is no MCP server called “${server}”. list_mcp_servers names them.`)
          const r = await run(mcp.remove(found.id))
          if (r._tag === 'Failure') return fail(message(r.failure))
          broadcaster.send({ type: 'settings' })
          return saved(`Removed ${found.name}.`, `Removed ${found.name}`)
        }
      })

      // The primary, in its chat with the user: never a worker, and never Tomo on a job.
      chat.provideTools((session, bot) => (bot.isPrimary && session.kind === 'primary' ? [module] : []))
    })
  )
