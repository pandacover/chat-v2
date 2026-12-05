// What a bot asks the user mid-reply and waits on (main/services/Asks.ts, agent/ask.ts): a pick
// between options it lays out (a choice card instead of a question in prose), or a password or key
// typed into a private card (a secret), which is kept encrypted and never shown to the bot.

/** One option of a choice: what it is, a line on what it means, and what it would look like. */
export interface AskOption {
  label: string
  detail?: string
  /** A sketch to compare options by (a layout, a snippet, a draft), shown in monospace. */
  preview?: string
}

interface AskBase {
  id: string
  /** Where it was asked: the thread and the reply waiting on it. */
  sessionId: string
  messageId: string
  /** The bot asking. */
  botId: string | null
  createdAt: number
}

export type Ask =
  | (AskBase & { kind: 'choice'; question: string; options: AskOption[]; multiple: boolean })
  | (AskBase & {
      kind: 'secret'
      /** What to type, as the card labels it ("GitHub token"). */
      label: string
      /** Why the bot needs it, in its words. */
      reason: string
      /** The name bots use it by: `{{secret:name}}`. */
      name: string
      /** A saved secret of that name exists: saving replaces it. */
      replaces: boolean
    })

/** How the user answered: options picked, their own words instead, a secret saved, or declined. */
export type AskAnswer =
  | { kind: 'chose'; labels: string[]; note?: string }
  | { kind: 'said'; text: string }
  | { kind: 'secret'; value: string }
  | { kind: 'declined' }

/** A secret as the app lists it: never its value. */
export interface SecretInfo {
  name: string
  label: string
  createdAt: number
  usedAt: number | null
}

export const MAX_OPTIONS = 6
/** Secret names: lowercase words joined by - or _, so `{{secret:name}}` reads plainly in a tool call. */
export const SECRET_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/
/** The placeholder a bot writes where a secret's value goes. */
export const SECRET_REF = /\{\{secret:([a-z0-9][a-z0-9_-]{0,47})\}\}/g

export const secretRef = (name: string) => `{{secret:${name}}}`

/** A name for a secret from its label: "GitHub token" → github-token. */
export const secretNameOf = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'secret'
