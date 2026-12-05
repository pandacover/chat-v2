// Skills (shared/skills.ts, services/skillsDb.ts, agent/skills.ts): matching a task to recorded
// skills, what chat.db keeps, the recording transcript the draft is made from, reading the draft
// back, and the bots' find_skill / use_skill tools.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanDraft, matchSkills, type Skill } from '../src/shared/skills'
import { stepLine } from '../src/shared/steps'
import { makeDb } from '../src/main/services/Db'
import { parseDraft, recordingTranscript, skillsHint, skillsModule } from '../src/main/agent/skills'
import { inProcess } from '../src/main/agent/module'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    // Windows may hold the WAL files a moment after close.
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})
const freshDb = () => {
  const dir = mkdtempSync(join(tmpdir(), 'tomo-skills-'))
  dirs.push(dir)
  return makeDb(join(dir, 'chat.db'))
}

const skill = (name: string, when: string, extra: Partial<Skill> = {}): Skill => ({
  id: name,
  name,
  when,
  steps: '1. Do it',
  botId: null,
  sourceSessionId: null,
  uses: 0,
  lastUsedAt: null,
  createdAt: 0,
  updatedAt: 0,
  ...extra
})

describe('matchSkills', () => {
  const skills = [
    skill('Book a meeting room', 'When I ask to reserve a room in the office calendar'),
    skill('File an expense report', 'Submitting receipts in Expensify'),
    skill('Weekly status email', 'Writing the Friday update to the team')
  ]
  test('finds the skill a task shares words with, best first', () => {
    expect(matchSkills(skills, 'can you book the big meeting room for tomorrow').map((s) => s.name)).toEqual(['Book a meeting room'])
    expect(matchSkills(skills, 'file my expense receipts from the trip').map((s) => s.name)).toEqual(['File an expense report'])
  })
  test('nothing for an unrelated task, or a task sharing one word', () => {
    expect(matchSkills(skills, "what's the weather like")).toEqual([])
    expect(matchSkills(skills, 'a room with a view')).toEqual([])
  })
})

describe('cleanDraft', () => {
  test('tidies and needs a name and steps', () => {
    expect(cleanDraft({ name: '  Book  a room ', when: ' x ', steps: '1. a\r\n2. b ', botId: null, sourceSessionId: null })).toEqual({
      name: 'Book a room',
      when: 'x',
      steps: '1. a\n2. b',
      botId: null,
      sourceSessionId: null
    })
    expect(cleanDraft({ name: ' ', when: '', steps: '1. a', botId: null, sourceSessionId: null })).toBeNull()
    expect(cleanDraft({ name: 'a', when: '', steps: '  ', botId: null, sourceSessionId: null })).toBeNull()
  })
})

describe('skills in chat.db', () => {
  test('saved, edited, listed for a bot, counted, deleted; a bot’s go with it', () => {
    const db = freshDb()
    const primary = db.primaryBot()
    const other = db.createBot({ name: 'Researcher' })
    const all = db.saveSkill({ name: 'Everyone', when: 'w', steps: 's', botId: null, sourceSessionId: 'gone' }, 1)!
    const mine = db.saveSkill({ name: 'Researcher only', when: '', steps: 's', botId: other.id, sourceSessionId: null }, 2)!
    // A chat that no longer exists isn't kept as the source.
    expect(all.sourceSessionId).toBeNull()
    expect(db.listSkills(primary.id).map((s) => s.name)).toEqual(['Everyone'])
    expect(new Set(db.listSkills(other.id).map((s) => s.name))).toEqual(new Set(['Everyone', 'Researcher only']))

    db.markSkillUsed(mine.id, 5)
    expect(db.getSkill(mine.id)).toMatchObject({ uses: 1, lastUsedAt: 5 })
    expect(db.listSkills()[0]!.id).toBe(mine.id)

    expect(db.saveSkill({ id: all.id, name: 'Everyone, edited', when: 'w2', steps: 's2', botId: null, sourceSessionId: null }, 9)).toMatchObject({ name: 'Everyone, edited', steps: 's2', updatedAt: 9 })
    expect(db.saveSkill({ id: 'missing', name: 'x', when: '', steps: 's', botId: null, sourceSessionId: null })).toBeUndefined()

    db.deleteBot(other.id)
    expect(db.listSkills().map((s) => s.name)).toEqual(['Everyone, edited'])
    expect(db.deleteSkill(all.id)).toBe(true)
    expect(db.listSkills()).toEqual([])
    db.close()
  })
})

describe('drafting', () => {
  test('the transcript names who spoke and turns step lines into actions', () => {
    const t = recordingTranscript([
      { role: 'user', content: 'Book room 4 for 3pm' },
      {
        role: 'assistant',
        content: ['Opening the calendar.', stepLine({ tool: 'navigate', label: 'Opened calendar.example.com', ok: true }), stepLine({ tool: 'click', label: 'Clicked “Rooms”', ok: false, detail: 'not found' })].join('\n')
      }
    ])
    expect(t).toBe('[User]\nBook room 4 for 3pm\n\n[Assistant]\nOpening the calendar.\n- did: Opened calendar.example.com\n- did: Clicked “Rooms” · not found (failed)')
  })
  test('the reply is read as a draft, or refused', () => {
    expect(parseDraft('Here: {"name":"Book a room","when":"w","steps":"1. a"}', { botId: 'b', sourceSessionId: 's' })).toEqual({
      name: 'Book a room',
      when: 'w',
      steps: '1. a',
      botId: 'b',
      sourceSessionId: 's'
    })
    expect(parseDraft('no json', { botId: null, sourceSessionId: null })).toBeNull()
    expect(parseDraft('{"name": 3}', { botId: null, sourceSessionId: null })).toBeNull()
  })
  test('the turn hint lists what fits, or nothing', () => {
    expect(skillsHint([])).toBe('')
    expect(skillsHint([skill('Book a meeting room', 'rooms')])).toContain('- Book a meeting room: rooms')
  })
})

describe('the bots’ tools', () => {
  const tools = async (skills: Skill[]) => {
    const used: string[] = []
    const steps: string[] = []
    const mod = skillsModule({ list: async () => skills, used: async (id) => void used.push(id) })({
      sessionId: 's',
      messageId: 'm',
      step: async (s) => void steps.push(s.label),
      attach: async () => {},
      signal: new AbortController().signal
    })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await inProcess(mod).connect(a)
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(b)
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
    return { call, used, steps }
  }
  test('find_skill matches words; use_skill returns the steps and counts the use', async () => {
    const t = await tools([skill('Book a meeting room', 'Reserving a room in the calendar', { steps: '1. Open the calendar' })])
    expect((await t.call('find_skill', { query: 'book a room' })).content[0]!.text).toContain('Book a meeting room')
    const used = await t.call('use_skill', { name: 'book a meeting room' })
    expect(used.content[0]!.text).toContain('1. Open the calendar')
    expect(t.used).toEqual(['Book a meeting room'])
    expect(t.steps).toEqual(['Following the skill “Book a meeting room”'])
    expect((await t.call('use_skill', { name: 'Nope' })).isError).toBe(true)
  })
})
