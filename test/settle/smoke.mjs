// Smoke test of settling quiet jobs, in the built app, hidden (CHAT_V2_HEADLESS=1), with a scripted
// model (smoke-query.ts): Tomo starts three jobs; they are aged two hours in chat.db (one left with
// news unread); Settled's Finish N finishes only the quiet ones, after a confirm; then, the third
// read, "tidy up my jobs" has Tomo finish it with finish_quiet_jobs. Captures go to <outDir>.
//
//   bun run build
//   node test/settle/smoke.mjs <playwright-core dir> [outDir]
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const [pwDir, outDir = join(tmpdir(), 'tomo-settle-smoke')] = process.argv.slice(2)
if (!pwDir) throw new Error('usage: node test/settle/smoke.mjs <playwright-core dir> [outDir]')
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const { _electron } = require(resolve(pwDir))
mkdirSync(outDir, { recursive: true })
const work = mkdtempSync(join(tmpdir(), 'tomo-settle-smoke-'))
const bundle = spawnSync('bun', ['build', join(repo, 'test/settle/smoke-query.ts'), '--target=node', '--format=cjs', '--external=electron', `--outfile=${join(work, 'q.cjs')}`], { stdio: 'inherit', shell: true })
if (bundle.status !== 0) throw new Error('bundling failed')
const data = join(work, 'data')
mkdirSync(data)
writeFileSync(join(data, 'config.json'), JSON.stringify({ titleModel: '', memoryModel: '' }))
const env = { ...process.env, CHAT_V2_HEADLESS: '1', CHAT_V2_FAKE_QUERY: join(work, 'q.cjs'), OPENAI_API_KEY: 'sk-test' }
delete env.ELECTRON_RUN_AS_NODE

const ok = (cond, what) => {
  if (!cond) throw new Error(`FAILED: ${what}`)
  console.log(`ok: ${what}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (f, what, ms = 15_000) => {
  const t0 = Date.now()
  while (!(await f())) {
    if (Date.now() - t0 > ms) ok(false, what)
    await sleep(80)
  }
  ok(true, what)
}
const launch = async () => {
  const app = await _electron.launch({ executablePath: require(join(repo, 'node_modules/electron')), args: [repo, `--user-data-dir=${data}`], env })
  const page = await app.firstWindow()
  await page.waitForSelector('textarea', { timeout: 30_000 })
  await sleep(600)
  return { app, page }
}
const statuses = () => {
  const db = new DatabaseSync(join(data, 'chat.db'))
  const rows = db.prepare('select title, status from jobs order by title').all()
  db.close()
  return Object.fromEntries(rows.map((r) => [r.title, r.status]))
}

let { app, page } = await launch()
const say = async (text) => {
  await page.locator('textarea').first().fill(text)
  await page.locator('textarea').first().press('Enter')
}
await say('start the jobs')
await until(async () => (await page.locator('.msg').allTextContents()).join(' ').includes('Started three jobs'), 'Tomo starts three jobs')
await sleep(3000)
await app.close()

// Two hours on. Gamma's thread has news the user hasn't seen.
const db = new DatabaseSync(join(data, 'chat.db'))
const old = Date.now() - 2 * 60 * 60 * 1000
db.prepare('update jobs set created_at = ?, updated_at = ?').run(old, old)
db.prepare('update sessions set updated_at = ?, activity_at = ?, read_at = ? where job_id is not null').run(old, old, old + 1)
db.prepare("update sessions set activity_at = ?, read_at = ? where job_id = (select id from jobs where title = 'Gamma job')").run(old + 10, old)
db.close()
ok(Object.values(statuses()).every((s) => s === 'open'), 'all three are open')

;({ app, page } = await launch())
const finish = page.locator('[data-settle]')
await until(() => finish.count().then((n) => n === 1), 'Settled offers to finish the quiet jobs')
ok((await finish.textContent()).trim() === 'Finish 2', `only the two quiet ones (${(await finish.textContent()).trim()})`)
for (const t of ['light', 'dark']) {
  await page.evaluate((t) => (document.documentElement.dataset.theme = t), t)
  const box = await page.locator('[data-section=settled]').boundingBox()
  const clip = { x: 0, y: Math.round(box.y - 40), width: Math.round(box.x + box.width + 12), height: Math.round(box.height + 60) }
  const shot = await app.evaluate(async ({ BrowserWindow }, clip) => {
    const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
    for (let i = 0; i < 6; i++) await w.webContents.capturePage()
    return (await w.webContents.capturePage(clip)).toPNG().toString('base64')
  }, clip)
  writeFileSync(join(outDir, `settled-${t}.png`), Buffer.from(shot, 'base64'))
}
await page.evaluate(() => (document.documentElement.dataset.theme = 'light'))
await finish.click()
await until(() => page.locator('[data-confirm]').count().then((n) => n === 1), 'it asks first')
const body = await page.locator('[data-confirm]').textContent()
ok(body.includes('Alpha job') && body.includes('Beta job') && !body.includes('Gamma job'), 'naming the jobs it would finish')
const png = await app.evaluate(async ({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
  for (let i = 0; i < 6; i++) await w.webContents.capturePage()
  return (await w.webContents.capturePage()).toPNG().toString('base64')
})
writeFileSync(join(outDir, 'confirm.png'), Buffer.from(png, 'base64'))
await page.locator('[data-confirm] button', { hasText: 'Finish 2' }).click()
await until(() => Promise.resolve(statuses()['Alpha job'] === 'done' && statuses()['Beta job'] === 'done'), 'confirmed, both are finished')
ok(statuses()['Gamma job'] === 'open', 'the one with unread news stays open')
await until(() => finish.count().then((n) => n === 0), 'and the button goes')

// Gamma read (it sits with the jobs that need you, for its news): Tomo settles it when asked.
await page.locator('[data-section=main] button', { hasText: 'Gamma job' }).first().click()
await sleep(800)
await page.locator('[data-primary-entry]').click()
await until(async () => (await page.locator('[data-primary-entry].on').count()) === 1, "back in Tomo's chat")
await say('please tidy up my jobs')
await until(() => Promise.resolve(statuses()['Gamma job'] === 'done'), 'asked to tidy up, Tomo finishes the last one')
await app.close()
console.log('settle smoke passed')
