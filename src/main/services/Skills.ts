// Skills (shared/skills.ts): the user records a stretch of a chat, Tomo drafts a skill from it, and
// the user reviews and saves it. Bots that have skills get find_skill and use_skill (agent/skills.ts),
// and a new task that seems to fit one gets a note in its turn (Chat.ts).
import { Context, Effect, Layer } from 'effect'
import { type Skill, type SkillDraft, cleanDraft } from '@shared/skills'
import type { PathNode } from '@shared/types'
import { type ConfigError, type DbError, InvalidInput, type MissingApiKey, type NotFound, ProviderError } from '../errors'
import { Agent } from '../agent/driver'
import { judgeModel } from '../agent/judge'
import { DRAFT_INSTRUCTIONS, draftPrompt, parseDraft, recordingTranscript, skillsModule } from '../agent/skills'
import { Broadcaster, Chat, askWith } from './Chat'
import { Db } from './Db'
import { SettingsStore } from './SettingsStore'

type SkillsError = DbError | NotFound | InvalidInput | ProviderError | MissingApiKey | ConfigError

export interface DraftInput {
  sessionId: string
  /** The last message shown when recording started: the recording is what came after it. Null: the whole chat. */
  fromMessageId: string | null
  /** What the user said the skill is for, if anything. */
  note?: string | null
}

export class Skills extends Context.Service<
  Skills,
  {
    readonly list: Effect.Effect<Skill[], DbError>
    /** A draft from the recorded part of a chat, for the user to review; nothing is saved. */
    readonly draft: (input: DraftInput) => Effect.Effect<SkillDraft, SkillsError>
    /** Saves a reviewed draft (new, or an edit of the skill with its id). */
    readonly save: (draft: SkillDraft) => Effect.Effect<Skill, DbError | NotFound | InvalidInput>
    readonly remove: (id: string) => Effect.Effect<void, DbError>
  }
>()('chat-v2/Skills') {
  static readonly layer = Layer.effect(
    Skills,
    Effect.gen(function* () {
      const db = yield* Db
      const chat = yield* Chat
      const settingsStore = yield* SettingsStore
      const agent = yield* Agent
      const broadcaster = yield* Broadcaster
      const ask = askWith(settingsStore, agent)

      const changed = () => broadcaster.send({ type: 'skills' })

      // Only a bot with skills gets the tools, so a bot without any has the same tools as before.
      const skillsOf = (sessionId: string) => Effect.runSync(db.use((d) => d.listSkills(d.botOf(sessionId).id)).pipe(Effect.orElseSucceed(() => [] as Skill[])))
      const module = skillsModule({
        list: async (ctx) => skillsOf(ctx.sessionId),
        used: async (id) => {
          Effect.runSync(db.use((d) => d.markSkillUsed(id)).pipe(Effect.ignore))
          changed()
        }
      })
      chat.provideTools((_session, bot) => (Effect.runSync(db.use((d) => d.listSkills(bot.id).length > 0).pipe(Effect.orElseSucceed(() => false))) ? [module] : []))

      const draft = Effect.fn('Skills.draft')(function* (input: DraftInput) {
        const found = yield* db.require('Chat', (d) => {
          const session = d.getSession(input.sessionId)
          if (!session) return undefined
          const path: PathNode[] = session.kind === 'primary' ? d.primaryPath(session.id) : d.activePath(session)
          const at = input.fromMessageId ? path.findIndex((n) => n.message.id === input.fromMessageId) : -1
          const recorded = path.slice(at + 1)
          const since = at >= 0 ? path[at]!.message.createdAt : 0
          const names = new Map(d.listBots().map((b) => [b.id, b.name]))
          const line = (m: PathNode['message']) => ({ role: m.role, content: m.content, author: m.authorBotId ? (names.get(m.authorBotId) ?? null) : null })
          const messages = recorded.map((n) => line(n.message))
          // Tomo's chat hands work off (start_job): the steps were taken in the jobs' threads, so
          // what those threads did while recording is read too, each under its job's name.
          if (session.kind === 'primary') {
            // The jobs its replies spoke of, and those started while recording (a report may not be in yet).
            const started = recorded.length > 0 ? d.listJobs().filter((j) => j.createdAt >= since).map((j) => j.id) : []
            const jobIds = [...new Set([...recorded.map((n) => n.jobId).filter((id): id is string => !!id), ...started])]
            for (const jobId of jobIds) {
              const job = d.getJob(jobId)
              for (const thread of d.jobThreads(jobId)) {
                const done = d.activePath(thread).filter((n) => n.message.createdAt >= since && /\S/.test(n.message.content))
                if (done.length === 0) continue
                messages.push({ role: 'user', content: `(What was done on the job “${job?.title ?? thread.title}”, in ${thread.kind === 'shared' ? 'its shared thread' : `${names.get(thread.botId ?? '') ?? 'a bot'}'s thread`}:)`, author: 'Note' })
                messages.push(...done.map((n) => line(n.message)))
              }
            }
          }
          // Recorded with Tomo, the work was its bots': the skill is for every bot unless the user narrows it.
          return { messages, botId: session.kind === 'primary' ? null : d.botOf(session.id).id, primaryModel: d.primaryBot().model }
        })
        const done = found.messages.filter((m) => /\S/.test(m.content))
        if (done.length === 0) return yield* new InvalidInput({ message: 'Nothing was recorded yet: ask for the task, let it run, then save.' })
        const settings = yield* settingsStore.get
        const model = judgeModel(found.primaryModel ?? settings.defaultModel) ?? settings.defaultModel
        const reply = yield* ask(model, DRAFT_INSTRUCTIONS, draftPrompt(recordingTranscript(done), input.note ?? null), '120 seconds').pipe(
          Effect.catchTag('TimeoutError', () => Effect.fail(new ProviderError({ provider: 'OpenAI', message: 'Drafting the skill took too long. Try again.' })))
        )
        const parsed = parseDraft(reply, { botId: found.botId, sourceSessionId: input.sessionId })
        const clean = parsed && cleanDraft(parsed)
        if (!clean) return yield* new ProviderError({ provider: 'OpenAI', message: "Couldn't draft a skill from this recording. Try again, or write it in Settings › Skills." })
        return clean
      })

      const save = Effect.fn('Skills.save')(function* (input: SkillDraft) {
        const clean = cleanDraft(input)
        if (!clean) return yield* new InvalidInput({ message: 'A skill needs a name and steps.' })
        if (clean.botId && !(yield* db.use((d) => d.listBots().some((b) => b.id === clean.botId)))) {
          return yield* new InvalidInput({ message: 'That bot no longer exists.' })
        }
        const saved = yield* db.require('Skill', (d) => d.saveSkill(clean))
        changed()
        return saved
      })

      return Skills.of({
        list: db.use((d) => d.listSkills()),
        draft,
        save,
        remove: (id) => db.use((d) => d.deleteSkill(id)).pipe(Effect.tap(() => Effect.sync(changed)), Effect.asVoid)
      })
    })
  )
}
