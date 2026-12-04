// "Sign in with ChatGPT": OpenAI's open-source token sharing flow, so a user can run Tomo on
// their own ChatGPT plan. OAuth 2 authorization code with PKCE over a loopback redirect:
//
// 1. Listen on 127.0.0.1 (port 1455 first; only the port may vary later).
// 2. Open the authorize URL in the system browser. The first sign-in on a machine uses
//    client_id=dynamic_agent_client and OpenAI issues Tomo its own oaiapp_ id.
// 3. Wait for the redirect, exchange the code, verify the ID token against OpenAI's JWKS and
//    require the chatgpt.tokens.use.direct scope.
// 4. ChatGptSession hands out access tokens and refreshes them (one refresh at a time).
//
// The issued client id: keep it for every later sign-in, even after sign-out. A CredentialStore
// keeps it: save(c) stores the credentials (client id included); save(null) clears the tokens
// but must keep the last client id, which the store returns from its optional clientId(). Read
// it with savedClientId(store) before calling signIn. ChatGptSession.clientId() also keeps it in
// memory after invalidate().
//
// Docs: https://developers.openai.com/siwc/token-sharing-open-source/sign-in
import { createPublicKey, createHash, randomBytes, randomUUID, timingSafeEqual, verify as rsaVerify, type KeyObject } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export const AUTH_BASE = 'https://auth.openai.com'
export const DEFAULT_PORT = 1455
/** Only the ID token's issuer is accepted; it does not follow AuthDeps.authBase. */
export const ISSUER = AUTH_BASE
export const DYNAMIC_CLIENT_ID = 'dynamic_agent_client'
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
export const DEFAULT_SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`
export const RESOURCE = 'https://api.openai.com/v1'
export const CALLBACK_PATH = '/auth/callback'
const AUTHORIZE_PATH = '/api/accounts/authorize'
const TOKEN_PATH = '/api/accounts/oauth/token'
// From the OpenID configuration's revocation_endpoint, as the docs give it.
const REVOKE_PATH = '/oauth/revoke'
const JWKS_PATH = '/.well-known/jwks.json'
const PLAN_CLAIM = 'https://api.openai.com/auth'

const REFRESH_MARGIN_MS = 5 * 60_000
const CLOCK_LEEWAY_S = 60
const REQUEST_TIMEOUT_MS = 30_000
const MIN_BACKOFF_MS = 5_000
const MAX_BACKOFF_MS = 5 * 60_000

export interface ChatGptCredentials {
  /** The issued oaiapp_ client id. */
  clientId: string
  accessToken: string
  refreshToken: string | null
  idToken: string | null
  /** Space separated granted scopes. */
  scope: string
  /** When the access token expires, ms since epoch. */
  expiresAt: number
  /** Verified sub of the ID token: the account. */
  subject: string | null
  email: string | null
  /** chatgpt_plan_type from the ID token's https://api.openai.com/auth claim, if present. */
  plan: string | null
}

export type ChatGptAuthErrorCode =
  | 'access_denied'
  | 'state_mismatch'
  | 'registration_incomplete'
  | 'client_id_mismatch'
  | 'plan_not_granted'
  | 'account_mismatch'
  | 'invalid_token'
  | 'reauth_required'
  | 'invalid_client'
  | 'timeout'
  | 'aborted'
  | 'network'
  | 'port_in_use'

export class ChatGptAuthError extends Error {
  constructor(
    readonly code: ChatGptAuthErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ChatGptAuthError'
  }
}

/** Errors after which the credentials never work again without a new sign-in or a fix. */
export const isTerminal = (e: unknown): boolean => e instanceof ChatGptAuthError && (e.code === 'reauth_required' || e.code === 'invalid_client' || e.code === 'account_mismatch')

export interface AuthDeps {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  openExternal: (url: string) => Promise<void> | void
  /** Tests point it at a mock. */
  authBase?: string
  /** Defaults to <authBase>/.well-known/jwks.json. */
  jwksUrl?: string
  now?: () => number
  /** Sent as agent_name_hint when registering. Default 'Tomo'. */
  appName?: string
}

const base = (d: AuthDeps) => (d.authBase ?? AUTH_BASE).replace(/\/+$/, '')
const nowOf = (d: AuthDeps) => (d.now ?? Date.now)()
const fetchOf = (d: AuthDeps): ((url: string, init?: RequestInit) => Promise<Response>) => d.fetch ?? globalThis.fetch
const err = (code: ChatGptAuthErrorCode, message: string) => new ChatGptAuthError(code, message)

// Random values and PKCE

const randomToken = () => randomBytes(32).toString('base64url')
export const codeChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')
/** A stable per-machine ext_agent_host_id. Generate once and keep it. */
export const newHostId = () => `urn:uuid:${randomUUID()}`

export const hasScope = (scopes: string, scope: string) => scopes.split(/\s+/).includes(scope)

const sameString = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** Seconds the access token lives, clamped to 0..1 day. */
const lifetimeMs = (expiresIn: unknown) => {
  const s = typeof expiresIn === 'number' && Number.isFinite(expiresIn) ? expiresIn : 3600
  return Math.min(Math.max(s, 0), 86_400) * 1000
}

// HTTP helpers

const withTimeout = (signal?: AbortSignal) => {
  const t = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, t]) : t
}

interface TokenResponse {
  access_token?: unknown
  refresh_token?: unknown
  id_token?: unknown
  token_type?: unknown
  expires_in?: unknown
  scope?: unknown
  earliest_refresh_at?: unknown
}

const TERMINAL_CODES = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'])

/** The OAuth error code of a response body: {error: "x"} or {error: {code: "x"}}. */
const oauthCode = (body: unknown): string => {
  if (!body || typeof body !== 'object') return ''
  const e = (body as { error?: unknown }).error
  if (typeof e === 'string') return e
  if (e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string') return (e as { code: string }).code
  return ''
}

const tokenRequest = async (deps: AuthDeps, params: Record<string, string>, signal?: AbortSignal): Promise<TokenResponse> => {
  let res: Response
  try {
    res = await fetchOf(deps)(`${base(deps)}${TOKEN_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(params).toString(),
      signal: withTimeout(signal)
    })
  } catch (e) {
    if (signal?.aborted) throw err('aborted', 'Sign-in was cancelled.')
    throw err('network', `Could not reach OpenAI: ${(e as Error).message}`)
  }
  const text = await res.text().catch(() => '')
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  if (!res.ok) {
    const code = oauthCode(body)
    if (code === 'invalid_client') throw err('invalid_client', "OpenAI rejected Tomo's client id.")
    if (TERMINAL_CODES.has(code)) throw err('reauth_required', `Sign in to ChatGPT again (${code}).`)
    if (res.status >= 500 || res.status === 429 || res.status === 408) throw err('network', `OpenAI's sign-in service failed (${res.status}).`)
    throw err('invalid_token', `Token request failed (${res.status}${code ? `, ${code}` : ''}).`)
  }
  if (!body || typeof body !== 'object' || typeof (body as TokenResponse).access_token !== 'string' || !(body as TokenResponse).access_token)
    throw err('invalid_token', 'Malformed token response.')
  return body as TokenResponse
}

