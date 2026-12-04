import { randomUUID } from 'node:crypto'
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import { Context, Effect, Layer } from 'effect'
import type {
  Attachment,
  AttachmentKind,
  Message,
  MessageStatus,
  PathNode,
  Post,
  Role,
  AudioAnalysis,
  ListedSession,
  Session,
  Usage,
  VideoInfo
} from '@shared/types'
import type { ComputerMode } from '@shared/computer'
import { DbError, NotFound, errorMessage } from '../errors'
import { BOTS_AND_JOBS_MIGRATION, BOT_MODULES_MIGRATION, type NewMessage, WORKERS_MIGRATION, makeJobsDb } from './jobsDb'
import { PROGRESS_NOTES_MIGRATION, stuckStore } from './stuckStore'
import { MEMORY_RECORDS_MIGRATION, makeMemoryStore } from './memoryStore'
import { usageRows } from '../usage/rows'
import { RECONCILER_MIGRATION, makeReconcilerDb } from './reconcilerDb'
import { SCHEDULES_MIGRATION, makeSchedulesDb } from './schedulesDb'

export { MEMORY_LIMIT, type MemoryChange } from './memoryStore'

export const MIGRATIONS: string[] = [
  `create table sessions (
    id text primary key,
    title text not null,
    model text,
    system_prompt text,
    root_id text not null,
    forked_from_session_id text,
    created_at integer not null,
    updated_at integer not null
  );
  create table messages (
    seq integer primary key autoincrement,
    id text not null unique,
    session_id text not null references sessions(id) on delete cascade,
    parent_id text,
    active_child_id text,
    role text not null,
    content text not null default '',
    status text not null,
    line_count integer not null default 0,
    model text,
    error text,
    created_at integer not null
  );
  create index messages_session on messages(session_id);
  create index messages_parent on messages(parent_id);
  create table attachments (
    id text primary key,
    message_id text references messages(id) on delete cascade,
    name text not null,
    mime text not null,
    size integer not null,
    kind text not null,
    path text not null,
    created_at integer not null
  );
  create index attachments_message on attachments(message_id);`,
  // Set when a reply stopped mid-line: its last line is partial and a continuation must join it.
  `alter table messages add column tail_partial integer not null default 0;`,
  // Per-chat switch that gives the model browser tools.
  `alter table sessions add column browser_enabled integer not null default 0;`,
  // Token and credit totals per reply, as JSON.
  `alter table messages add column usage text;`,
  // Tempo/beat analysis of audio uploads, as JSON.
  `alter table attachments add column analysis text;`,
  // Hand edits to a mood board, per version (the message that wrote it) and board identifier.
  `create table boards (
    message_id text not null references messages(id) on delete cascade,
    identifier text not null,
    data text not null,
    updated_at integer not null,
    primary key (message_id, identifier)
  );`,
  // Pinned chats sit above the rest of the sidebar, in the order they were pinned.
  `alter table sessions add column pinned_at integer;`,
  // Memory: facts about the user, versioned without git. Every change is a revision; a fact
  // lives from the revision that added it until the one that removed it, so any earlier
  // profile can be read back (and restored as a new revision). Rows are never rewritten.
  `create table memory_revisions (
    rev integer primary key autoincrement,
    kind text not null,
    session_id text,
    note text,
    created_at integer not null
  );
  create table memory_facts (
    id integer primary key autoincrement,
    fact text not null,
    added_rev integer not null,
    removed_rev integer,
    created_at integer not null
  );
  create index memory_facts_added on memory_facts(added_rev);
  create index memory_facts_removed on memory_facts(removed_rev);
  alter table sessions add column memory_rev integer;`,
  // Per-chat switch that lets the model see the screen and use the mouse and keyboard.
  `alter table sessions add column computer_enabled integer not null default 0;`,
  // A reply's lines while it streams, a row each, folded into messages.content when it stops.
  // Appending to content itself rewrote the whole reply (and its overflow pages) on every line.
  `create table message_lines (
    message_id text not null references messages(id) on delete cascade,
    idx integer not null,
    text text not null,
    primary key (message_id, idx)
  ) without rowid;`,
  // Mood boards are gone: they drew their sketches with image models, which the chat models have none of.
  `drop table boards;`,
  // Where each reply is in the agent's sessions (see agent/history.ts): the session it wrote to,
  // the last entry it wrote there, and the agent runtime's running total for the session after it.
  `alter table messages add column agent_session text;
  alter table messages add column agent_uuid text;
  alter table messages add column agent_cost real;
  create index messages_agent_session on messages(agent_session);`,
  // What a computer chat's last message was read as: 'do' (operate the computer) or 'teach' (show me how).
  `alter table sessions add column computer_mode text not null default 'do';`,
  // Long-running replies (agent/watch.ts): the progress notes written at checkpoints, per chat,
  // and every pause for being stuck, with whether the user resumed it, to tune the thresholds by.
  `create table progress_notes (
    id integer primary key autoincrement,
    session_id text not null references sessions(id) on delete cascade,
    message_id text not null,
    step integer not null,
    done text not null,
    left_to_do text not null,
    closer text not null,
    verdict text not null,
    confidence real not null,
    created_at integer not null
  );
  create index progress_notes_session on progress_notes(session_id);
  create table stuck_pauses (
    id integer primary key autoincrement,
    session_id text not null references sessions(id) on delete cascade,
    message_id text not null,
    signal text not null,
    step integer not null,
    reason text not null,
    created_at integer not null,
    resumed_at integer
  );
  create index stuck_pauses_message on stuck_pauses(message_id);`,
  // Memory records replace memory_facts: stable ids, versions with sources, purge, full-text search.
  MEMORY_RECORDS_MIGRATION,
  // Usage (src/main/usage): each run of a reply with its API-equivalent cost and when it ran, and
  // readings of the plan's usage windows, from which a chat's (later, a job's) share is estimated;
  // and replies paused at a limit, which continue by themselves at resume_at. Runs keep no link to
  // their chat, so deleting it leaves the dollars spent in the totals. Earlier replies' costs are
  // carried over, timed when they started.
  `create table usage_runs (
    id integer primary key autoincrement,
    session_id text not null,
    message_id text,
    auth text,
    model text,
    started_at integer not null,
    ended_at integer not null,
    cost real not null default 0
  );
  create index usage_runs_ended on usage_runs(ended_at);
  create table usage_samples (
    id integer primary key autoincrement,
    win text not null,
    percent real not null,
    resets_at integer,
    at integer not null,
    source text not null
  );
  create index usage_samples_win on usage_samples(win, at);
  create table usage_pauses (
    message_id text primary key references messages(id) on delete cascade,
    session_id text not null,
    win text,
    resets_at integer,
    resume_at integer not null,
    created_at integer not null
  );
  insert into usage_runs (session_id, message_id, model, started_at, ended_at, cost)
    select session_id, id, model, created_at, created_at, coalesce(json_extract(usage, '$.cost'), 0)
      from messages where role = 'assistant' and usage is not null and json_valid(usage);`,
  // Bots and jobs (see jobsDb.ts): every chat becomes a finished job owned by the primary bot.
  BOTS_AND_JOBS_MIGRATION,
  // The daily reconciler's runs and the jobs it has read (see reconcilerDb.ts).
  RECONCILER_MIGRATION,
  // Rules (agent/rules.ts): the computer and browser switches of each chat become the primary bot's modules.
  BOT_MODULES_MIGRATION,
  // Checkpoints' progress notes become job notes (stuckStore.ts): progress_notes moves into them and goes.
  PROGRESS_NOTES_MIGRATION,
  // Workers (services/Team.ts): bots' posts in a job's shared thread, and each bot's own threads.
  WORKERS_MIGRATION,
  // Unread threads in the sidebar: when the user last opened each thread, and when a reply last
  // ended or a bot reported back in it. Every thread there already starts as read.
  `alter table sessions add column read_at integer;
  alter table sessions add column activity_at integer;
  update sessions set read_at = cast(strftime('%s', 'now') as integer) * 1000;`,
  // Videos: their length and size (JSON), and the transcript once one was made (kept, as it costs a
  // call to make). And the user's words letting Tomo approve for them on a job (Chat.ts's deputy).
  `alter table attachments add column video text;
  alter table attachments add column transcript text;
  alter table jobs add column approves_for_user text;`,
  // Schedules (services/Scheduler.ts): bots' own future work, and a row per run.
  SCHEDULES_MIGRATION
]

