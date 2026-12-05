// Skills: a way of doing a task, recorded from a chat and saved by the user, that bots follow when
// a similar task comes up. The user starts recording in a chat (the composer's Record button), the
// bot (or they) does the task, and on stop the main process drafts the skill from what was said and
// done there (the messages and their step lines); the user reviews and saves it. Only the user
// saves: a draft is made from tool output and web pages, and a saved skill returns in prompts.

export interface Skill {
  id: string
  /** Short and specific: "Book a meeting room", "File an expense report". */
  name: string
  /** When to use it: the kind of task it fits, in a sentence. */
  when: string
  /** The steps, as Markdown: numbered, with what to check and what varies each time. */
  steps: string
  /** The bot it is for, or null for every bot. */
  botId: string | null
  /** The chat it was recorded in (gone if that chat was deleted). */
  sourceSessionId: string | null
  uses: number
  lastUsedAt: number | null
  createdAt: number
  updatedAt: number
}

/** A skill being reviewed before it is saved (a new one has no id). */
export interface SkillDraft {
  id?: string
  name: string
  when: string
  steps: string
  botId: string | null
  sourceSessionId: string | null
}

export const SKILL_NAME_CHARS = 80
export const SKILL_WHEN_CHARS = 400
export const SKILL_STEPS_CHARS = 8000

/** A draft cut to the limits, with its text tidied; null when a part the skill needs is empty. */
export const cleanDraft = (d: SkillDraft): SkillDraft | null => {
  const name = d.name.replace(/\s+/g, ' ').trim().slice(0, SKILL_NAME_CHARS)
  const when = d.when.replace(/\s+/g, ' ').trim().slice(0, SKILL_WHEN_CHARS)
  const steps = d.steps.replace(/\r\n/g, '\n').trim().slice(0, SKILL_STEPS_CHARS)
  if (!name || !steps) return null
  return { ...(d.id ? { id: d.id } : {}), name, when, steps, botId: d.botId, sourceSessionId: d.sourceSessionId }
}

const STOP = new Set(
  'the and for with that this from into your you are was were have has had not but can will just then than them they their there what when where which who how why its about over also some more most such only own same very a an to of in on at by or as is it be do if me my we our us so up out'.split(' ')
)

/** The words of `s` worth matching on: lower case, three letters or more, common words left out. */
export const words = (s: string): Set<string> =>
  new Set((s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 3 && !STOP.has(w)).map((w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '') : w)))

/**
 * The skills that may fit `task`, best first: by the share of a skill's name and "when" words the
 * task uses (its name counts double). Only those sharing two words or more; at most `limit`.
 */
export const matchSkills = <S extends Pick<Skill, 'name' | 'when'>>(skills: readonly S[], task: string, limit = 3): S[] => {
  const asked = words(task)
  if (asked.size === 0) return []
  return skills
    .map((s) => {
      const name = [...words(s.name)]
      const when = [...words(s.when)].filter((w) => !name.includes(w))
      const inName = name.filter((w) => asked.has(w)).length
      const inWhen = when.filter((w) => asked.has(w)).length
      const hits = inName * 2 + inWhen
      const total = name.length * 2 + when.length
      // Two words in common at least, or the whole of a one-word name: one shared word is chance.
      const enough = inName + inWhen >= 2 || (name.length === 1 && inName === 1)
      return { s, hits, score: total === 0 || !enough ? 0 : hits / total }
    })
    .filter((m) => m.score >= 0.2)
    .sort((a, b) => b.score - a.score || b.hits - a.hits)
    .slice(0, limit)
    .map((m) => m.s)
}