// ID token (RS256 against OpenAI's JWKS)

interface KeyCacheEntry {
  keys: Map<string, KeyObject>
  pending: Promise<Map<string, KeyObject>> | null
}
const keyCaches = new Map<string, KeyCacheEntry>()

const fetchKeys = async (deps: AuthDeps, url: string): Promise<Map<string, KeyObject>> => {
  let res: Response
  try {
    res = await fetchOf(deps)(url, { headers: { Accept: 'application/json' }, signal: withTimeout() })
  } catch (e) {
    throw err('network', `Could not fetch OpenAI's signing keys: ${(e as Error).message}`)
  }
  if (!res.ok) throw err('network', `Could not fetch OpenAI's signing keys (${res.status}).`)
  let doc: { keys?: unknown }
  try {
    doc = (await res.json()) as { keys?: unknown }
  } catch {
    throw err('network', "OpenAI's signing keys were malformed.")
  }
  const keys = new Map<string, KeyObject>()
  for (const k of Array.isArray(doc.keys) ? doc.keys : []) {
    if (!k || typeof k !== 'object') continue
    const j = k as { kty?: unknown; kid?: unknown; use?: unknown; alg?: unknown; n?: unknown; e?: unknown }
    if (j.kty !== 'RSA' || typeof j.kid !== 'string' || typeof j.n !== 'string' || typeof j.e !== 'string') continue
    if (j.use !== undefined && j.use !== 'sig') continue
    if (j.alg !== undefined && j.alg !== 'RS256') continue
    try {
      const key = createPublicKey({ key: { kty: 'RSA', n: j.n, e: j.e }, format: 'jwk' })
      // Keys under 2048 bits are not accepted.
      if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) continue
      keys.set(j.kid, key)
    } catch {
      // Skip a key node can't read.
    }
  }
  return keys
}

