// How the time per message grows as a chat gets long: sends N messages to the mock model in one
// chat and prints the median time from Enter to the finished reply for each 20 messages.
// xvfb-run -a node scripts/bench/long-chat.mjs <playwright-core> [messages=200] [label]
// With a label, the medians also go to bench/results/long-chat-<label>.json.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '../..')
const [pw, n = '200', label] = process.argv.slice(2)
const require = createRequire(import.meta.url)
const { _electron } = require(resolve(pw))
const { REPLY, startMock } = await import(join(repo, 'scripts/bench/mock-model.mjs'))
const mock = await startMock()
const data = mkdtempSync(join(tmpdir(), 'tomo-long-'))
writeFileSync(join(data, 'config.json'), JSON.stringify({ auth: 'apiKey', titleModel: '', memoryModel: '' }))
// Both providers' variables, so the same script also measures a build from before OpenAI.
const env = {
  ...process.env,
  CHAT_V2_HEADLESS: '1',
  OPENAI_BASE_URL: `${mock.url}/v1`,
  OPENAI_API_KEY: 'bench',
  ANTHROPIC_BASE_URL: mock.url,
  ANTHROPIC_API_KEY: 'bench',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
}
delete env.ELECTRON_RUN_AS_NODE
const app = await _electron.launch({ executablePath: require(join(repo, 'node_modules/electron')), args: [repo, `--user-data-dir=${data}`, '--no-sandbox'], env })
const page = await app.firstWindow()
const composer = page.locator('textarea').first()
await composer.waitFor()
const send = async (i) => {
  await composer.fill(`Message ${i}`)
  await page.evaluate(({ text }) => {
    // The chat view is windowed, so a new last reply is what marks the answer, not a count.
    const prev = [...document.querySelectorAll('[data-reply-scope]')].at(-1) ?? null
    window.__bench = new Promise((done) => {
      const obs = new MutationObserver(() => {
        const last = [...document.querySelectorAll('[data-reply-scope]')].at(-1)
        const stop = [...document.querySelectorAll('span.sr-only')].some((s) => s.textContent?.trim() === 'Stop')
        if (last && last !== prev && last.textContent?.includes(text) && !stop) {
          obs.disconnect()
          done(Date.now())
        }
      })
      obs.observe(document.body, { subtree: true, childList: true, characterData: true })
    })
  }, { text: REPLY })
  const t = Date.now()
  await composer.press('Enter')
  return (await page.evaluate(() => window.__bench)) - t
}
await send('warm-up')
const times = []
for (let i = 0; i < Number(n); i++) times.push(await send(i))
const buckets = []
for (let i = 0; i < times.length; i += 20) {
  const c = times.slice(i, i + 20).sort((a, b) => a - b)
  buckets.push({ from: i + 1, to: i + c.length, medianMs: c[c.length >> 1] })
  console.log(`messages ${i + 1}-${i + c.length}: median ${c[c.length >> 1]} ms`)
}
if (label) {
  mkdirSync(join(repo, 'bench/results'), { recursive: true })
  writeFileSync(join(repo, `bench/results/long-chat-${label}.json`), JSON.stringify({ label, messages: times.length, buckets, times }, null, 2) + '\n')
}
await app.close()
await mock.close()
rmSync(data, { recursive: true, force: true })
