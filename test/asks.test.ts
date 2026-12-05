import { afterEach, describe, expect, test } from 'bun:test'
import { Effect } from 'effect'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Step } from '../src/shared/steps'
import { secretNameOf } from '../src/shared/asks'
import { browserModule } from '../src/main/agent/browser'
import { askModule, choiceAnswerText, type AskRequest } from '../src/main/agent/ask'
import { inProcess, type ToolModule } from '../src/main/agent/module'
import { scrubSecrets, setSecretVault, shownText, withSecrets } from '../src/main/agent/secrets'
import type { BrowserApi } from '../src/main/services/Browser'

const TOKEN = 'ghp_' + 'a1'.repeat(30)
const vault = (values: Record<string, string>, used: string[] = []) =>
  setSecretVault({ get: (n) => values[n] ?? null, values: () => Object.values(values), used: (n) => void used.push(n) })
afterEach(() => setSecretVault(null))

const connect = async (make: (ctx: Parameters<ReturnType<typeof browserModule>>[0]) => ToolModule) => {
  const steps: Step[] = []
  const module = make({ sessionId: 's', messageId: 'm', signal: new AbortController().signal, step: async (s) => void steps.push(s), attach: async () => {} })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await inProcess(module).connect(b)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(a)
  const call = async (name: string, args: object) => {
    const out = (await client.callTool({ name, arguments: args as Record<string, unknown> })) as { content: Array<{ text?: string }>; isError?: boolean }
    return { text: out.content.map((c) => c.text ?? '').join(''), isError: out.isError === true, step: steps.at(-1) }
  }
  return { call }
}

describe('secrets in tool calls', () => {
  test('a placeholder becomes the value; a missing one is an error naming it', () => {
    const used: string[] = []
    vault({ 'github-token': TOKEN }, used)
    expect(withSecrets('token {{secret:github-token}} here')).toEqual({ text: `token ${TOKEN} here` })
    expect(used).toEqual(['github-token'])
    const missing = withSecrets('{{secret:nope}}')
    expect('error' in missing && missing.error).toContain('“nope”')
    expect(withSecrets('no secrets')).toEqual({ text: 'no secrets' })
  })

  test('step lines show the name, and scrubbing masks values (not short ones)', () => {
    vault({ t: TOKEN, pin: '12' })
    expect(shownText('{{secret:t}}')).toBe('«t»')
    expect(scrubSecrets(`value=${TOKEN}; 12 apples`)).toBe('value=••••••; 12 apples')
  })

  test("the browser's type puts the value in, while its step line and answer never hold it", async () => {
    vault({ 'github-token': TOKEN })
    const typed: string[] = []
    const browser = {
      // The page echoes the field back, as a non-password field would.
      type: (_ref: string, text: string) =>
        Effect.sync(() => {
          typed.push(text)
          return { url: 'https://git.test/login', title: 'Sign in', elements: `[e1] textbox "Token" value="${text}"`, text: `Token: ${text}`, scroll: { y: 0, height: 800, viewport: 800 } }
        }),
      status: () => Effect.void,
      release: Effect.void
    } as unknown as BrowserApi
    const { call } = await connect((ctx) => browserModule(browser)(ctx))
    const r = await call('type', { ref: 'e1', text: '{{secret:github-token}}' })
    expect(typed).toEqual([TOKEN])
    expect(JSON.stringify(r.step)).not.toContain(TOKEN.slice(0, 10))
    expect(r.step?.label).toContain('«github-token»')
    expect(r.text).not.toContain(TOKEN.slice(0, 10))
    const bad = await call('type', { ref: 'e1', text: '{{secret:unknown}}' })
    expect(bad.isError).toBe(true)
    expect(typed).toHaveLength(1)
  })
})

describe('ask tools', () => {
  test('ask_user cleans the options, waits for the answer, and tells the model what was picked', async () => {
    const asked: AskRequest[] = []
    const { call } = await connect((ctx) =>
      askModule({ ask: async (_c, r) => (asked.push(r), { kind: 'chose', labels: ['B'], note: 'quickly' }), secrets: () => [] })(ctx)
    )
    const r = await call('ask_user', { question: '  Which?  ', options: [{ label: 'A' }, { label: ' B ', detail: 'the second' }, { label: 'a' }] })
    expect(asked[0]).toEqual({ kind: 'choice', question: 'Which?', options: [{ label: 'A' }, { label: 'B', detail: 'the second' }], multiple: false })
    expect(r.text).toBe('The user chose: B. They added: quickly')
    expect(r.step).toMatchObject({ tool: 'ask', ok: true, detail: 'B' })
  })

  test('request_secret answers with the placeholder, never a value; a decline says so', async () => {
    let answer: 'secret' | 'declined' = 'secret'
    const { call } = await connect((ctx) =>
      askModule({ ask: async () => (answer === 'secret' ? { kind: 'secret', value: '' } : { kind: 'declined' }), secrets: () => [{ name: 'x', label: 'X' }] })(ctx)
    )
    const r = await call('request_secret', { label: 'GitHub token', reason: 'For the PR' })
    expect(r.text).toContain('{{secret:github-token}}')
    answer = 'declined'
    expect((await call('request_secret', { label: 'PIN', reason: 'x' })).text).toContain('declined')
    expect((await call('request_secret', { label: 'PIN', reason: 'x', name: 'Bad Name!' })).isError).toBe(true)
    expect((await call('list_secrets', {})).text).toContain('{{secret:x}}: X')
  })

  test('names from labels, and what each answer tells the model', () => {
    expect(secretNameOf('GitHub token (work)')).toBe('github-token-work')
    expect(choiceAnswerText({ kind: 'said', text: 'neither' })).toContain('own words')
    expect(choiceAnswerText({ kind: 'declined' })).toContain('dismissed')
  })
})

describe('app settings tools', () => {
  test("the approval card is written from the change: the command, URLs, and secrets by name", async () => {
    const { describeServer } = await import('../src/main/agent/appSettings')
    expect(
      describeServer({ command: 'npx', args: ['-y', 'a server'], env: { TOKEN: '{{secret:gh}}', MODE: 'x'.repeat(80) }, headers: { Authorization: 'Bearer {{secret:api}}' }, enabled: false })
    ).toEqual(['Runs on this computer: npx -y "a server"', `Env TOKEN = «gh»`, `Env MODE = ${'x'.repeat(57)}…`, 'Header Authorization: Bearer «api»', 'Turned off: replies stop using it'])
    expect(describeServer({ url: 'https://mcp.test/sse' })).toEqual(['Connects to: https://mcp.test/sse'])
  })
})

describe('a secret pasted into the composer', () => {
  test('a token is taken as a secret; words, links, paths and emails are not', async () => {
    const { looksSecret } = await import('../src/main/services/Asks')
    for (const s of ['ghp_abc123XYZ', 'BankPass#2026', 'hunter2!', 'aVeryLongPassphraseWithNoDigits']) expect(looksSecret(s)).toBe(true)
    for (const s of ['nevermind', 'Cancel', 'skip it', 'https://example.com/x1', 'C:/Users/me/a1.txt', '/home/me/a1', 'me1@example.com', 'abc1']) expect(looksSecret(s)).toBe(false)
  })
})