/** The key for kid, fetching the set when missing and refetching once on an unknown kid. */
const keyFor = async (deps: AuthDeps, kid: string): Promise<KeyObject | undefined> => {
  const url = deps.jwksUrl ?? `${base(deps)}${JWKS_PATH}`
  let entry = keyCaches.get(url)
  if (!entry) {
    entry = { keys: new Map(), pending: null }
    keyCaches.set(url, entry)
  }
  const hit = entry.keys.get(kid)
  if (hit) return hit
  // Concurrent misses share one fetch.
  const e = entry
  const pending =
    e.pending ??
    (e.pending = fetchKeys(deps, url)
      .then((keys) => {
        e.keys = keys
        return keys
      })
      .finally(() => {
        e.pending = null
      }))
  return (await pending).get(kid)
}

/** Drops cached signing keys (tests). */
export const clearKeyCache = () => keyCaches.clear()

const decodeJson = (part: string): Record<string, unknown> => {
  const v: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object')
  return v as Record<string, unknown>
}

export interface IdClaims {
  sub: string
  email: string | null
  plan: string | null
}

/** Verifies signature, iss, aud, exp, nonce and (optionally) sub. */
export const verifyIdToken = async (deps: AuthDeps, token: string, expect: { clientId: string; nonce?: string | null; subject?: string | null }): Promise<IdClaims> => {
  const bad = (why: string) => err('invalid_token', `Invalid ID token: ${why}.`)
  const [h, b, sig, ...rest] = token.split('.')
  if (h === undefined || b === undefined || sig === undefined || rest.length) throw bad('malformed')
  let header: Record<string, unknown>
  let claims: Record<string, unknown>
  try {
    header = decodeJson(h)
    claims = decodeJson(b)
  } catch {
    throw bad('malformed')
  }
  // Pin the algorithm: never trust "none" or HMAC from the token itself.
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw bad('unsupported algorithm')
  const key = await keyFor(deps, header.kid)
  if (!key) throw bad('unknown signing key')
  const ok = rsaVerify('RSA-SHA256', Buffer.from(`${h}.${b}`), key, Buffer.from(sig, 'base64url'))
  if (!ok) throw bad('bad signature')

  if (claims.iss !== ISSUER) throw bad('wrong issuer')
  const now = Math.floor(nowOf(deps) / 1000)
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_LEEWAY_S <= now) throw bad('expired')
  const aud = claims.aud
  const audOk = typeof aud === 'string' ? aud === expect.clientId : Array.isArray(aud) && aud.includes(expect.clientId)
  if (!audOk) throw bad('wrong audience')
  if (expect.nonce != null && (typeof claims.nonce !== 'string' || !sameString(claims.nonce, expect.nonce))) throw bad('wrong nonce')
  if (typeof claims.sub !== 'string' || !claims.sub) throw bad('no subject')
  if (expect.subject != null && claims.sub !== expect.subject) throw err('account_mismatch', 'That is a different ChatGPT account than the one signed in before.')
  const auth = claims[PLAN_CLAIM]
  const plan = auth && typeof auth === 'object' ? (auth as { chatgpt_plan_type?: unknown }).chatgpt_plan_type : undefined
  return { sub: claims.sub, email: typeof claims.email === 'string' ? claims.email : null, plan: typeof plan === 'string' ? plan : null }
}

// Loopback callback server

const page = (title: string, text: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
  '<style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;color:#222}' +
  '@media(prefers-color-scheme:dark){body{background:#111;color:#eee}}</style></head>' +
  `<body><div><h2>${title}</h2><p>${text}</p></div></body></html>`

const reply = (res: ServerResponse, status: number, html: string) => {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'close'
  })
  res.end(html)
}

const listen = (port: number): Promise<Server> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    // Drop clients that stall, so they can't hold the sign-in open.
    server.headersTimeout = 10_000
    server.requestTimeout = 10_000
    server.keepAliveTimeout = 0
    const onError = (e: Error) => {
      server.removeListener('listening', onListening)
      reject(e)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve(server)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })

const closeServer = (server: Server) => {
  server.close()
  server.closeAllConnections?.()
}

/** Listens on port, falling back to a random free port when it is busy. */
const listenWithFallback = async (port: number): Promise<Server> => {
  try {
    return await listen(port)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (port !== 0 && (code === 'EADDRINUSE' || code === 'EACCES')) {
      try {
        return await listen(0)
      } catch (e2) {
        throw err('port_in_use', `Could not listen for the sign-in: ${(e2 as Error).message}`)
      }
    }
    throw err('port_in_use', `Could not listen for the sign-in: ${(e as Error).message}`)
  }
}

