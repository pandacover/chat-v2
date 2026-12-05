// Skills in chat.db (shared/skills.ts, agent/skills.ts): a way of doing a task, recorded from a chat
// and saved by the user. A skill for one bot goes with that bot (on delete cascade); one for every
// bot has no bot. Only the user writes them (Settings › Skills, the review after recording); bots
// read them, and each use is counted.
import { randomUUID } from 'node:crypto'
import type { Sql } from './sql'
import type { Skill, SkillDraft } from '@shared/skills'

export const SKILLS_MIGRATION = `create table skills (
    id text primary key,
    name text not null,
    when_to_use text not null default '',
    steps text not null,
    bot_id text references bots(id) on delete cascade,
    source_session_id text references sessions(id) on delete set null,
    uses integer not null default 0,
    last_used_at integer,
    created_at integer not null,
    updated_at integer not null
  );
  create index skills_bot on skills(bot_id);`

interface SkillRow {
  id: string
  name: string
  when_to_use: string
  steps: string
  bot_id: string | null
  source_session_id: string | null
  uses: number
  last_used_at: number | null
  created_at: number
  updated_at: number
}

const toSkill = (r: SkillRow): Skill => ({
  id: r.id,
  name: r.name,
  when: r.when_to_use,
  steps: r.steps,
  botId: r.bot_id,
  sourceSessionId: r.source_session_id,
  uses: r.uses,
  lastUsedAt: r.last_used_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at
})

export const makeSkillsDb = ({ all, one, run }: Pick<Sql, 'all' | 'one' | 'run'>) => {
  const getSkill = (id: string) => {
    const r = one<SkillRow>('select * from skills where id = ?', id)
    return r ? toSkill(r) : undefined
  }
  return {
    /** Every skill, or (with `botId`) the ones that bot may use: its own and those for every bot. Most used first. */
    listSkills: (botId?: string): Skill[] =>
      (botId === undefined
        ? all<SkillRow>('select * from skills order by uses desc, updated_at desc')
        : all<SkillRow>('select * from skills where bot_id is null or bot_id = ? order by uses desc, updated_at desc', botId)
      ).map(toSkill),
    getSkill,
    /** A new skill, or the one with the draft's id changed. Undefined when that one is gone. */
    saveSkill: (d: SkillDraft, now = Date.now()): Skill | undefined => {
      if (d.id) {
        const changed = run(
          'update skills set name = ?, when_to_use = ?, steps = ?, bot_id = ?, updated_at = ? where id = ?',
          d.name,
          d.when,
          d.steps,
          d.botId,
          now,
          d.id
        )
        return Number(changed.changes) > 0 ? getSkill(d.id) : undefined
      }
      const id = randomUUID()
      // The chat it came from may be gone already.
      const source = d.sourceSessionId && one('select 1 from sessions where id = ?', d.sourceSessionId) ? d.sourceSessionId : null
      run(
        'insert into skills (id, name, when_to_use, steps, bot_id, source_session_id, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        d.name,
        d.when,
        d.steps,
        d.botId,
        source,
        now,
        now
      )
      return getSkill(id)
    },
    deleteSkill: (id: string) => Number(run('delete from skills where id = ?', id).changes) > 0,
    /** A bot followed it. */
    markSkillUsed: (id: string, now = Date.now()) => void run('update skills set uses = uses + 1, last_used_at = ? where id = ?', now, id)
  }
}