interface SessionRow {
  id: string
  title: string
  model: string | null
  system_prompt: string | null
  root_id: string
  forked_from_session_id: string | null
  computer_mode: string
  pinned_at: number | null
  created_at: number
  updated_at: number
  bot_id: string | null
  job_id: string | null
  kind: string
  read_at: number | null
  activity_at: number | null
}

/** A session row with where its thread stands (listSessions). */
interface ListedRow extends SessionRow {
  streaming: number
  last_reply: string | null
  limit_paused: number
}

interface MessageRow {
  id: string
  session_id: string
  parent_id: string | null
  active_child_id: string | null
  role: string
  content: string
  status: string
  line_count: number
  model: string | null
  error: string | null
  usage: string | null
  created_at: number
  author_bot_id: string | null
  post_kind: string | null
  post_to: string | null
  post_state: string | null
}

interface AttachmentRow {
  id: string
  message_id: string | null
  name: string
  mime: string
  size: number
  kind: string
  path: string
  created_at: number
  analysis: string | null
  video: string | null
}

export interface StoredAttachment extends Attachment {
  path: string
}

/** A message as an exported log has it (logExport.ts): where it ran in the agent runtime, and its files on disk. */
export interface LoggedMessage extends Message {
  /** The agent session the reply ran in, and the last entry it wrote there. */
  agentSession: string | null
  agentUuid: string | null
  /** The conversation the user sent it to, when that isn't this thread (the primary's). */
  viaSessionId: string | null
  files: StoredAttachment[]
}

const toSession = (r: SessionRow): Session => ({
  id: r.id,
  title: r.title,
  model: r.model,
  systemPrompt: r.system_prompt,
  rootId: r.root_id,
  forkedFromSessionId: r.forked_from_session_id,
  computerMode: r.computer_mode === 'teach' ? 'teach' : 'do',
  pinnedAt: r.pinned_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  botId: r.bot_id,
  jobId: r.job_id,
  kind: r.kind === 'primary' || r.kind === 'worker' ? r.kind : 'shared'
})

