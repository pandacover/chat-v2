// The "Sign in with ChatGPT" account: signing in and out, and access tokens for replies. The
// tokens, the client id OpenAI issued Tomo and this install's host id are kept in chatgpt.json,
// encrypted (safeStorage in the app), never logged.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { Context, Effect, Layer } from 'effect'
import type { ChatGptAccount } from '@shared/types'
import { ConfigError, errorMessage } from '../errors'
import { ChatGptAuthError, ChatGptSession, type AuthDeps, type ChatGptCredentials, type CredentialStore, newHostId, signIn } from '../agent/runtime/chatgpt'
import type { SecretCipher } from './SettingsStore'

interface Saved {
  credentials: ChatGptCredentials | null
  clientId: string | null
  hostId: string
}

/** chatgpt.json: the saved state, encrypted as one value. */
export const fileStore = (file: string, cipher: SecretCipher) => {
  let cache: Saved | null = null
  const read = (): Saved => {
    if (cache) return cache
    try {
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as { data?: string }
        if (typeof raw.data === 'string') return (cache = JSON.parse(cipher.decrypt(raw.data)) as Saved)
      }
    } catch {
      // Unreadable (another machine's keychain): start over, with a new host id.
    }
    return (cache = { credentials: null, clientId: null, hostId: newHostId() })
  }
  const write = (next: Saved) => {
    cache = next
    writeFileSync(`${file}.tmp`, JSON.stringify({ data: cipher.encrypt(JSON.stringify(next)) }) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(`${file}.tmp`, file)
  }
  const store: CredentialStore & { hostId(): string; clear(): void } = {
    load: () => read().credentials,
    save: (c) => {
      const s = read()
      write({ ...s, credentials: c, clientId: c?.clientId ?? s.clientId })
    },
    clientId: () => read().clientId,
    hostId: () => {
      const s = read()
      if (!existsSync(file)) write(s)
      return s.hostId
    },
    clear: () => {
      cache = null
      rmSync(file, { force: true })
    }
  }
  return store
}

export class ChatGpt extends Context.Service<
  ChatGpt,
  {
    /** Who is signed in, or null. */
    readonly account: () => ChatGptAccount | null
    /** Opens the browser to sign in and waits for it (up to 5 minutes, or until cancel). */
    readonly signIn: Effect.Effect<ChatGptAccount, ConfigError>
    readonly cancel: () => void
    readonly signOut: Effect.Effect<void>
    /** A valid access token for a reply (refreshed as needed). */
    readonly token: () => Promise<string>
    /** A new access token now: the API refused the current one before its expiry time. */
    readonly refresh: () => Promise<string>
    /** The sign-in was refused by OpenAI (disconnected): drop it, so Settings asks to sign in again. */
    readonly invalidate: () => void
  }
>()('chat-v2/ChatGpt') {
  static readonly layer = (svc: ChatGpt['Service']) => Layer.succeed(ChatGpt, svc)
}

/** The sign-in, made once for the app: the agent asks it for tokens, Settings signs in and out. */
export const makeChatGpt = (file: string, cipher: SecretCipher, deps: AuthDeps): ChatGpt['Service'] => {
  const store = fileStore(file, cipher)
  const session = new ChatGptSession(store, deps)
  let pending: AbortController | null = null
  const account = (): ChatGptAccount | null => {
    const a = session.account()
    return a ? { email: a.email, plan: a.plan } : null
  }
  return ChatGpt.of({
    account,
    signIn: Effect.tryPromise({
      try: async () => {
        pending?.abort()
        const abort = (pending = new AbortController())
        const hints = session.hints()
        try {
          const c = await signIn(deps, {
            hostId: store.hostId(),
            clientId: session.clientId(),
            ...(hints?.email ? { loginHint: hints.email } : {}),
            signal: abort.signal
          })
          session.replace(c)
          return account()!
        } finally {
          if (pending === abort) pending = null
        }
      },
      catch: (cause) =>
        new ConfigError({
          message: cause instanceof ChatGptAuthError ? signInMessage(cause) : `Couldn't sign in with ChatGPT: ${errorMessage(cause)}`,
          cause
        })
    }),
    cancel: () => pending?.abort(),
    signOut: Effect.promise(() => session.signOut().catch(() => false)).pipe(Effect.asVoid),
    token: () => session.token(),
    refresh: () => session.refreshNow(),
    invalidate: () => session.invalidate()
  })
}

/** What to tell the user when signing in failed. */
export const signInMessage = (e: ChatGptAuthError) => {
  switch (e.code) {
    case 'access_denied':
      return 'Sign-in was cancelled in the browser.'
    case 'aborted':
      return 'Sign-in was cancelled.'
    case 'timeout':
      return 'Sign-in took too long. Try again.'
    case 'plan_not_granted':
      return "ChatGPT didn't grant Tomo use of your plan. Sign in again and allow it."
    case 'port_in_use':
      return "Tomo couldn't open a local port for the sign-in. Close other apps signing in to ChatGPT and try again."
    case 'network':
      return "Couldn't reach OpenAI to sign in. Check your connection and try again."
    default:
      return `Couldn't sign in with ChatGPT: ${e.message}`
  }
}
