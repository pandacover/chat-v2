// Sessions on disk: one `<id>.jsonl` per session, one entry per line. Each entry holds the
// Responses API items it added to the conversation (the user's message, a model call's output, tool
// results) and points at the entry before it, so a session is a tree: resuming at an entry reads its
// chain back to the start, and a fork copies that chain into a new file. An entry's uuid is the
// uuid of the message the query emitted for it, which the app keeps as its checkpoint.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** A Responses API input item, as the API takes it back. */
export type Item = Record<string, unknown> & { type: string }

export interface Entry {
  uuid: string
  parentUuid: string | null
  kind: 'user' | 'assistant' | 'tools'
  items: Item[]
  /** The session's running cost in dollars after this entry. */
  cost: number
  /** A model call that failed: what the user was told (no items). Kept so a reply that ended on it can be resumed there. */
  error?: string
  /** Tool calls in a 'tools' entry whose result was an error, by call id. */
  failed?: string[]
  /**
   * Tool calls about to run, by call id: written (and flushed) before a call that can change things
   * starts, so a crash before its result is saved leaves a record that it may have run.
   */
  running?: string[]
  /** Deferred tools loaded so far (ToolSearch), by name. */
  loaded?: string[]
  at: string
}

export const sessionFile = (dir: string, id: string) => join(dir, `${id}.jsonl`)

export const readEntries = (file: string): Entry[] => {
  if (!existsSync(file)) return []
  const out: Entry[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as Entry
      if (e && typeof e.uuid === 'string' && Array.isArray(e.items)) out.push(e)
    } catch {
      // A line cut short by a crash: the entries before it still count.
    }
  }
  return out
}

/** The entries from the start of the session to `at` (the newest entry when absent), oldest first. */
export const chainOf = (entries: Entry[], at?: string): Entry[] => {
  if (entries.length === 0) return []
  const byId = new Map(entries.map((e) => [e.uuid, e]))
  let cur = at ? byId.get(at) : entries[entries.length - 1]
  if (!cur) throw Object.assign(new Error(`No message ${at} in the session to resume from.`), { code: 'no_checkpoint' })
  const chain: Entry[] = []
  const seen = new Set<string>()
  while (cur && !seen.has(cur.uuid)) {
    seen.add(cur.uuid)
    chain.push(cur)
    cur = cur.parentUuid ? byId.get(cur.parentUuid) : undefined
  }
  return chain.reverse()
}

/** What the model is told of a call that had started when the reply stopped (the app quit or crashed) and has no result. */
export const INTERRUPTED_RUNNING =
  'This tool call had started when the reply stopped (the app quit or crashed) and its result was lost, so it may or may not have taken effect. Check whether it did before running it again.'

/**
 * The conversation a chain holds, ready to send: a tool call whose result never came (the reply
 * stopped in between) gets one saying so, and a result with no call is dropped, since the API
 * refuses both.
 */
export const inputOf = (chain: Entry[]): Item[] => {
  const items = chain.flatMap((e) => e.items)
  const started = new Set(chain.flatMap((e) => e.running ?? []))
  const calls = new Set(items.filter((i) => i.type === 'function_call').map((i) => i.call_id as string))
  const outputs = new Set(items.filter((i) => i.type === 'function_call_output').map((i) => i.call_id as string))
  const out: Item[] = []
  for (const [n, i] of items.entries()) {
    if (i.type === 'function_call_output' && !calls.has(i.call_id as string)) continue
    out.push(i)
    if (i.type !== 'function_call' || outputs.has(i.call_id as string)) continue
    // Answer it after the calls next to it, where its result would have come.
    const next = items[n + 1]
    if (next?.type === 'function_call') continue
    for (const c of items.slice(0, n + 1).reverse()) {
      if (c.type !== 'function_call') break
      if (outputs.has(c.call_id as string)) continue
      out.push({ type: 'function_call_output', call_id: c.call_id, output: started.has(c.call_id as string) ? INTERRUPTED_RUNNING : 'The user stopped the reply before this tool call ran.' })
      outputs.add(c.call_id as string)
    }
  }
  return out
}

/** Appends entries to a session file, one write at a time, in order. */
export class SessionWriter {
  private chain: Promise<void> = Promise.resolve()
  private failed: Error | null = null
  constructor(readonly file: string) {}

  static create(dir: string, id: string) {
    mkdirSync(dir, { recursive: true })
    return new SessionWriter(sessionFile(dir, id))
  }

  write(entries: Entry[]) {
    if (entries.length === 0) return
    const text = entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
    this.chain = this.chain
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true })
        await appendFile(this.file, text)
      })
      .catch((e) => {
        this.failed ??= e as Error
      })
  }

  /** Waits for every write so far; throws if one failed. */
  async flush() {
    await this.chain
    if (this.failed) throw this.failed
  }
}
