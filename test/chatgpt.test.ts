// Sign in with ChatGPT: the loopback sign-in against a mock auth server (authorize is simulated by
// fetching the callback directly), ID token checks against a generated RSA key, refresh, revoke and
// the session's refresh rules.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import {
  AUTH_BASE,
  ChatGptAuthError,
  ChatGptSession,
  type AuthDeps,
  type ChatGptCredentials,
  type CredentialStore,
  PLAN_SCOPE,
  clearKeyCache,
  codeChallenge,
  newHostId,
  refreshCredentials,
  revoke,
  savedClientId,
  signIn
} from '../src/main/agent/runtime/chatgpt'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const { privateKey: otherKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, string>), kid: 'k1', use: 'sig', alg: 'RS256' }

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const idToken = (claims: Record<string, unknown>, key: KeyObject = privateKey, kid = 'k1') => {
  const head = b64({ alg: 'RS256', kid, typ: 'JWT' })
  const body = b64(claims)
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`
}

// Mock auth server

type Handler = (params: URLSearchParams) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>
let tokenHandler: Handler = () => ({ status: 500, body: {} })
let revokeStatus = 200
const tokenRequests: URLSearchParams[] = []
const revokeRequests: URLSearchParams[] = []
let jwksFetches = 0

const mock: Server = createServer((req, res) => {
  let data = ''
  req.on('data', (c) => (data += c))
  req.on('end', async () => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(body === '' ? '' : JSON.stringify(body))
    }
    if (req.url === '/.well-known/jwks.json') {
      jwksFetches++
      return send(200, { keys: [jwk] })
    }
    const params = new URLSearchParams(data)
    if (req.method === 'POST' && req.url === '/api/accounts/oauth/token') {
      tokenRequests.push(params)
      const r = await tokenHandler(params)
      return send(r.status, r.body)
    }
    if (req.method === 'POST' && req.url === '/oauth/revoke') {
      revokeRequests.push(params)
      return send(revokeStatus, '')
    }
    send(404, {})
  })
})
await new Promise<void>((r) => mock.listen(0, '127.0.0.1', () => r()))
const authBase = `http://127.0.0.1:${(mock.address() as { port: number }).port}`
afterAll(() => mock.close())

beforeEach(() => {
  tokenRequests.length = 0
  revokeRequests.length = 0
  jwksFetches = 0
  revokeStatus = 200
  clearKeyCache()
})

/** The browser: reads the authorize URL and hits the callback with what `respond` says. */
const browser = (respond: (q: URLSearchParams) => Array<Record<string, string | undefined>>) => {
  const seen: URLSearchParams[] = []
  const openExternal = async (url: string) => {
    const u = new URL(url)
    seen.push(u.searchParams)
    for (const extra of respond(u.searchParams)) {
      const cb = new URL(u.searchParams.get('redirect_uri')!)
      for (const [k, v] of Object.entries(extra)) if (v !== undefined) cb.searchParams.set(k, v)
      await fetch(cb).then((r) => r.text())
    }
  }
  return { openExternal, seen }
}

const nowS = () => Math.floor(Date.now() / 1000)
const claimsFor = (q: URLSearchParams, clientId: string, extra: Record<string, unknown> = {}) => ({
  iss: AUTH_BASE,
  aud: [clientId],
  sub: 'user-1',
  email: 'a@example.com',
  exp: nowS() + 3600,
  nonce: q.get('nonce'),
  'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' },
  ...extra
})

/** A token endpoint that returns an ID token for the sign-in's nonce. */
const tokens = (seen: URLSearchParams[], o: { scope?: string; claims?: Record<string, unknown>; key?: KeyObject } = {}): Handler => (p) => ({
  status: 200,
  body: {
    access_token: 'at-1',
    refresh_token: 'rt-1',
    id_token: idToken(claimsFor(seen[0]!, p.get('client_id')!, o.claims), o.key),
    token_type: 'Bearer',
    expires_in: 3600,
    scope: o.scope ?? `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`,
    earliest_refresh_at: nowS() + 60
  }
})

const deps = (openExternal: AuthDeps['openExternal']): AuthDeps => ({ authBase, openExternal })
const ok = (q: URLSearchParams, clientId = 'oaiapp_new') => [{ code: 'c-1', state: q.get('state')!, client_id: clientId, scope: PLAN_SCOPE }]

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(ChatGptAuthError)
    return (e as ChatGptAuthError).code
  }
  throw new Error('expected a ChatGptAuthError')
}