interface Callback {
  code: string
  clientId: string
  scope: string | null
}

// Sign-in

export const signIn = async (
  deps: AuthDeps,
  o: {
    hostId: string
    clientId?: string | null
    expectedSubject?: string | null
    loginHint?: string | null
    idTokenHint?: string | null
    port?: number
    signal?: AbortSignal
    timeoutMs?: number
  }
): Promise<ChatGptCredentials> => {
  if (o.signal?.aborted) throw err('aborted', 'Sign-in was cancelled.')
  const registering = !o.clientId
  const sentClientId = o.clientId || DYNAMIC_CLIENT_ID
  const state = randomToken()
  const nonce = randomToken()
  const verifier = randomToken()

  // Listen before opening the browser.
  const server = await listenWithFallback(o.port ?? DEFAULT_PORT)
  const port = (server.address() as { port: number }).port
  const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`

  const q = new URLSearchParams({
    response_type: 'code',
    client_id: sentClientId,
    redirect_uri: redirectUri,
    scope: DEFAULT_SCOPE,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge: codeChallenge(verifier),
    code_challenge_method: 'S256',
    ext_agent_host_id: o.hostId
  })
  if (registering) q.set('agent_name_hint', deps.appName ?? 'Tomo')
  if (o.loginHint) q.set('login_hint', o.loginHint)
  if (o.idTokenHint) q.set('id_token_hint', o.idTokenHint)
  // URLSearchParams writes spaces as +; the authorize endpoint gets %20.
  const url = `${base(deps)}${AUTHORIZE_PATH}?${q.toString().replace(/\+/g, '%20')}`

  let cleanup = () => {}
  const callback = new Promise<Callback>((resolve, reject) => {
    const timer = setTimeout(() => reject(err('timeout', 'Sign-in timed out.')), o.timeoutMs ?? 5 * 60_000)
    const onAbort = () => reject(err('aborted', 'Sign-in was cancelled.'))
    o.signal?.addEventListener('abort', onAbort, { once: true })
    // Cancelled while the server was starting (the await above): the listener came too late to hear
    // it, and the wait would hold the port until the timeout.
    if (o.signal?.aborted) onAbort()
    cleanup = () => {
      cleanup = () => {}
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      closeServer(server)
    }

    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method !== 'GET' || u.pathname !== CALLBACK_PATH) return reply(res, 404, page('Not found', 'Nothing here.'))
      const p = u.searchParams
      // Not from our authorize request: answer it and keep waiting.
      if (!sameString(p.get('state') ?? '', state)) return reply(res, 400, page('Invalid sign-in request', 'You can close this tab.'))

      const fail = (e: ChatGptAuthError) => {
        reply(res, 400, page('Sign-in failed', 'You can close this tab and return to Tomo.'))
        reject(e)
      }
      const oauthError = p.get('error')
      if (oauthError) {
        const detail = p.get('error_description')
        return fail(
          err('access_denied', oauthError === 'access_denied' ? 'ChatGPT sign-in was declined.' : `ChatGPT sign-in failed (${oauthError}${detail ? `: ${detail}` : ''}).`)
        )
      }
      const code = p.get('code')
      if (!code) return fail(err('invalid_token', 'The sign-in callback had no code.'))
      const returned = p.get('client_id')
      let clientId: string
      if (registering) {
        // A new registration must come back with Tomo's own issued id.
        if (!returned || returned === DYNAMIC_CLIENT_ID) return fail(err('registration_incomplete', 'OpenAI did not issue a client id.'))
        clientId = returned
      } else {
        // Reauthorization may omit it, but must not switch apps.
        if (returned && returned !== sentClientId) return fail(err('client_id_mismatch', 'The sign-in came back for a different app.'))
        clientId = sentClientId
      }
      reply(res, 200, page('Signed in to Tomo', 'You can close this tab and return to Tomo.'))
      resolve({ code, clientId, scope: p.get('scope') })
    })
  })
  // Keep an early rejection (abort, timeout) from going unhandled while openExternal runs.
  callback.catch(() => {})

  try {
    // A browser launch that never returns (a stuck xdg-open) can't hold sign-in past its timeout or a cancel.
    const cb = await Promise.race([Promise.resolve(deps.openExternal(url)).then(() => callback), callback])
    cleanup()
    const tok = await tokenRequest(
      deps,
      {
        grant_type: 'authorization_code',
        client_id: cb.clientId,
        code: cb.code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        resource: RESOURCE
      },
      o.signal
    )
    if (typeof tok.id_token !== 'string') throw err('invalid_token', 'The token response had no ID token.')
    const claims = await verifyIdToken(deps, tok.id_token, { clientId: cb.clientId, nonce, subject: o.expectedSubject })
    const scope = typeof tok.scope === 'string' ? tok.scope : (cb.scope ?? '')
    if (!hasScope(scope, PLAN_SCOPE)) throw err('plan_not_granted', 'ChatGPT plan usage was not granted.')
    return {
      clientId: cb.clientId,
      accessToken: tok.access_token as string,
      refreshToken: typeof tok.refresh_token === 'string' ? tok.refresh_token : null,
      idToken: tok.id_token,
      scope,
      expiresAt: nowOf(deps) + lifetimeMs(tok.expires_in),
      subject: claims.sub,
      email: claims.email,
      plan: claims.plan
    }
  } finally {
    cleanup()
  }
}

// Refresh and revoke

/**
 * Refreshes c. Replaces the access token, expiry, scope and the rotated refresh token together.
 * A new ID token must verify and belong to the same account. Throws reauth_required or
 * invalid_client when the tokens are dead, network for transient failures.
 */
export const refreshCredentials = async (deps: AuthDeps, c: ChatGptCredentials): Promise<ChatGptCredentials> => {
  if (!c.refreshToken) throw err('reauth_required', 'No refresh token. Sign in to ChatGPT again.')
  const tok = await tokenRequest(deps, {
    grant_type: 'refresh_token',
    refresh_token: c.refreshToken,
    client_id: c.clientId,
    resource: RESOURCE
  })
  let claims: IdClaims | null = null
  if (typeof tok.id_token === 'string') claims = await verifyIdToken(deps, tok.id_token, { clientId: c.clientId, subject: c.subject })
  return {
    clientId: c.clientId,
    accessToken: tok.access_token as string,
    refreshToken: typeof tok.refresh_token === 'string' ? tok.refresh_token : c.refreshToken,
    idToken: typeof tok.id_token === 'string' ? tok.id_token : c.idToken,
    scope: typeof tok.scope === 'string' ? tok.scope : c.scope,
    expiresAt: nowOf(deps) + lifetimeMs(tok.expires_in),
    subject: claims?.sub ?? c.subject,
    email: claims?.email ?? c.email,
    plan: claims?.plan ?? c.plan
  }
}

/** Revokes the refresh token. True when OpenAI confirmed it; never throws. */
export const revoke = async (deps: AuthDeps, c: ChatGptCredentials): Promise<boolean> => {
  if (!c.refreshToken) return false
  try {
    const res = await fetchOf(deps)(`${base(deps)}${REVOKE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ token: c.refreshToken, token_type_hint: 'refresh_token', client_id: c.clientId }).toString(),
      signal: withTimeout()
    })
    await res.text().catch(() => '')
    return res.ok
  } catch {
    return false
  }
}

