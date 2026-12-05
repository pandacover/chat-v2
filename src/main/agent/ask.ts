// The ask tools: how a bot puts a question to the user as a card and waits for the answer, instead of
// writing it in prose and ending its reply. services/Asks.ts keeps what waits and shows the cards.
//
//   ask_user(question, options, multiple?)  a pick between 2–6 options, each with a line on what it
//                                           means and an optional preview; the user may answer in
//                                           their own words instead
//   request_secret(label, reason, name?)    a private card for a password, key or token; the bot
//                                           gets a placeholder, never the value (agent/secrets.ts)
//   list_secrets()                          the secrets saved so far, by name
//
// Every bot has them, in every thread: the reply waits on the card (a job's thread shows as waiting
// in the sidebar), and Stop or the reply ending takes the card away.
import { createSdkMcpServer, tool } from './runtime'
import { z } from 'zod'
import { type AskAnswer, type AskOption, MAX_OPTIONS, SECRET_NAME, secretNameOf, secretRef } from '@shared/asks'
import { ellipsize } from '@shared/steps'
import { guarded, type RunContext, type ToolModuleFactory, type ToolResult } from './module'

export type AskRequest =
  | { kind: 'choice'; question: string; options: AskOption[]; multiple: boolean }
  | { kind: 'secret'; label: string; reason: string; name: string }

export interface AskDeps {
  /** Shows the card and waits for the user's answer; declined when the reply ends first. */
  ask: (ctx: RunContext, request: AskRequest) => Promise<AskAnswer>
  /** The saved secrets' names and labels. */
  secrets: () => Array<{ name: string; label: string }>
}

const TOOLS = ['ask_user', 'request_secret', 'list_secrets']
const LOAD = `ToolSearch "select:${TOOLS.map((n) => `mcp__ask__${n}`).join(',')}"`

export const ASK_INSTRUCTIONS = `When you need the user to decide between a few clear options (which of two designs, which account, how to handle a conflict), ask with ask_user instead of writing the question out and ending your reply: it shows a card with the options, and your reply waits for the pick. Give 2–${MAX_OPTIONS} options, each a short label with a line on what it means; add a preview (a short layout, snippet or draft, in plain text) when seeing them side by side helps. Put the option you recommend first and say so in its line. The user may answer in their own words instead. Don't use it for open questions, or for something you can decide yourself.

When a task needs a password, API key, token or PIN from the user, ask for it with request_secret, never in chat. The user types it into a private card; you get a placeholder like {{secret:github-token}}, never the value. Write the placeholder exactly where the value goes in the browser's type or computer use's type_text, and the app types the real value. A secret saved earlier can be used again: list_secrets names them. Never ask the user to paste a secret into the chat, and never try to read one back.

Load these tools with ${LOAD}.`

const sanitizeOptions = (options: AskOption[]) =>
  options
    .map((o) => ({
      label: o.label.replace(/\s+/g, ' ').trim().slice(0, 80),
      ...(o.detail?.trim() ? { detail: o.detail.replace(/\s+/g, ' ').trim().slice(0, 240) } : {}),
      ...(o.preview?.trim() ? { preview: o.preview.replace(/\s+$/g, '').slice(0, 2000) } : {})
    }))
    .filter((o, i, all) => o.label && all.findIndex((x) => x.label.toLowerCase() === o.label.toLowerCase()) === i)

/** What the model is told of the user's answer to a choice. */
export const choiceAnswerText = (a: AskAnswer) => {
  if (a.kind === 'chose') return `The user chose: ${a.labels.join('; ')}.${a.note ? ` They added: ${a.note}` : ''}`
  if (a.kind === 'said') return `The user answered in their own words instead of picking an option: ${a.text}`
  return "The user dismissed the question without answering. Carry on with what you can do without it, or ask in a sentence what they'd like."
}