const toListed = (r: ListedRow): ListedSession => ({
  ...toSession(r),
  state: {
    readAt: r.read_at,
    activityAt: r.activity_at,
    streaming: r.streaming === 1,
    lastReply: (r.last_reply as MessageStatus | null) ?? null,
    limitPaused: r.limit_paused === 1
  }
})

/** How a reply ending makes its thread unread: an interrupted one (the app quit) doesn't. */
const ENDED: ReadonlySet<MessageStatus> = new Set(['complete', 'stopped', 'paused', 'error'])

/**
 * Sets a thread's news time (bind: now). Always after its last read, even within the same
 * millisecond, so news that comes after the user opened the thread is never taken as seen.
 */
const NEWS_AT = 'activity_at = max(?, coalesce(read_at, 0) + 1)'

const toAttachment = (r: AttachmentRow): StoredAttachment => ({
  id: r.id,
  messageId: r.message_id,
  name: r.name,
  mime: r.mime,
  size: r.size,
  kind: r.kind as AttachmentKind,
  path: r.path,
  createdAt: r.created_at,
  analysis: parseJson<AudioAnalysis>(r.analysis),
  video: parseJson<VideoInfo>(r.video)
})

const publicAttachment = ({ path: _path, ...a }: StoredAttachment): Attachment => a