// Session

/**
 * Persists credentials. save(null) clears the tokens but keeps the last issued client id,
 * which clientId() returns (see the note at the top of this file).
 */
export interface CredentialStore {
  load(): ChatGptCredentials | null
  save(c: ChatGptCredentials | null): void
  clientId?(): string | null
}

/** The issued client id to pass to the next signIn, or null before the first registration. */
export const savedClientId = (store: CredentialStore): string | null => store.load()?.clientId || store.clientId?.() || null

export class ChatGptSession {
  private creds: ChatGptCredentials | null
  private lastClientId: string | null
  private refreshing: Promise<ChatGptCredentials> | null = null
  /** Set by a terminal error; cleared by replace(). */
  private dead: ChatGptAuthError | null = null
  private lastError: ChatGptAuthError | null = null
  private retryAt = 0
  private backoffMs = 0

  constructor(
    private readonly store: CredentialStore,
    private readonly deps: AuthDeps
  ) {
    this.creds = store.load()
    this.lastClientId = this.creds?.clientId ?? store.clientId?.() ?? null
  }

  /** A valid access token, refreshed when it expires within 5 minutes (one refresh at a time). Throws ChatGptAuthError('reauth_required') when signed out or the refresh token is dead. */
  async token(): Promise<string> {
    if (this.dead) throw this.dead
    const c = this.creds
    if (!c || !c.accessToken) throw err('reauth_required', 'Not signed in to ChatGPT.')
    if (!hasScope(c.scope, PLAN_SCOPE)) throw err('plan_not_granted', 'ChatGPT plan usage was not granted.')
    const now = nowOf(this.deps)
    if (now + REFRESH_MARGIN_MS < c.expiresAt) return c.accessToken
    const stillValid = now < c.expiresAt

    if (!this.refreshing) {
      if (now < this.retryAt) {
        // Backing off after a failed refresh.
        if (stillValid) return c.accessToken
        throw this.lastError ?? err('network', 'Could not refresh the ChatGPT sign-in.')
      }
      this.refreshing = this.runRefresh(c).finally(() => {
        this.refreshing = null
      })
    }
    try {
      return (await this.refreshing).accessToken
    } catch (e) {
      if (isTerminal(e)) throw e
      // Transient: keep using the current token while it is valid.
      const cur = this.creds
      if (cur && cur.accessToken && nowOf(this.deps) < cur.expiresAt) return cur.accessToken
      throw e
    }
  }

