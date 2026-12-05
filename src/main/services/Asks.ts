// What bots ask the user and wait on (shared/asks.ts): the choice and secret cards of agent/ask.ts.
// Each waits in the reply that asked, any number at once (one per reply), and goes when the user
// answers, the reply stops, or a message typed in its thread answers a choice instead. The window
// hears the list on each change ({type:'asks'}); a secret's value comes only through `answer`, and
// is never broadcast, logged or saved anywhere but the encrypted vault file here.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context, Effect, Layer } from 'effect'
import { type Ask, type AskAnswer, SECRET_NAME, type SecretInfo } from '@shared/asks'
import { InvalidInput } from '../errors'
import { askModule, type AskRequest } from '../agent/ask'
import { setSecretVault } from '../agent/secrets'
import type { RunContext } from '../agent/module'
import { AppPaths } from './AppPaths'
import { Broadcaster, Chat } from './Chat'
import { Db } from './Db'
import { type SecretCipher, writeAtomic } from './SettingsStore'

/** A secret's longest value: long enough for a private key, short of pasting a file by mistake. */
const MAX_SECRET = 16_000

/**
 * Whether a message is a secret pasted into the composer rather than words: one unbroken run of 6
 * or more characters with a digit or a symbol in it (or 16 or more of anything), so "nevermind" or
 * "Cancel" stay replies, and not a link, a path or an email address, which people paste to say something.
 */
export const looksSecret = (s: string) =>
  /^\S{6,}$/.test(s) &&
  s.length <= MAX_SECRET &&
  (/[\d\W_]/.test(s) || s.length >= 16) &&
  !/^(https?:|www\.|[a-z]:[\\/]|\/|~\/|\.\.?\/)/i.test(s) &&
  !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(s)

interface StoredSecret {
  label: string
  value: string
  createdAt: number
  usedAt: number | null
}

export class Asks extends Context.Service<
  Asks,
  {
    /** What waits on the user now, oldest first. */
    readonly list: () => Ask[]
    /** Answers the card `id`; false when it no longer waits. */
    readonly answer: (id: string, answer: AskAnswer) => Effect.Effect<boolean, InvalidInput>
    /**
     * A message typed in a thread while a choice waits there answers it, in the user's own words,
     * instead of starting a turn. False when no choice waits in that thread.
     */
    readonly answerBySaying: (sessionId: string, text: string) => boolean
    readonly secrets: () => SecretInfo[]
    readonly removeSecret: (name: string) => Effect.Effect<void>
  }
