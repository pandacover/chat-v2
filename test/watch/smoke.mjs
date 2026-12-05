// Smoke test of watches (main/watching.ts), in the built app, hidden (CHAT_V2_HEADLESS=1), with a
// scripted model (smoke-query.ts) and a local server standing in for a status page. Tomo watches it;
// checks that find nothing new call no model; the status flips and Tomo is woken in its chat with
// what changed; Settings › Scheduled shows the watch. Then a watch that sends a saved token asks the
// user first (denied, then allowed), and the token is searched for in the page and the data folder.
// Watches check every 2 s here (CHAT_V2_WATCH_EVERY_MS). Captures go to <outDir>.
//
//   bun run build
//   node test/watch/smoke.mjs <playwright-core dir> [outDir]
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const [pwDir, outDir = join(tmpdir(), 'tomo-watch-smoke')] = process.argv.slice(2)
if (!pwDir) throw new Error('usage: node test/watch/smoke.mjs <playwright-core dir> [outDir]')
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const { _electron } = require(resolve(pwDir))
mkdirSync(outDir, { recursive: true })

// The status page: its answer is whatever `status` says now (404 once `gone`); every request is
// counted. And GitHub's API for one pull request, acme/app#42, and its checks.
const status = { status: 'down', version: '2.3.0' }
let gone = false
const pr = { state: 'open', merged: false, draft: false, head: { sha: 'c0ffee1234567' } }
let checks = [{ status: 'completed', conclusion: 'success' }, { status: 'in_progress', conclusion: null }]
const requests = []
const server = createServer((req, res) => {
  requests.push({ url: req.url, at: Date.now(), cookie: req.headers.cookie ?? null })
  const answer = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (req.url === '/repos/acme/app/pulls/42') return answer(200, pr)
  if (req.url?.startsWith('/repos/acme/app/commits/c0ffee1234567/check-runs')) return answer(200, { check_runs: checks })
  if (gone) return answer(404, { message: 'Not Found' })
  answer(200, { ...status, checkedBy: 'smoke' })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

const work = mkdtempSync(join(tmpdir(), 'tomo-watch-smoke-'))
const bundle = spawnSync('bun', ['build', join(repo, 'test/watch/smoke-query.ts'), '--target=node', '--format=cjs', '--external=electron', `--outfile=${join(work, 'q.cjs')}`], { stdio: 'inherit', shell: true })
if (bundle.status !== 0) throw new Error('bundling smoke-query failed')
const data = join(work, 'data')
mkdirSync(data)
writeFileSync(join(data, 'config.json'), JSON.stringify({ titleModel: '', memoryModel: '' }))

const TOKEN = 'stk_CANARY_' + 'Q7'.repeat(24) + '_END'
const env = { ...process.env, CHAT_V2_HEADLESS: '1', CHAT_V2_FAKE_QUERY: join(work, 'q.cjs'), OPENAI_API_KEY: 'sk-test', CHAT_V2_WATCH_EVERY_MS: '2000', CHAT_V2_GITHUB_API: base, WATCH_BASE: base }
delete env.ELECTRON_RUN_AS_NODE
const app = await _electron.launch({ executablePath: require(join(repo, 'node_modules/electron')), args: [repo, `--user-data-dir=${data}`], env })
const log = []
app.process().stdout.on('data', (d) => log.push(...d.toString().split('\n').filter(Boolean)))
app.process().stderr.on('data', (d) => log.push(...d.toString().split('\n').filter(Boolean)))

const ok = (cond, what) => {
  if (!cond) {
    server.close()
    throw new Error(`FAILED: ${what}\n--- app output ---\n${log.slice(-60).join('\n')}`)
  }
  console.log(`ok: ${what}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (f, what, ms = 15_000) => {
  const t0 = Date.now()
  while (!(await f())) {
    if (Date.now() - t0 > ms) {
      const shown = await page.evaluate(() => [...document.querySelectorAll('.msg')].slice(-3).map((m) => m.textContent ?? '').join(' | ')).catch(() => '')
      ok(false, `${what}\n--- last messages ---\n${shown.slice(-1500)}`)
    }
    await sleep(60)
  }
  ok(true, what)
}
const winOf = `BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))`
const frames = async (n = 6) => {
  for (let i = 0; i < n; i++) {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.webContents.capturePage())
    await sleep(120)
  }
}
/** The element (or the whole window), in both themes. */
const shots = async (name, selector) => {
  for (const t of ['light', 'dark']) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), t)
    await page.mouse.move(2, 2)
    await frames()
    const b = selector ? await page.locator(selector).first().boundingBox() : null
    const clip = b ? { x: Math.max(0, Math.round(b.x - 16)), y: Math.max(0, Math.round(b.y - 16)), width: Math.round(b.width + 32), height: Math.round(b.height + 32) } : undefined
    const png = await app.evaluate(async ({ BrowserWindow }, clip) => {
      const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
      return (await w.webContents.capturePage(clip)).toPNG().toString('base64')
    }, clip)
    writeFileSync(join(outDir, `${name}-${t}.png`), Buffer.from(png, 'base64'))
  }
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'))
}
const setSize = (w, h) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('index.html'))?.setSize(w, h), [w, h])
const say = async (text) => {
  const box = page.locator('textarea').first()
  await box.fill(text)
  await box.press('Enter')
}
const chatText = () => page.evaluate(() => [...document.querySelectorAll('.msg')].map((m) => m.textContent ?? '').join('\n'))
const replies = () => page.locator('.msg[data-role="assistant"], [data-role="assistant"]').count()
const watches = () => {
  const db = new DatabaseSync(join(data, 'chat.db'))
  const rows = db.prepare('select id, status, runs, watch, watch_seen, watch_latest, watch_error, ended_reason from schedules where watch is not null order by created_at').all()
  db.close()
  return rows
}
void winOf

const page = await app.firstWindow()
await page.waitForSelector('textarea', { timeout: 30_000 })
await sleep(600)

// 1. Tomo watches the status page: its first reading is taken at once.
await say('watch the status of my site please')
await until(() => chatText().then((t) => t.includes('Watching http://127.0.0.1')), 'Tomo sets a watch, and says what it reads now')
ok((await chatText()).includes('status: down'), 'it read the page: status down')
ok(watches().length === 1 && JSON.parse(watches()[0].watch_seen).status === 'down', 'chat.db keeps the watch and its first reading')
await shots('1-set', null)

// 2. Checks that find nothing new: requests reach the server, and no model is called.
const before = await replies()
const seen = requests.length
await until(async () => requests.length >= seen + 3, 'the app checks again on its own, every 2 s here', 15_000)
ok((await replies()) === before, `no reply came of ${requests.length - seen} checks with nothing new`)
ok(requests.every((r) => r.cookie === null), 'checks carry no cookies')

// 3. Settings › Scheduled shows it: address, how often, what it read, when.
await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,')
await page.locator('nav[aria-label="Settings sections"] button', { hasText: 'Scheduled' }).click()
await until(() => page.locator('[data-watch]').count().then((n) => n === 1), 'Settings › Scheduled lists the watch')
await until(() => page.locator('[data-watch-values]').textContent().then((t) => (t ?? '').includes('down') && (t ?? '').includes('2.3.0')), 'with what it read last')
await shots('2-settings', '#settings-scheduled')
await setSize(820, 760)
await sleep(400)
await shots('3-settings-narrow', '#settings-scheduled')
await setSize(1280, 840)
await sleep(300)
await page.keyboard.press('Escape')
await sleep(300)

// 4. The site comes back: Tomo is woken in its chat with what changed, once.
status.status = 'up'
status.version = '2.4.0'
const changesText = () => page.locator('[data-watch-changes]').first().innerText().catch(() => '')
await until(async () => page.locator('[data-watch-changes]').count().then((n) => n === 1), 'a change wakes Tomo in its chat, shown as a watch card', 20_000)
const shown = (await changesText()).replace(/\s+/g, '')
ok(shown.includes('statusdown→up') && shown.includes('version2.3.0→2.4.0'), `the card shows what changed (${shown.trim()})`)
ok((await page.locator('[data-watch-wake]').textContent()).includes('Then: Tell the user the site is back'), "then the bot's own message")
await until(() => chatText().then((t) => t.includes('The site is back up, as you asked to hear.')), 'and Tomo answers it')
ok((await page.locator('[data-step-line]').count()) >= 1 && (await chatText()).includes('Schedules'), 'the watch step is filed under Schedules, not Browser')
await sleep(300)
await shots('4-woken', null)
await shots('4b-card', '[data-post]:has([data-watch-wake])')
await setSize(820, 760)
await sleep(400)
await shots('4c-card-narrow', '[data-post]:has([data-watch-wake])')
await setSize(1280, 840)
await sleep(300)
const wokeReplies = await replies()
const after = requests.length
await until(async () => requests.length >= after + 2, 'it keeps checking')
ok((await replies()) === wokeReplies, 'nothing new since: no second wake')
ok(watches()[0].runs === 1 && JSON.parse(watches()[0].watch_seen).status === 'up', 'the wake is counted, and the next change counts from "up"')

// 5. A watch that sends a saved token asks the user first.
await say('need my token')
await until(() => page.locator('[data-ask=secret]').count().then((n) => n === 1), 'the token is asked for on a private card')
await page.locator('[data-secret-input]').fill(TOKEN)
await page.locator('[data-ask=secret] button', { hasText: 'Save' }).first().click()
await until(() => chatText().then((t) => t.includes('{{secret:status-token}}')), 'saved, the bot gets its name')
const approval = '[data-computer-wait=approval]'
await say('watch privately')
await until(() => page.locator(approval).count().then((n) => n === 1), 'sending a secret on every check asks first')
const card = (await page.locator(approval).textContent()) ?? ''
ok(card.includes('«status-token»') && card.includes('127.0.0.1:9') && card.includes('Authorization'), 'the card names the secret, the host and the header')
ok(!card.includes(TOKEN.slice(0, 16)), 'and never the value')
await shots('5-approval', approval)
await page.locator(`${approval} .cu-btn.line`).click()
await until(() => chatText().then((t) => t.includes('The user said no: nothing is being watched.')), 'denied, nothing is watched')
ok(watches().length === 1, 'no second watch')
await say('watch privately')
await until(() => page.locator(approval).count().then((n) => n === 1), 'asked again')
await page.locator(`${approval} .cu-btn.primary`).click()
await until(() => chatText().then((t) => t.includes('Watching https://127.0.0.1:9/private/status')), 'allowed, it is watched')
await until(() => Promise.resolve(watches()[1]?.watch_error != null), 'its checks fail (nothing listens there) and say why', 15_000)
ok(watches()[1].status === 'active', 'a failing check never ends it')

await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,')
await page.locator('nav[aria-label="Settings sections"] button', { hasText: 'Scheduled' }).click()
await until(() => page.locator('[data-watch-error]').count().then((n) => n === 1), 'Settings shows the failing check')
await shots('6-settings-error', '#settings-scheduled')

// 6. Stop from Settings.
await page.locator('[data-watch]', { hasText: '127.0.0.1:9' }).locator('[data-schedule-cancel]').click()
await until(() => page.locator('[data-watch]').count().then((n) => n === 1), 'Stop ends a watch')
await page.keyboard.press('Escape')
await sleep(300)

// 6b. The status page goes away for good: the watch stops, and Tomo hears it once, as a card.
gone = true
await until(() => page.locator('[data-watch-wake]', { hasText: 'stopped being watched' }).count().then((n) => n === 1), 'a page gone for good stops its watch, said once in the chat', 20_000)
ok((await page.locator('[data-watch-wake]', { hasText: 'stopped being watched' }).textContent()).includes('HTTP 404'), 'the card says why')
await sleep(400)
await shots('7-stopped-card', '[data-post]:has([data-watch-wake]:has-text("stopped being watched"))')
ok(watches()[0].status === 'done', 'and it has ended')

// 6c. A job watches a pull request: the job bar lists it; the bot wakes once all its checks are done.
await say('start a pr job')
await until(() => chatText().then((t) => t.includes('Started the PR job.')), 'Tomo starts a job to watch PR 42')
await until(() => page.locator('[data-section] button', { hasText: 'Review PR 42' }).count().then((n) => n >= 1), 'the job shows in the sidebar')
await page.locator('[data-section] button', { hasText: 'Review PR 42' }).first().evaluate((b) => b.click())
await until(() => page.locator('[data-job-schedules-toggle]').count().then((n) => n === 1), "the job's bar shows its watch", 20_000)
await page.locator('[data-job-schedules-toggle]').click()
await until(() => page.locator('[data-job-watch]').count().then((n) => n === 1), 'opened, it lists the watch')
ok((await page.locator('[data-job-schedules]').textContent()).includes('github.com/acme/app/pull/42'), 'by its address')
await shots('8-jobbar', '[data-job-schedules]')
await page.locator('[data-job-schedules-toggle]').click()
await sleep(300)
const prChecks = requests.filter((r) => r.url?.includes('check-runs')).length
await until(async () => requests.filter((r) => r.url?.includes('check-runs')).length >= prChecks + 2, 'its checks are read while one still runs')
ok((await page.locator('[data-watch-wake]').count()) === 0, 'and nothing wakes the bot while one runs')
checks = [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' }]
await until(() => page.locator('[data-watch-changes]').count().then((n) => n >= 1), 'all done: the bot is woken in the job, with how they went', 20_000)
ok((await page.locator('[data-watch-changes]').last().innerText()).replace(/\s+/g, '').includes('1passed·1running→1failed·1passed'), 'the card shows the checks before and after')
await sleep(400)
await shots('9-job-wake', '[data-post]:has([data-watch-changes])')
await setSize(820, 760)
await sleep(400)
await shots('9b-job-wake-narrow', '[data-post]:has([data-watch-changes])')
await setSize(1280, 840)
await sleep(300)
await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,')
await page.locator('nav[aria-label="Settings sections"] button', { hasText: 'Scheduled' }).click()
await until(() => page.locator('[data-watch]', { hasText: 'pull/42' }).count().then((n) => n === 1), 'Settings lists the PR watch')
await shots('10-settings-pr', '[data-watch]:has-text("pull/42")')
await page.keyboard.press('Escape')

// 7. The token is nowhere in the page or the data folder.
const html = await page.evaluate(() => document.documentElement.outerHTML)
ok(!html.includes(TOKEN) && !html.includes(TOKEN.slice(0, 20)), 'the page holds no token')
await app.close()
server.close()
const hits = []
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p)
    else if (st.size < 200 * 1024 * 1024) {
      const buf = readFileSync(p)
      for (const v of [TOKEN, TOKEN.slice(0, 20)]) if (buf.includes(v) || buf.includes(Buffer.from(v, 'utf16le'))) hits.push(`${p}: ${v.slice(0, 12)}…`)
    }
  }
}
walk(data)
ok(hits.length === 0, `no file in the data folder holds the token${hits.length ? `: ${hits.join(', ')}` : ''}`)
console.log(`watch smoke passed (${requests.length} checks reached the server)`)