export const askModule =
  (deps: AskDeps): ToolModuleFactory =>
  (ctx) => {
    const askUser = tool(
      'ask_user',
      `Ask the user to pick between ${MAX_OPTIONS} or fewer options, on a card, and wait for the answer. Each option: a short label, a line on what it means, and optionally a plain-text preview to compare by. The user may answer in their own words instead.`,
      {
        question: z.string().describe('The question, one sentence'),
        options: z
          .array(
            z.object({
              label: z.string().describe('A few words'),
              detail: z.string().optional().describe('One line on what choosing it means'),
              preview: z.string().optional().describe('A short plain-text sketch: a layout, a snippet, a draft')
            })
          )
          .min(2)
          .max(MAX_OPTIONS),
        multiple: z.boolean().optional().describe('Let the user pick more than one')
      },
      (a) =>
        guarded(ctx, async (): Promise<ToolResult> => {
          const options = sanitizeOptions(a.options)
          const question = a.question.replace(/\s+/g, ' ').trim().slice(0, 300)
          if (!question) return { ok: false, text: 'The question is empty.', step: null }
          if (options.length < 2) return { ok: false, text: 'Give at least two different options.', step: null }
          const answer = await deps.ask(ctx, { kind: 'choice', question, options, multiple: a.multiple === true })
          const label = `Asked: ${ellipsize(question, 60)}`
          return {
            ok: true,
            text: choiceAnswerText(answer),
            step:
              answer.kind === 'declined'
                ? { tool: 'ask', label, ok: false, detail: 'Dismissed' }
                : { tool: 'ask', label, ok: true, detail: answer.kind === 'chose' ? answer.labels.join(', ') : answer.kind === 'said' ? ellipsize(answer.text, 80) : '' }
          }
        }),
      { searchHint: 'ask the user a question with options, multiple choice, let the user pick or decide between choices', annotations: { readOnlyHint: true } }
    )

    const requestSecret = tool(
      'request_secret',
      'Ask the user for a password, API key, token or PIN on a private card. You get a placeholder such as {{secret:name}} to write where the value goes in the browser type or computer type_text tools; you never see the value.',
      {
        label: z.string().describe('What to type, as the card labels it, e.g. "GitHub token"'),
        reason: z.string().describe('Why you need it, one sentence for the user'),
        name: z.string().optional().describe('A short name to use it by (lowercase, - or _), e.g. github-token; made from the label if left out')
      },
      (a) =>
        guarded(ctx, async (): Promise<ToolResult> => {
          const label = a.label.replace(/\s+/g, ' ').trim().slice(0, 60)
          if (!label) return { ok: false, text: 'Say what the user should type (label).', step: null }
          const name = (a.name?.trim().toLowerCase() || secretNameOf(label)).slice(0, 48)
          if (!SECRET_NAME.test(name)) return { ok: false, text: `“${name}” can't be a secret's name: use lowercase letters, digits, - and _.`, step: null }
          const reason = a.reason.replace(/\s+/g, ' ').trim().slice(0, 300)
          const answer = await deps.ask(ctx, { kind: 'secret', label, reason, name })
          if (answer.kind !== 'secret')
            return {
              ok: true,
              text: answer.kind === 'said' ? `The user didn't enter it, and said: ${answer.text}` : "The user declined to give it. Don't ask again in chat: carry on without it, or say what's blocked.",
              step: { tool: 'ask', label: `Asked for ${label}`, ok: false, detail: 'Declined' }
            }
          return {
            ok: true,
            text: `The user saved it as ${secretRef(name)}. Write exactly ${secretRef(name)} where the value goes in the browser's type or computer use's type_text: the app types the real value. You will never see it.`,
            step: { tool: 'ask', label: `Got ${label} privately`, ok: true, detail: `Saved as ${name}` }
          }
        }),
      { searchHint: 'ask the user for a password, api key, token, pin or login secret privately' }
    )

    const listSecrets = tool(
      'list_secrets',
      'The secrets the user has saved, by name, to use as {{secret:name}}.',
      {},
      async () => {
        const all = deps.secrets()
        const text = all.length ? `Saved secrets:\n${all.map((s) => `- ${secretRef(s.name)}: ${s.label}`).join('\n')}` : 'No secrets are saved. Ask for one with request_secret.'
        return { content: [{ type: 'text' as const, text }] }
      },
      { searchHint: 'saved secrets, passwords, keys, tokens the user gave', annotations: { readOnlyHint: true } }
    )

    return {
      name: 'ask',
      instructions: ASK_INSTRUCTIONS,
      server: createSdkMcpServer({ name: 'ask', version: '1.0.0', tools: [askUser, requestSecret, listSecrets] })
    }
  }
