// Secrets the user typed into a private card (agent/ask.ts request_secret), as the tools that use
// them see them. A bot never gets a value: it writes `{{secret:name}}` where one goes, and the few
// tools that type text (the browser's type, computer use's type_text) put the value in at the last
// moment, after their step line is made from the placeholder. What those tools answer is scrubbed
// of every saved value, in case a page or field echoes one back. services/Asks.ts keeps the values.
import { SECRET_REF } from '@shared/asks'

export interface SecretVault {
  /** The value saved under `name`, or null. */
  get(name: string): string | null
  /** Every saved value, for scrubbing. */
  values(): string[]
  /** A secret was put into a tool call. */
  used(name: string): void
}

let vault: SecretVault | null = null

/** Set once by services/Asks.ts (and by tests). */
export const setSecretVault = (v: SecretVault | null) => {
  vault = v
}

/** Whether `text` names any secret. */
export const hasSecretRef = (text: string) => new RegExp(SECRET_REF.source).test(text)

/** `text` as a step line shows it: each placeholder as the secret's name in guillemets, never a value. */
export const shownText = (text: string) => text.replace(new RegExp(SECRET_REF.source, 'g'), (_, name: string) => `«${name}»`)

/** `text` with each placeholder replaced by its value; an error naming the secrets that aren't saved. */
export const withSecrets = (text: string): { text: string } | { error: string } => {
  if (!hasSecretRef(text)) return { text }
  const missing = new Set<string>()
  const names = new Set<string>()
  const out = text.replace(new RegExp(SECRET_REF.source, 'g'), (whole, name: string) => {
    const value = vault?.get(name) ?? null
    if (value === null) {
      missing.add(name)
      return whole
    }
    names.add(name)
    return value
  })
  if (missing.size > 0)
    return { error: `No secret is saved as ${[...missing].map((n) => `“${n}”`).join(', ')}. Ask the user for it with request_secret, then use what it answers.` }
  for (const n of names) vault?.used(n)
  return { text: out }
}

const MASK = '••••••'
/** Values shorter than this aren't scrubbed: a 3-letter PIN would blank every "123" on a page. */
const MIN_SCRUB = 4

/** `text` with every saved secret's value masked. */
export const scrubSecrets = (text: string) => {
  if (!vault || !text) return text
  let out = text
  for (const v of vault.values()) if (v.length >= MIN_SCRUB && out.includes(v)) out = out.split(v).join(MASK)
  return out
}