>()('chat-v2/Asks') {
  static readonly layer = (cipher: SecretCipher) =>
    Layer.effect(
      Asks,
      Effect.gen(function* () {
        const paths = yield* AppPaths
        const db = yield* Db
        const chat = yield* Chat
        const broadcaster = yield* Broadcaster
        const file = join(paths.root, 'bot-secrets.json')

        // The vault: name → label and encrypted value. Read once; written whole on each change.
        const read = (): Record<string, StoredSecret> => {
          try {
            if (!existsSync(file)) return {}
            const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, StoredSecret>
            return raw && typeof raw === 'object' ? raw : {}
          } catch {
            return {}
          }
        }
        const stored = read()
        /** Decrypted on first use, then kept in memory for the session. */
        const plain = new Map<string, string>()
        const save = () => writeAtomic(file, JSON.stringify(stored, null, 2) + '\n')
        const valueOf = (name: string) => {
          if (plain.has(name)) return plain.get(name)!
          const s = stored[name]
          if (!s) return null
          try {
            const v = cipher.decrypt(s.value)
            plain.set(name, v)
            return v
          } catch {
            return null
          }
        }
        let usedTimer: ReturnType<typeof setTimeout> | undefined
        setSecretVault({
          get: valueOf,
          values: () => Object.keys(stored).map(valueOf).filter((v): v is string => !!v),
          used: (name) => {
            const s = stored[name]
            if (!s) return
            s.usedAt = Date.now()
            // Several in a row (a form) write once.
            clearTimeout(usedTimer)
            usedTimer = setTimeout(save, 500)
          }
        })

        const waiting = new Map<string, { ask: Ask; done: (a: AskAnswer) => void }>()
        let seq = 0
        const changed = () => broadcaster.send({ type: 'asks', asks: list() })
        const list = () => [...waiting.values()].map((w) => w.ask).sort((a, b) => a.createdAt - b.createdAt)

        const ask = (ctx: RunContext, request: AskRequest) =>
          new Promise<AskAnswer>((resolve) => {
            if (ctx.signal.aborted) return resolve({ kind: 'declined' })
            // One card per reply: a new one from the same reply replaces the old (answered as declined).
            for (const [id, w] of waiting) if (w.ask.messageId === ctx.messageId) settle(id, { kind: 'declined' }, false)
            const botId = Effect.runSync(db.use((d) => d.getSession(ctx.sessionId)?.botId ?? null).pipe(Effect.orElseSucceed(() => null)))
            const base = { id: `ask_${Date.now().toString(36)}_${++seq}`, sessionId: ctx.sessionId, messageId: ctx.messageId, botId, createdAt: Date.now() }
            const card: Ask =
              request.kind === 'choice'
                ? { ...base, ...request }
                : { ...base, kind: 'secret', label: request.label, reason: request.reason, name: request.name, replaces: !!stored[request.name] }
            const onAbort = () => settle(card.id, { kind: 'declined' })
            ctx.signal.addEventListener('abort', onAbort, { once: true })
            waiting.set(card.id, {
              ask: card,
              done: (a) => {
                ctx.signal.removeEventListener('abort', onAbort)
                resolve(a)
              }
            })
            changed()
          })

        function settle(id: string, answer: AskAnswer, broadcast = true) {
          const w = waiting.get(id)
          if (!w) return false
          waiting.delete(id)
          w.done(answer)
          if (broadcast) changed()
          return true
        }

        chat.provideTools(() => [
          askModule({
            ask,
            secrets: () => Object.entries(stored).map(([name, s]) => ({ name, label: s.label }))
          })
        ])

        /** Saves the secret a card asked for and lets the bot go on; the bot hears only that it was saved. */
        const keep = (w: { ask: Extract<Ask, { kind: 'secret' }> }, value: string) => {
          stored[w.ask.name] = { label: w.ask.label, value: cipher.encrypt(value), createdAt: Date.now(), usedAt: null }
          plain.set(w.ask.name, value)
          save()
          broadcaster.send({ type: 'secrets' })
          return settle(w.ask.id, { kind: 'secret', value: '' })
        }

        const answer = (id: string, a: AskAnswer) =>
          Effect.gen(function* () {
            const w = waiting.get(id)
            if (!w) return false
            const card = w.ask
            if (a.kind === 'secret') {
              if (card.kind !== 'secret') return yield* new InvalidInput({ message: 'This card asks for a choice, not a secret.' })
              if (!a.value.trim()) return yield* new InvalidInput({ message: 'Type the value, or press Decline.' })
              if (a.value.length > MAX_SECRET) return yield* new InvalidInput({ message: 'That is too long to be a password or key.' })
              if (!SECRET_NAME.test(card.name)) return yield* new InvalidInput({ message: 'The bot gave this secret a name that can’t be used.' })
              return keep({ ask: card }, a.value)
            }
            if (card.kind === 'choice' && a.kind === 'chose') {
              const known = new Set(card.options.map((o) => o.label))
              const labels = a.labels.filter((l) => known.has(l))
              const note = a.note?.trim().slice(0, 2000)
              if (labels.length === 0 && !note) return yield* new InvalidInput({ message: 'Pick an option, or write an answer.' })
              if (labels.length > 1 && !card.multiple) return yield* new InvalidInput({ message: 'Pick one option.' })
              return settle(id, labels.length === 0 ? { kind: 'said', text: note! } : { kind: 'chose', labels, ...(note ? { note } : {}) })
            }
            if (a.kind === 'said' && card.kind === 'choice') return settle(id, { kind: 'said', text: a.text.trim().slice(0, 4000) })
            return settle(id, { kind: 'declined' })
          })

        /**
         * A message typed where a card waits. A choice in this thread takes it as the answer in the
         * user's words. A secret card shows above the composer wherever the user is (a job's thread
         * asks while they talk to Tomo), so a message that looks like a secret pasted into the wrong
         * box goes to the oldest secret card waiting anywhere, saved privately, never posted. Other
         * words answer a secret card only in its own thread.
         */
        const answerBySaying = (sessionId: string, text: string) => {
          const said = text.trim()
          const all = [...waiting.values()].sort((a, b) => a.ask.createdAt - b.ask.createdAt)
          const secretCard = all.find((x) => x.ask.kind === 'secret' && x.ask.sessionId === sessionId) ?? all.find((x) => x.ask.kind === 'secret')
          if (secretCard?.ask.kind === 'secret' && looksSecret(said)) return keep({ ask: secretCard.ask }, said)
          const here = all.find((x) => x.ask.sessionId === sessionId)
          return here ? settle(here.ask.id, { kind: 'said', text: said.slice(0, 4000) }) : false
        }
        chat.answerMessages(answerBySaying)

        return Asks.of({
          list,
          answer,
          answerBySaying,
          secrets: () =>
            Object.entries(stored)
              .map(([name, s]) => ({ name, label: s.label, createdAt: s.createdAt, usedAt: s.usedAt }))
              .sort((a, b) => b.createdAt - a.createdAt),
          removeSecret: (name) =>
            Effect.sync(() => {
              if (!stored[name]) return
              delete stored[name]
              plain.delete(name)
              save()
              broadcaster.send({ type: 'secrets' })
            })
        })
      })
    )
}