describe('signIn', () => {
  test('first sign-in registers and returns the issued oaiapp_ id', async () => {
    const b = browser((q) => ok(q))
    tokenHandler = tokens(b.seen)
    const hostId = newHostId()
    expect(hostId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/)
    const c = await signIn({ ...deps(b.openExternal), appName: 'Tomo Test' }, { hostId, port: 0 })
    expect(c.clientId).toBe('oaiapp_new')
    expect(c.accessToken).toBe('at-1')
    expect(c.refreshToken).toBe('rt-1')
    expect(c.subject).toBe('user-1')
    expect(c.email).toBe('a@example.com')
    expect(c.plan).toBe('plus')
    expect(c.expiresAt).toBeGreaterThan(Date.now() + 3500_000)

    const q = b.seen[0]!
    expect(q.get('client_id')).toBe('dynamic_agent_client')
    expect(q.get('agent_name_hint')).toBe('Tomo Test')
    expect(q.get('ext_agent_host_id')).toBe(hostId)
    expect(q.get('response_type')).toBe('code')
    expect(q.get('resource')).toBe('https://api.openai.com/v1')
    expect(q.get('scope')).toBe(`openid profile email offline_access resource.invoke ${PLAN_SCOPE}`)
    expect(q.get('code_challenge_method')).toBe('S256')
    expect(q.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
    expect(q.get('state')).not.toBe(q.get('nonce'))

    const t = tokenRequests[0]!
    expect(t.get('grant_type')).toBe('authorization_code')
    expect(t.get('client_id')).toBe('oaiapp_new')
    expect(t.get('code')).toBe('c-1')
    expect(t.get('redirect_uri')).toBe(q.get('redirect_uri'))
    expect(codeChallenge(t.get('code_verifier')!)).toBe(q.get('code_challenge')!)
    expect(jwksFetches).toBe(1)
  })

  test('PKCE challenge matches RFC 7636 appendix B', () => {
    expect(codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  })

  test('a wrong state is ignored, then the right one is accepted', async () => {
    const b = browser((q) => [{ code: 'evil', state: 'nope', client_id: 'oaiapp_evil' }, { error: 'access_denied', state: 'nope' }, ...ok(q)])
    tokenHandler = tokens(b.seen)
    const c = await signIn(deps(b.openExternal), { hostId: 'h', port: 0 })
    expect(c.clientId).toBe('oaiapp_new')
    expect(tokenRequests[0]!.get('code')).toBe('c-1')
  })

  test('access_denied', async () => {
    const b = browser((q) => [{ error: 'access_denied', state: q.get('state')! }])
    expect(await codeOf(signIn(deps(b.openExternal), { hostId: 'h', port: 0 }))).toBe('access_denied')
    expect(tokenRequests.length).toBe(0)
  })

  test('registration without an issued id is incomplete', async () => {
    const b = browser((q) => [{ code: 'c', state: q.get('state')!, client_id: 'dynamic_agent_client' }])
    expect(await codeOf(signIn(deps(b.openExternal), { hostId: 'h', port: 0 }))).toBe('registration_incomplete')
  })

  test('reauthorization reuses the saved id, skips the app name and refuses another app', async () => {
    const b = browser((q) => ok(q, 'oaiapp_saved'))
    tokenHandler = tokens(b.seen)
    const c = await signIn(deps(b.openExternal), { hostId: 'h', clientId: 'oaiapp_saved', loginHint: 'a@example.com', port: 0 })
    expect(c.clientId).toBe('oaiapp_saved')
    expect(b.seen[0]!.get('client_id')).toBe('oaiapp_saved')
    expect(b.seen[0]!.get('agent_name_hint')).toBeNull()
    expect(b.seen[0]!.get('login_hint')).toBe('a@example.com')

    const other = browser((q) => ok(q, 'oaiapp_other'))
    expect(await codeOf(signIn(deps(other.openExternal), { hostId: 'h', clientId: 'oaiapp_saved', port: 0 }))).toBe('client_id_mismatch')
  })

  test('missing plan scope', async () => {
    const b = browser((q) => ok(q))
    tokenHandler = tokens(b.seen, { scope: 'openid profile email offline_access' })
    expect(await codeOf(signIn(deps(b.openExternal), { hostId: 'h', port: 0 }))).toBe('plan_not_granted')
  })

  test('bad signature, nonce, audience, issuer and expiry are rejected', async () => {
    const cases: Array<Parameters<typeof tokens>[1]> = [
      { key: otherKey },
      { claims: { nonce: 'wrong' } },
      { claims: { aud: ['oaiapp_someone_else'] } },
      { claims: { iss: 'https://evil.example' } },
      { claims: { exp: nowS() - 3600 } }
    ]
    for (const o of cases) {
      const b = browser((q) => ok(q))
      tokenHandler = tokens(b.seen, o)
      expect(await codeOf(signIn(deps(b.openExternal), { hostId: 'h', port: 0 }))).toBe('invalid_token')
    }
  })

  test('reauth with a different account is refused', async () => {
    const b = browser((q) => ok(q, 'oaiapp_saved'))
    tokenHandler = tokens(b.seen, { claims: { sub: 'user-2' } })
    const p = signIn(deps(b.openExternal), { hostId: 'h', clientId: 'oaiapp_saved', expectedSubject: 'user-1', port: 0 })
    expect(await codeOf(p)).toBe('account_mismatch')
  })

  test('timeout and abort', async () => {
    expect(await codeOf(signIn(deps(() => {}), { hostId: 'h', port: 0, timeoutMs: 50 }))).toBe('timeout')
    const ac = new AbortController()
    const p = signIn(deps(() => setTimeout(() => ac.abort(), 20) as unknown as void), { hostId: 'h', port: 0, signal: ac.signal })
    expect(await codeOf(p)).toBe('aborted')
  })

  test('a cancel while the callback server starts ends sign-in at once', async () => {
    const ac = new AbortController()
    const t0 = Date.now()
    const p = signIn(deps(() => {}), { hostId: 'h', port: 0, signal: ac.signal, timeoutMs: 3000 })
    // signIn is past its first check and awaiting the server: the abort lands before its listener.
    ac.abort()
    expect(await codeOf(p)).toBe('aborted')
    expect(Date.now() - t0).toBeLessThan(1000)
  })

  test('a browser launch that never returns does not hold sign-in past its timeout', async () => {
    const never = () => new Promise<void>(() => {}) as unknown as void
    const p = codeOf(signIn(deps(never), { hostId: 'h', port: 0, timeoutMs: 50 }))
    expect(await Promise.race([p, new Promise((r) => setTimeout(() => r('hung'), 2000))])).toBe('timeout')
  })

  test('falls back to a free port when the requested one is busy', async () => {
    const busy = createServer()
    await new Promise<void>((r) => busy.listen(0, '127.0.0.1', () => r()))
    const port = (busy.address() as { port: number }).port
    try {
      const b = browser((q) => ok(q))
      tokenHandler = tokens(b.seen)
      const c = await signIn(deps(b.openExternal), { hostId: 'h', port })
      expect(c.clientId).toBe('oaiapp_new')
      expect(b.seen[0]!.get('redirect_uri')).not.toContain(`:${port}/`)
    } finally {
      busy.close()
    }
  })
})

// Refresh and revoke

const creds = (o: Partial<ChatGptCredentials> = {}): ChatGptCredentials => ({
  clientId: 'oaiapp_x',
  accessToken: 'at-old',
  refreshToken: 'rt-old',
  idToken: null,
  scope: `openid ${PLAN_SCOPE}`,
  expiresAt: Date.now() + 3600_000,
  subject: 'user-1',
  email: 'a@example.com',
  plan: 'plus',
  ...o
})
const noBrowser: AuthDeps = { authBase, openExternal: () => {} }

describe('refreshCredentials', () => {
  test('rotates the access and refresh tokens together', async () => {
    tokenHandler = () => ({ status: 200, body: { access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600, scope: `openid ${PLAN_SCOPE}` } })
    const c = await refreshCredentials(noBrowser, creds({ expiresAt: 0 }))
    expect(c.accessToken).toBe('at-new')
    expect(c.refreshToken).toBe('rt-new')
    expect(c.expiresAt).toBeGreaterThan(Date.now())
    expect(c.subject).toBe('user-1')
    const t = tokenRequests[0]!
    expect(t.get('grant_type')).toBe('refresh_token')
    expect(t.get('refresh_token')).toBe('rt-old')
    expect(t.get('client_id')).toBe('oaiapp_x')
    expect(t.get('resource')).toBe('https://api.openai.com/v1')
  })

  test('a new ID token must be for the same account', async () => {
    tokenHandler = () => ({
      status: 200,
      body: { access_token: 'at-new', refresh_token: 'rt-new', id_token: idToken({ iss: AUTH_BASE, aud: 'oaiapp_x', sub: 'user-2', exp: nowS() + 600 }) }
    })
    expect(await codeOf(refreshCredentials(noBrowser, creds()))).toBe('account_mismatch')
  })

  test('terminal errors need a new sign-in; invalid_client and 5xx are told apart', async () => {
    for (const [status, body, code] of [
      [400, { error: 'invalid_grant' }, 'reauth_required'],
      [400, { error: 'refresh_token_reused' }, 'reauth_required'],
      [401, { error: { code: 'refresh_token_expired' } }, 'reauth_required'],
      [401, { error: 'invalid_client' }, 'invalid_client'],
      [503, {}, 'network']
    ] as const) {
      tokenHandler = () => ({ status, body })
      expect(await codeOf(refreshCredentials(noBrowser, creds()))).toBe(code)
    }
    expect(await codeOf(refreshCredentials(noBrowser, creds({ refreshToken: null })))).toBe('reauth_required')
  })
})

describe('revoke', () => {
  test('true on a confirmed revocation, false otherwise, never throws', async () => {
    expect(await revoke(noBrowser, creds())).toBe(true)
    expect(revokeRequests[0]!.get('token')).toBe('rt-old')
    expect(revokeRequests[0]!.get('token_type_hint')).toBe('refresh_token')
    expect(revokeRequests[0]!.get('client_id')).toBe('oaiapp_x')
    revokeStatus = 500
    expect(await revoke(noBrowser, creds())).toBe(false)
    expect(await revoke({ ...noBrowser, authBase: 'http://127.0.0.1:1' }, creds())).toBe(false)
  })
})

// Session

const memStore = (initial: ChatGptCredentials | null) => {
  let saved = initial
  let clientId = initial?.clientId ?? null
  const store: CredentialStore & { saves: number; current: () => ChatGptCredentials | null } = {
    saves: 0,
    load: () => saved,
    save: (c) => {
      store.saves++
      saved = c
      if (c) clientId = c.clientId
    },
    clientId: () => clientId,
    current: () => saved
  }
  return store
}

describe('ChatGptSession', () => {
  test('returns the token as is when it is fresh', async () => {
    const s = new ChatGptSession(memStore(creds()), noBrowser)
    expect(await s.token()).toBe('at-old')
    expect(tokenRequests.length).toBe(0)
    expect(s.account()).toEqual({ email: 'a@example.com', plan: 'plus', subject: 'user-1' })
  })

  test('refreshes near expiry, one refresh for concurrent callers, and saves the rotation', async () => {
    let n = 0
    tokenHandler = async () => {
      n++
      await Bun.sleep(30)
      return { status: 200, body: { access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600 } }
    }
    const store = memStore(creds({ expiresAt: Date.now() + 2 * 60_000 }))
    const s = new ChatGptSession(store, noBrowser)
    const got = await Promise.all([s.token(), s.token(), s.token()])
    expect(got).toEqual(['at-1', 'at-1', 'at-1'])
    expect(tokenRequests.length).toBe(1)
    expect(store.current()?.refreshToken).toBe('rt-1')
    expect(await s.token()).toBe('at-1')
    expect(tokenRequests.length).toBe(1)
  })

  test('refreshNow gets a new token even when the saved one looks fresh, sharing one refresh', async () => {
    let n = 0
    tokenHandler = async () => {
      n++
      await Bun.sleep(20)
      return { status: 200, body: { access_token: `at-now-${n}`, refresh_token: `rt-now-${n}`, expires_in: 3600 } }
    }
    const store = memStore(creds())
    const s = new ChatGptSession(store, noBrowser)
    expect(await Promise.all([s.refreshNow(), s.refreshNow()])).toEqual(['at-now-1', 'at-now-1'])
    expect(tokenRequests.length).toBe(1)
    expect(store.current()?.refreshToken).toBe('rt-now-1')
    expect(await s.token()).toBe('at-now-1')
  })

  test('a transient failure keeps the still-valid token and backs off', async () => {
    tokenHandler = () => ({ status: 503, body: {} })
    const s = new ChatGptSession(memStore(creds({ expiresAt: Date.now() + 60_000 })), noBrowser)
    expect(await s.token()).toBe('at-old')
    expect(await s.token()).toBe('at-old')
    expect(tokenRequests.length).toBe(1)
  })

  test('a dead refresh token needs a new sign-in, keeps the client id, and stops refreshing', async () => {
    tokenHandler = () => ({ status: 400, body: { error: 'invalid_grant' } })
    const store = memStore(creds({ expiresAt: Date.now() + 60_000 }))
    const s = new ChatGptSession(store, noBrowser)
    expect(await codeOf(s.token())).toBe('reauth_required')
    expect(await codeOf(s.token())).toBe('reauth_required')
    expect(tokenRequests.length).toBe(1)
    expect(s.account()).toBeNull()
    expect(store.current()).toBeNull()
    expect(s.clientId()).toBe('oaiapp_x')
    expect(savedClientId(store)).toBe('oaiapp_x')

    s.replace(creds({ accessToken: 'at-fresh' }))
    expect(await s.token()).toBe('at-fresh')
  })

  test('invalidate drops the tokens but keeps the client id; signed out throws reauth_required', async () => {
    const store = memStore(creds())
    const s = new ChatGptSession(store, noBrowser)
    s.invalidate()
    expect(s.account()).toBeNull()
    expect(await codeOf(s.token())).toBe('reauth_required')
    expect(savedClientId(store)).toBe('oaiapp_x')
    expect(await codeOf(new ChatGptSession(memStore(null), noBrowser).token())).toBe('reauth_required')
  })

  test('signOut revokes and signs out', async () => {
    const s = new ChatGptSession(memStore(creds()), noBrowser)
    expect(await s.signOut()).toBe(true)
    expect(revokeRequests.length).toBe(1)
    expect(s.account()).toBeNull()
  })
})
