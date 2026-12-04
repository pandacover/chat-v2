// The SQLite part of the benchmark (run.mjs), on the app's own database code. Prints one JSON line.
//   bun scripts/bench/sqlite.ts
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeDb } from '../../src/main/services/Db'

const CHATS = 50
const TURNS = 40
const LINES = 20

const dir = mkdtempSync(join(tmpdir(), 'tomo-bench-sqlite-'))
const db = makeDb(join(dir, 'chat.db'))
const time = (f: () => void) => {
  const t0 = performance.now()
  f()
  return performance.now() - t0
}
const round = (x: number) => Math.round(x * 100) / 100

const sessions: ReturnType<typeof db.createSession>[] = []
const lastReply: string[] = []
// A chat per iteration: a user message, then a reply streamed line by line, as Chat writes them.
const write = time(() => {
  for (let c = 0; c < CHATS; c++) {
    const s = db.createSession({ title: `Chat ${c}`, model: null, systemPrompt: null, forkedFromSessionId: null })
    sessions.push(s)
    let parent = s.rootId
    for (let t = 0; t < TURNS; t++) {
      const u = db.insertMessage({ sessionId: s.id, parentId: parent, role: 'user', content: `Question ${t} in chat ${c}`, status: 'complete' })
      const a = db.insertMessage({ sessionId: s.id, parentId: u.id, role: 'assistant', content: '', status: 'streaming' })
      for (let l = 0; l < LINES; l++) db.appendLine(a.id, `Line ${l} of the answer to question ${t}, with some words to make it a realistic length.`)
      db.setStatus(a.id, 'complete')
      parent = a.id
    }
    lastReply.push(parent)
  }
})
const messages = CHATS * TURNS * 2
const lines = CHATS * TURNS * LINES

const loadPath = time(() => {
  for (const s of sessions) db.activePath(db.getSession(s.id)!)
})
const loadLineage = time(() => {
  for (const id of lastReply) db.lineage(id)
})
const list = time(() => {
  for (let i = 0; i < 20; i++) db.listSessions()
})
db.close()
rmSync(dir, { recursive: true, force: true })

console.log(
  JSON.stringify({
    ok: true,
    chats: CHATS,
    messages,
    lines,
    writeMs: round(write),
    perMessageWriteUs: round((write * 1000) / messages),
    perLineWriteUs: round((write * 1000) / lines),
    loadChatPathMs: round(loadPath / CHATS),
    loadLineageMs: round(loadLineage / CHATS),
    listChatsMs: round(list / 20)
  })
)