const parseJson = <T>(raw: string | null): T | null => {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

const parseUsageJson = (raw: string | null): Usage | null => {
  if (!raw) return null
  try {
    return JSON.parse(raw) as Usage
  } catch {
    return null
  }
}

export type { NewMessage }

const POST_KINDS = ['task', 'message', 'report', 'topic', 'rollover'] as const
const POST_STATES = ['held', 'declined', 'stopped', 'steered'] as const
const postOf = (r: MessageRow): Post | null => {
  const kind = POST_KINDS.find((k) => k === r.post_kind)
  return kind ? { kind, to: r.post_to, state: POST_STATES.find((s) => s === r.post_state) ?? null } : null
}

/** How long a write waits for another process's lock on chat.db before it fails. */
export const BUSY_TIMEOUT_MS = 3000

export const makeDb = (file: string) => {
  const db = new DatabaseSync(file)
  // A failed statement may already have ended the transaction (SQLite rolls back on some errors):
  // rolling back again would throw and hide the first error. Never leave one open either, or every
  // later `transaction` would join it and nothing would be committed again.
  const rollback = () => {
    if (!db.isTransaction) return
    try {
      db.exec('rollback')
    } catch {}
  }
  // secure_delete zeroes what is deleted, so memory purged (memoryStore.purgeRecord) leaves no copy in the file.
  db.exec('pragma journal_mode = wal; pragma foreign_keys = on; pragma synchronous = normal; pragma secure_delete = on;')
  // Another process on the same file (a second copy of the app, a test helper) makes a write wait at
  // most this long for its lock, rather than failing at once. Writes take the lock as they begin
  // (`begin immediate`), so two writers queue instead of each holding a read lock and waiting on the
  // other to upgrade, the one wait busy_timeout can't end.
  db.exec(`pragma busy_timeout = ${BUSY_TIMEOUT_MS}`)
  const version = (db.prepare('pragma user_version').get() as { user_version: number }).user_version
  MIGRATIONS.slice(version).forEach((sql, i) => {
    db.exec('begin immediate')
    try {
      db.exec(sql)
      db.exec(`pragma user_version = ${version + i + 1}`)
      db.exec('commit')
    } catch (e) {
      rollback()
      throw e
    }
  })

  // Statements are compiled once and reused: loading a chat runs a few per message, and a
  // streaming reply one per line.
  const statements = new Map<string, StatementSync>()
  const prepare = (sql: string) => {
    let statement = statements.get(sql)
    if (!statement) {
      // `in (?, ?, …)` lists make a new statement per length; don't keep those forever.
      if (statements.size >= 256) statements.clear()
      statements.set(sql, (statement = db.prepare(sql)))
    }
    return statement
  }
  const all = <T>(sql: string, ...params: SQLInputValue[]) => prepare(sql).all(...params) as unknown as T[]
  const one = <T>(sql: string, ...params: SQLInputValue[]) => prepare(sql).get(...params) as unknown as T | undefined
  /**
   * The visible conversation's ids by chat, kept from one read to the next: a send reads them
   * several times, and walking a long chat each time made every message slower than the one
   * before. A message added keeps them up to date (insertMessage); any other write that can
   * change the visible conversation, and a rolled-back transaction, forgets them all.
   */
  const pathCache = new Map<string, { rootId: string; ids: string[] }>()
  const MOVES_PATH = /active_child_id|parent_id|delete\s+from\s+(messages|sessions)/i
  const run = (sql: string, ...params: SQLInputValue[]) => {
    // A new row changes no conversation by itself (a message's parent is set to show it apart).
    if (MOVES_PATH.test(sql) && !/^\s*insert\s/i.test(sql)) pathCache.clear()
    return prepare(sql).run(...params)
  }

  // Re-entrant: nested calls join the outer transaction (SQLite has no nested BEGIN).
  const transaction = <A>(f: () => A): A => {
    if (db.isTransaction) return f()
    db.exec('begin immediate')
    try {
      const result = f()
      db.exec('commit')
      return result
    } catch (e) {
      rollback()
      pathCache.clear()
      throw e
    }
  }

  const attachmentsFor = (messageIds: readonly string[]): Map<string, StoredAttachment[]> => {
    const map = new Map<string, StoredAttachment[]>()
    if (messageIds.length === 0) return map
    const rows = all<AttachmentRow>(
      `select * from attachments where message_id in (${messageIds.map(() => '?').join(',')}) order by created_at`,
      ...messageIds
    )
    for (const row of rows) {
      const a = toAttachment(row)
      const list = map.get(row.message_id!) ?? []
      list.push(a)
      map.set(row.message_id!, list)
    }
    return map
  }

  /** Lines streamed into message_lines and not yet folded into content, by message. */
  const pendingLines = (ids: string[]): Map<string, string[]> => {
    const map = new Map<string, string[]>()
    if (ids.length === 0) return map
    const rows = all<{ message_id: string; text: string }>(
      'select message_id, text from message_lines where message_id in (select value from json_each(?)) order by message_id, idx',
      JSON.stringify(ids)
    )
    for (const row of rows) {
      const list = map.get(row.message_id) ?? []
      list.push(row.text)
      map.set(row.message_id, list)
    }
    return map
  }

  /** A reply's text: what is folded into the row, then the lines streamed since. */
  const joinLines = (r: { content: string; line_count: number }, lines: string[] | undefined) => {
    if (!lines?.length) return r.content
    // Lines in the row already (a continued reply); with none, its content is empty.
    const folded = r.line_count - lines.length
    return (folded > 0 ? [r.content, ...lines] : lines).join('\n')
  }

  /** Moves a reply's streamed lines into its content, once it stops streaming. */
  const foldLines = (messageId: string) => {
    const lines = pendingLines([messageId]).get(messageId)
    if (!lines) return
    const row = one<{ content: string; line_count: number }>('select content, line_count from messages where id = ?', messageId)
    if (row) run('update messages set content = ? where id = ?', joinLines(row, lines), messageId)
    run('delete from message_lines where message_id = ?', messageId)
  }

  const toMessages = (rows: MessageRow[]): Message[] => {
    const atts = attachmentsFor(rows.map((r) => r.id))
    const lines = pendingLines(rows.filter((r) => r.role === 'assistant').map((r) => r.id))
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      parentId: r.parent_id,
      activeChildId: r.active_child_id,
      role: r.role as Role,
      content: joinLines(r, lines.get(r.id)),
      status: r.status as MessageStatus,
      lineCount: r.line_count,
      model: r.model,
      error: r.error,
      createdAt: r.created_at,
      attachments: (atts.get(r.id) ?? []).map(publicAttachment),
      usage: parseUsageJson(r.usage),
      authorBotId: r.author_bot_id,
      post: postOf(r)
    }))
  }

  const getSession = (id: string): Session | undefined => {
    const row = one<SessionRow>('select * from sessions where id = ?', id)
    return row ? toSession(row) : undefined
  }

  const getMessage = (id: string): Message | undefined => {
    const row = one<MessageRow>('select * from messages where id = ?', id)
    return row ? toMessages([row])[0] : undefined
  }

  const insertMessage = (m: NewMessage): Message => {
    const id = randomUUID()
    const now = Date.now()
    run(
      `insert into messages (id, session_id, parent_id, role, content, status, line_count, model, created_at, author_bot_id, post_kind, post_to, post_state)
       values (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      id,
      m.sessionId,
      m.parentId,
      m.role,
      m.content,
      m.status,
      m.model ?? null,
      now,
      m.authorBotId ?? null,
      m.post?.kind ?? null,
      m.post?.to ?? null,
      m.post?.state ?? null
    )
    prepare('update messages set active_child_id = ? where id = ?').run(id, m.parentId)
    // The new message is now its parent's shown reply: when the parent is in the visible
    // conversation, that conversation now ends at the new message.
    const cached = pathCache.get(m.sessionId)
    if (cached && m.parentId) {
      const at = m.parentId === cached.rootId ? 0 : cached.ids.indexOf(m.parentId) + 1
      if (at > 0 || m.parentId === cached.rootId) cached.ids = [...cached.ids.slice(0, at), id]
    }
    run('update sessions set updated_at = ? where id = ?', now, m.sessionId)
    // A bot reporting back is news in the thread until the user opens it.
    if (m.post?.kind === 'report') run(`update sessions set ${NEWS_AT} where id = ?`, now, m.sessionId)
    return getMessage(id)!
  }

  const createSession = (input: {
    title: string
    model: string | null
    systemPrompt: string | null
    forkedFromSessionId: string | null
  }): Session =>
    transaction(() => {
      const id = randomUUID()
      const rootId = randomUUID()
      const now = Date.now()
      run(
        `insert into sessions (id, title, model, system_prompt, root_id, forked_from_session_id, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.title,
        input.model,
        input.systemPrompt,
        rootId,
        input.forkedFromSessionId,
        now,
        now
      )
      run(
        `insert into messages (id, session_id, parent_id, role, content, status, created_at)
         values (?, ?, null, 'root', '', 'complete', ?)`,
        rootId,
        id,
        now
      )
      return getSession(id)!
    })

  /**
   * The ids of the visible conversation, root excluded: `active_child_id` followed from the root,
   * in one recursive query over the primary key. Reading the chat's whole tree to walk it here
   * cost a row per message of the chat (every branch included) each time a message was sent.
   * Stops where the walk leaves the session or comes back to a message it has passed.
   */
  const activeIds = (session: Session): string[] => {
    const cached = pathCache.get(session.id)
    if (cached && cached.rootId === session.rootId) return cached.ids.slice()
    const ids = walkActive(session)
    pathCache.set(session.id, { rootId: session.rootId, ids })
    return ids.slice()
  }

  const walkActive = (session: Session): string[] => {
    const rows = all<{ id: string; n: number }>(
      `with recursive walk(id, n) as (
         select active_child_id, 1 from messages where id = ? and session_id = ? and active_child_id is not null
         union all
         select m.active_child_id, w.n + 1 from walk w join messages m on m.id = w.id
         where m.session_id = ? and m.active_child_id is not null and w.n < (select count(*) from messages where session_id = ?)
       )
       select w.id, w.n from walk w join messages m on m.id = w.id and m.session_id = ? order by w.n`,
      session.rootId,
      session.id,
      session.id,
      session.id,
      session.id
    )
    const ids: string[] = []
    const seen = new Set<string>()
    for (const [i, r] of rows.entries()) {
      if (r.n !== i + 1 || seen.has(r.id)) break
      seen.add(r.id)
      ids.push(r.id)
    }
    return ids
  }

  /** The newest message of the visible conversation, or the root when it is empty. */
  const activeLeaf = (session: Session): string => activeIds(session).at(-1) ?? session.rootId

  /** Path nodes for `ids` (consecutive messages of the visible conversation), with their siblings. */
  const pathNodes = (session: Session, ids: string[]): PathNode[] => {
    if (ids.length === 0) return []
    const rows = new Map(
      all<MessageRow>('select * from messages where id in (select value from json_each(?))', JSON.stringify(ids)).map((r) => [r.id, r])
    )
    const messages = toMessages(ids.flatMap((id) => rows.get(id) ?? []))
    const parents = [...new Set(messages.flatMap((m) => (m.parentId ? [m.parentId] : [])))]
    const children = new Map<string, string[]>()
    for (const c of all<{ id: string; parent_id: string }>(
      'select id, parent_id from messages where parent_id in (select value from json_each(?)) and session_id = ? order by seq',
      JSON.stringify(parents),
      session.id
    )) {
      const list = children.get(c.parent_id)
      if (list) list.push(c.id)
      else children.set(c.parent_id, [c.id])
    }
    return messages.map((message) => {
      const siblingIds = message.parentId ? (children.get(message.parentId) ?? [message.id]) : [message.id]
      return { message, siblingIds, siblingIndex: siblingIds.indexOf(message.id) }
    })
  }

  /** The visible conversation: follow `active_child_id` from the root, skipping the root itself. */
  const activePath = (session: Session): PathNode[] => pathNodes(session, activeIds(session))

  /** The last `count` messages of the visible conversation (all of it when shorter). */
  const activeTail = (session: Session, count: number): PathNode[] => pathNodes(session, activeIds(session).slice(-count))

  /** Root-to-node ancestry of a message (including the node, excluding the root), in one recursive query. */
  const lineage = (messageId: string): Message[] => {
    const rows = all<MessageRow & { n: number }>(
      `with recursive up(id, parent_id, role, n) as (
         select id, parent_id, role, 0 from messages where id = ?
         union all
         select m.id, m.parent_id, m.role, u.n + 1 from up u join messages m on m.id = u.parent_id
         where u.role != 'root' and u.n < 1000000
       )
       select m.*, u.n from up u join messages m on m.id = u.id where u.role != 'root' order by u.n desc`,
      messageId
    )
    return toMessages(rows)
  }

  /** Make `messageId` visible: point every ancestor's active child along its lineage. */
  const activate = (messageId: string) =>
    transaction(() => {
      let cursor = one<MessageRow>('select * from messages where id = ?', messageId)
      while (cursor?.parent_id) {
        run('update messages set active_child_id = ? where id = ?', cursor.id, cursor.parent_id)
        cursor = one<MessageRow>('select * from messages where id = ?', cursor.parent_id)
      }
    })

  const forkSession = (sessionId: string, messageId: string): Session =>
    transaction(() => {
      const source = getSession(sessionId)!
      const path = lineage(messageId)
      const fork = createSession({
        title: `${source.title} (fork)`,
        model: source.model,
        systemPrompt: source.systemPrompt,
        forkedFromSessionId: source.id
      })
      run('update sessions set computer_mode = ? where id = ?', source.computerMode, fork.id)
      let parentId = fork.rootId
      const stored = attachmentsFor(path.map((m) => m.id))
      for (const m of path) {
        const copy = insertMessage({
          sessionId: fork.id,
          parentId,
          role: m.role,
          content: m.content,
          status: m.status === 'streaming' ? 'interrupted' : m.status,
          model: m.model,
          authorBotId: m.authorBotId,
          post: m.post
        })
        run(
          `update messages set line_count = ?, error = ?, usage = ?,
             tail_partial = (select tail_partial from messages where id = ?) where id = ?`,
          m.lineCount,
          m.error,
          m.usage ? JSON.stringify(m.usage) : null,
          m.id,
          copy.id
        )
        for (const a of stored.get(m.id) ?? []) {
          run(
            `insert into attachments (id, message_id, name, mime, size, kind, path, created_at, analysis, video)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            randomUUID(),
            copy.id,
            a.name,
            a.mime,
            a.size,
            a.kind,
            a.path,
            a.createdAt,
            a.analysis ? JSON.stringify(a.analysis) : null,
            a.video ? JSON.stringify(a.video) : null
          )
        }
        parentId = copy.id
      }
      return getSession(fork.id)!
    })

  const memory = makeMemoryStore({ all, one, run, transaction, exec: (sql) => db.exec(sql) })

  /** Deletes a session; returns the attachment files and agent sessions nothing else refers to. */
  const deleteSession = (id: string): { files: string[]; agentSessions: string[] } =>
    transaction(() => {
      const paths = all<{ path: string }>(
        `select distinct a.path from attachments a join messages m on m.id = a.message_id where m.session_id = ?`,
        id
      ).map((r) => r.path)
      const agentSessions = all<{ s: string }>(
        'select distinct agent_session as s from messages where session_id = ? and agent_session is not null',
        id
      ).map((r) => r.s)
      run('delete from sessions where id = ?', id)
      return {
        files: paths.filter((p) => !one('select 1 from attachments where path = ?', p)),
        agentSessions: agentSessions.filter((s) => !one('select 1 from messages where agent_session = ?', s))
      }
    })

  const jobs = makeJobsDb({ all, one, run, transaction, getSession, createSession, forkSession, deleteSession, activePath, activeLeaf, activeIds, pathNodes, insertMessage, getMessage })

  return {
    ...jobs,
    /** Threads, each with where it stands; the primary's conversation is primarySession(). */
    listSessions: (): ListedSession[] =>
      all<ListedRow>(
        `select s.*,
           exists (select 1 from messages m where m.session_id = s.id and m.status = 'streaming') as streaming,
           (select m.status from messages m where m.session_id = s.id and m.role = 'assistant' and m.post_kind is null
              order by m.seq desc limit 1) as last_reply,
           exists (select 1 from usage_pauses p where p.session_id = s.id) as limit_paused
         from sessions s where s.kind != 'primary' order by s.updated_at desc`
      ).map(toListed),
    /** The user opened a thread, or saw a reply end in it. */
    markRead: (id: string) => {
      // Never before news already there, even news from this same millisecond.
      run('update sessions set read_at = max(?, coalesce(activity_at, 0)) where id = ?', Date.now(), id)
    },
    /**
     * Deletes chats that never got a message (left over from when "New chat" saved a row
     * straight away), and jobs left with no thread. Returns how many chats went.
     */
    pruneEmptySessions: (): number =>
      transaction(() => {
        // The primary's conversation holds no messages of its own (its turns are in job threads).
        const gone = Number(
          run(
            `delete from sessions where kind != 'primary' and not exists (
               select 1 from messages m where m.session_id = sessions.id and m.role != 'root')`
          ).changes
        )
        jobs.pruneOrphanJobs()
        return gone
      }),
    getSession,
    createSession,
    updateSession: (
      id: string,
      patch: {
        title?: string
        model?: string | null
        systemPrompt?: string | null
        computerMode?: ComputerMode
        pinned?: boolean
      }
    ) => {
      // Neither pinning nor unpinning touches updated_at, so the chat keeps its date group.
      if (patch.pinned === true) run('update sessions set pinned_at = coalesce(pinned_at, ?) where id = ?', Date.now(), id)
      if (patch.pinned === false) run('update sessions set pinned_at = null where id = ?', id)
      if (patch.computerMode !== undefined) run('update sessions set computer_mode = ? where id = ?', patch.computerMode, id)
      if (patch.title !== undefined) run('update sessions set title = ? where id = ?', patch.title, id)
      if (patch.model !== undefined) run('update sessions set model = ? where id = ?', patch.model, id)
      if (patch.systemPrompt !== undefined)
        run('update sessions set system_prompt = ? where id = ?', patch.systemPrompt, id)
    },
    /** Sets the title only while it is still `expected`, so a rename in the meantime wins. */
    retitle: (id: string, expected: string, title: string): boolean =>
      Number(run('update sessions set title = ? where id = ? and title = ?', title, id, expected).changes) > 0,
    deleteSession,
    forkSession,
    /** Every message of a thread, every branch, oldest first, as an exported log has them. */
    threadLog: (sessionId: string): LoggedMessage[] => {
      const rows = all<MessageRow & { agent_session: string | null; agent_uuid: string | null; via_session_id: string | null }>(
        `select * from messages where session_id = ? and role != 'root' order by seq`,
        sessionId
      )
      const files = attachmentsFor(rows.map((r) => r.id))
      const messages = toMessages(rows)
      return rows.map((r, i) => ({
        ...messages[i]!,
        agentSession: r.agent_session,
        agentUuid: r.agent_uuid,
        viaSessionId: r.via_session_id,
        files: files.get(r.id) ?? []
      }))
    },
    /** A job's threads: its shared ones first, then the bots' own, each in the order they were made. */
    jobThreads: (jobId: string): Session[] =>
      all<SessionRow>(`select * from sessions where job_id = ? order by kind != 'shared', created_at, rowid`, jobId).map(toSession),
    streamingIds: (sessionId: string): string[] =>
      all<{ id: string }>(`select id from messages where session_id = ? and status = 'streaming'`, sessionId).map(
        (r) => r.id
      ),
    getMessage,
    /**
     * A reply's lines from `fromIndex` on, and its status. A window catching up on a streaming
     * reply asks this after every reply ends; reading only the lines it lacks, rather than the
     * whole reply joined and split again, keeps that small however long the reply is.
     */
    linesSince: (messageId: string, fromIndex: number): { lines: string[]; status: MessageStatus } | undefined => {
      const row = one<{ content: string; line_count: number; status: string }>(
        'select content, line_count, status from messages where id = ?',
        messageId
      )
      if (!row) return undefined
      const status = row.status as MessageStatus
      const from = Math.max(0, fromIndex)
      if (row.line_count === 0 || from >= row.line_count) return { lines: [], status }
      const pending = all<{ idx: number; text: string }>(
        'select idx, text from message_lines where message_id = ? and idx >= ? order by idx',
        messageId,
        from
      )
      // Every line asked for is still in message_lines (the usual case while it streams).
      if (pending.length === row.line_count - from && (pending[0]?.idx ?? from) === from) return { lines: pending.map((l) => l.text), status }
      // Some are folded into content already: read the reply whole.
      const streamed = pendingLines([messageId]).get(messageId)
      return { lines: joinLines(row, streamed).split('\n').slice(from), status }
    },
    insertMessage: (m: NewMessage) => transaction(() => insertMessage(m)),
    activePath,
    activeLeaf,
    activeTail,
    lineage,
    activate,
    /** Durable append of one complete line; returns the line's index. */
    appendLine: (messageId: string, text: string): number =>
      transaction(() => {
        const row = one<{ line_count: number }>('update messages set line_count = line_count + 1 where id = ? returning line_count', messageId)
        if (!row) return 0
        run('insert into message_lines (message_id, idx, text) values (?, ?, ?)', messageId, row.line_count - 1, text)
        return row.line_count - 1
      }),
    /** How many lines a message has stored. */
    lineCount: (messageId: string): number => one<{ line_count: number }>('select line_count from messages where id = ?', messageId)?.line_count ?? 0,
    setStatus: (messageId: string, status: MessageStatus, error: string | null = null, tailPartial = false) =>
      transaction(() => {
        if (status !== 'streaming') foldLines(messageId)
        run(
          'update messages set status = ?, error = ?, tail_partial = ? where id = ?',
          status,
          error,
          tailPartial ? 1 : 0,
          messageId
        )
        // A reply that ended is news in its thread until the user sees it.
        if (ENDED.has(status))
          run(`update sessions set ${NEWS_AT} where id = (select session_id from messages where id = ? and role = 'assistant')`, Date.now(), messageId)
      }),
    setUsage: (messageId: string, usage: Usage) => {
      run('update messages set usage = ? where id = ?', JSON.stringify(usage), messageId)
    },
    setModel: (messageId: string, model: string) => {
      run('update messages set model = ? where id = ?', model, messageId)
    },
    /** Where a reply is in the agent's sessions, or null for a reply that never ran there. */
    agentPoint: (messageId: string): { session: string; uuid: string | null } | null => {
      const row = one<{ agent_session: string | null; agent_uuid: string | null }>('select agent_session, agent_uuid from messages where id = ?', messageId)
      return row?.agent_session ? { session: row.agent_session, uuid: row.agent_uuid } : null
    },
    /**
     * A reply starts writing to `session`. Its checkpoint stays only if it was already in that
     * session (a reply continued in place); in another one it means nothing.
     */
    claimAgentSession: (messageId: string, session: string) => {
      run(
        'update messages set agent_uuid = case when agent_session = ? then agent_uuid end, agent_session = ? where id = ?',
        session,
        session,
        messageId
      )
    },
    checkpoint: (messageId: string, uuid: string) => {
      run('update messages set agent_uuid = ? where id = ?', uuid, messageId)
    },
    setAgentCost: (messageId: string, cost: number) => {
      run('update messages set agent_cost = ? where id = ?', cost, messageId)
    },
    /** The reply that last started writing to a session. Chat forks copy no session, so it is always its own chat's. */
    agentTip: (session: string): string | null =>
      one<{ id: string }>('select id from messages where agent_session = ? order by seq desc limit 1', session)?.id ?? null,
    agentCost: (session: string): number =>
      one<{ cost: number | null }>('select max(agent_cost) as cost from messages where agent_session = ?', session)?.cost ?? 0,
    /**
     * Before continuing a reply that ended mid-line, takes the partial last line back
     * out of the row so the continuation can complete it. Returns that line, or null.
     */
    reopenTail: (messageId: string): string | null =>
      transaction(() => {
        foldLines(messageId)
        const row = one<{ content: string; line_count: number; tail_partial: number }>(
          'select content, line_count, tail_partial from messages where id = ?',
          messageId
        )
        if (!row || row.tail_partial !== 1 || row.line_count === 0) return null
        const lines = row.content.split('\n')
        const tail = lines.pop() ?? ''
        run(
          'update messages set content = ?, line_count = ?, tail_partial = 0 where id = ?',
          lines.join('\n'),
          row.line_count - 1,
          messageId
        )
        return tail
      }),
    /** Crash recovery: anything still `streaming` at startup was cut off. */
    markInterrupted: (): number =>
      transaction(() => {
        for (const { message_id } of all<{ message_id: string }>('select distinct message_id from message_lines')) foldLines(message_id)
        return Number(run(`update messages set status = 'interrupted' where status = 'streaming'`).changes)
      }),
    insertAttachment: (a: Omit<StoredAttachment, 'id' | 'messageId' | 'createdAt' | 'analysis' | 'video'> & { video?: VideoInfo | null }): StoredAttachment => {
      const id = randomUUID()
      const now = Date.now()
      const video = a.video ?? null
      run(
        `insert into attachments (id, message_id, name, mime, size, kind, path, created_at, video)
         values (?, null, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        a.name,
        a.mime,
        a.size,
        a.kind,
        a.path,
        now,
        video ? JSON.stringify(video) : null
      )
      return { ...a, id, messageId: null, createdAt: now, analysis: null, video }
    },
    getAttachment: (id: string): StoredAttachment | undefined => {
      const row = one<AttachmentRow>('select * from attachments where id = ?', id)
      return row ? toAttachment(row) : undefined
    },
    /** Pending uploads are bound to a message when it is sent. Edits copy rows so branches stay independent. */
    bindAttachments: (ids: readonly string[], messageId: string) =>
      transaction(() => {
        for (const id of ids) {
          const a = one<AttachmentRow>('select * from attachments where id = ?', id)
          if (!a) continue
          if (a.message_id === null) {
            run('update attachments set message_id = ? where id = ?', messageId, id)
          } else if (a.message_id !== messageId) {
            run(
              `insert into attachments (id, message_id, name, mime, size, kind, path, created_at, analysis, video)
               values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              randomUUID(),
              messageId,
              a.name,
              a.mime,
              a.size,
              a.kind,
              a.path,
              a.created_at,
              a.analysis,
              a.video
            )
          }
        }
      }),
    storedAttachmentsFor: (messageIds: readonly string[]) => attachmentsFor(messageIds),
    setAnalysis: (id: string, analysis: AudioAnalysis) => {
      run('update attachments set analysis = ? where id = ?', JSON.stringify(analysis), id)
    },
    /** The latest video called `name` sent in a chat (names are matched without case). */
    videoNamed: (sessionId: string, name: string): StoredAttachment | undefined => {
      const row = one<AttachmentRow>(
        `select a.* from attachments a join messages m on m.id = a.message_id
          where m.session_id = ? and a.kind = 'video' and lower(a.name) = lower(?) order by a.created_at desc limit 1`,
        sessionId,
        name
      )
      return row ? toAttachment(row) : undefined
    },
    /** A video's transcript, made before for this file (under any of its attachment rows). */
    transcriptOf: (path: string): string | null =>
      one<{ transcript: string }>('select transcript from attachments where path = ? and transcript is not null limit 1', path)?.transcript ?? null,
    setTranscript: (path: string, transcript: string) => {
      run('update attachments set transcript = ? where path = ?', transcript, path)
    },
    /** Removes a pending (unsent) attachment and reports whether its file is now unreferenced. */
    discardAttachment: (id: string): string | null => {
      const a = one<AttachmentRow>('select * from attachments where id = ? and message_id is null', id)
      if (!a) return null
      run('delete from attachments where id = ?', id)
      return one('select 1 from attachments where path = ?', a.path) ? null : a.path
    },
    /** Pending uploads older than the cutoff were abandoned; returns their unreferenced files. */
    pruneOrphanAttachments: (olderThan: number): string[] =>
      transaction(() => {
        const rows = all<AttachmentRow>(
          'select * from attachments where message_id is null and created_at < ?',
          olderThan
        )
        run('delete from attachments where message_id is null and created_at < ?', olderThan)
        return rows.map((r) => r.path).filter((p) => !one('select 1 from attachments where path = ?', p))
      }),
    ...memory,
    ...stuckStore(run, all, memory.writeCheckpointNote),
    ...usageRows({ all, one, run }),
    ...makeReconcilerDb({ all, one, run, transaction, getSession, activePath }),
    ...makeSchedulesDb({ all, one, run, transaction }),
    close: () => db.close()
  }
}

export type DbApi = ReturnType<typeof makeDb>

/**
 * Effect façade over the synchronous SQLite repository. `use` turns any thrown
 * error into a typed `DbError`; `require` turns a missing row into `NotFound`.
 */
export class Db extends Context.Service<
  Db,
  {
    readonly use: <A>(f: (db: DbApi) => A) => Effect.Effect<A, DbError>
    readonly require: <A>(what: string, f: (db: DbApi) => A | undefined) => Effect.Effect<A, DbError | NotFound>
  }
>()('chat-v2/Db') {
  static readonly layer = (file: string) =>
    Layer.effect(
      Db,
      Effect.acquireRelease(
        Effect.try({
          try: () => makeDb(file),
          catch: (cause) => new DbError({ message: `Could not open database: ${errorMessage(cause)}`, cause })
        }),
        (db) => Effect.sync(() => db.close())
      ).pipe(
        Effect.map((api) => {
          const use = <A>(f: (db: DbApi) => A) =>
            Effect.try({
              try: () => f(api),
              catch: (cause) => new DbError({ message: errorMessage(cause), cause })
            })
          return Db.of({
            use,
            require: (what, f) =>
              use(f).pipe(
                Effect.flatMap((a) =>
                  a === undefined ? Effect.fail(new NotFound({ message: `${what} not found` })) : Effect.succeed(a)
                )
              )
          })
        })
      )
    )
}
