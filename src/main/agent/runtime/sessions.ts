// Sessions on disk: one `<id>.jsonl` per session, one entry per line. Each entry holds the
// Responses API items it added to the conversation (the user's message, a model call's output, tool
// results) and points at the entry before it, so a session is a tree: resuming at an entry reads its
// chain back to the start, and a fork copies that chain into a new file. An entry's uuid is the
// uuid of the message the query emitted for it, which the app keeps as its checkpoint.
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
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

const parseEntries = (text: string, out: Entry[]) => {
  for (const line of text.split('\n')) {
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

/**
 * Sessions read lately, by file: their entries and how many bytes of the file they came from.
 * A session's file only grows (entries are appended), and every turn of a chat resumes it, so
 * a turn reads only what was appended since, not the whole conversation again: in a long chat
 * with tool output that was megabytes parsed per message. A file that shrank or changed in
 * another way is read whole.
 */
const recent = new Map<string, { size: number; mtimeMs: number; ino: number; entries: Entry[] }>()
const RECENT_FILES = 16

export const readEntries = (file: string): Entry[] => {
  let st: { size: number; mtimeMs: number; ino: number }
  try {
    st = statSync(file)
  } catch {
    recent.delete(file)
    return []
  }
  const known = recent.get(file)
  recent.delete(file)
  let entries: Entry[]
  if (known && known.ino === st.ino && known.size === st.size && known.mtimeMs === st.mtimeMs) entries = known.entries
  else if (known && known.ino === st.ino && st.size > known.size) {
    // Only up to the last complete line: one still being written is read next time.
    const tail = readFrom(file, known.size, st.size)
    const end = tail.lastIndexOf(0x0a) + 1
    entries = parseEntries(tail.subarray(0, end).toString('utf8'), known.entries.slice())
    st = { ...st, size: known.size + end }
  } else {
    const all = readFileSync(file)
    const end = all.lastIndexOf(0x0a) + 1
    // A last line with no newline (cut off by a crash) still counts if it parses, as before.
    entries = parseEntries(all.toString('utf8'), [])
    if (end < all.length) return entries
    st = { ...st, size: end }
  }
  recent.set(file, { ...st, entries })
  if (recent.size > RECENT_FILES) recent.delete(recent.keys().next().value!)
  return entries.slice()
}

const readFrom = (file: string, from: number, to: number) => {
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(to - from)
    let read = 0
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, from + read)
      if (n === 0) break
      read += n
    }
    return buf.subarray(0, read)
  } finally {
    closeSync(fd)
  }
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