  /**
   * A new access token now, whatever the saved expiry says: the API refused the current one (it was
   * revoked, or the clock is off). Shares a refresh already running; throws like token().
   */
  async refreshNow(): Promise<string> {
    if (this.dead) throw this.dead
    const c = this.creds
    if (!c || !c.accessToken) throw err('reauth_required', 'Not signed in to ChatGPT.')
    this.refreshing ??= this.runRefresh(c).finally(() => {
      this.refreshing = null
    })
    return (await this.refreshing).accessToken
  }

  private async runRefresh(c: ChatGptCredentials): Promise<ChatGptCredentials> {
    try {
      const next = await refreshCredentials(this.deps, c)
      // Signed out or replaced while refreshing: don't resurrect the old account.
      if (this.creds !== c) {
        if (this.creds) return this.creds
        throw err('reauth_required', 'Not signed in to ChatGPT.')
      }
      this.creds = next
      this.lastClientId = next.clientId
      this.backoffMs = 0
      this.retryAt = 0
      this.lastError = null
      try {
        this.store.save(next)
      } catch {
        // The new tokens still work; the rotated refresh token lives only in memory.
      }
      return next
    } catch (e) {
      const ae = e instanceof ChatGptAuthError ? e : err('network', (e as Error).message)
      this.lastError = ae
      if (isTerminal(ae)) {
        this.dead = ae
        if (ae.code === 'reauth_required' && this.creds === c) this.dropTokens()
      } else {
        this.backoffMs = Math.min(Math.max(this.backoffMs * 2, MIN_BACKOFF_MS), MAX_BACKOFF_MS)
        this.retryAt = nowOf(this.deps) + this.backoffMs
      }
      throw ae
    }
  }

  /** Who is signed in, or null. */
  account(): { email: string | null; plan: string | null; subject: string | null } | null {
    const c = this.creds
    if (!c || !c.accessToken) return null
    return { email: c.email, plan: c.plan, subject: c.subject }
  }

  /** The issued client id for the next sign-in; kept after invalidate(). */
  clientId(): string | null {
    return this.lastClientId
  }

  /** The saved account's subject and email, for reauthorization (expectedSubject, loginHint, idTokenHint). */
  hints(): { subject: string | null; email: string | null; idToken: string | null } | null {
    const c = this.creds
    return c ? { subject: c.subject, email: c.email, idToken: c.idToken } : null
  }

  /** Swaps in credentials from a new sign-in and clears a latched error. */
  replace(c: ChatGptCredentials): void {
    this.creds = c
    this.lastClientId = c.clientId
    this.dead = null
    this.lastError = null
    this.retryAt = 0
    this.backoffMs = 0
    this.store.save(c)
  }

  /** After a confirmed disconnection: drops the tokens (keeps clientId for the next sign-in via store). */
  invalidate(): void {
    this.dropTokens()
    this.dead = null
    this.lastError = null
    this.retryAt = 0
    this.backoffMs = 0
  }

  /** Revokes the refresh token (best effort) and drops the tokens. True when revocation was confirmed. */
  async signOut(): Promise<boolean> {
    const c = this.creds
    this.invalidate()
    return c ? revoke(this.deps, c) : false
  }

  private dropTokens() {
    if (this.creds) this.lastClientId = this.creds.clientId
    this.creds = null
    try {
      this.store.save(null)
    } catch {
      // Already dropped in memory.
    }
  }
}
