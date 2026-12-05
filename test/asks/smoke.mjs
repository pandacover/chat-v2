// Smoke test of the cards bots wait on (shared/asks.ts), in the built app, hidden
// (CHAT_V2_HEADLESS=1), with a scripted model (smoke-query.ts): a choice with previews, answered by
// a pick; a secret typed into its private card; a secret pasted into the composer by mistake (saved
// privately, never posted); Settings › Secrets. Then every file in the data folder, and the page,
// are searched for the secrets' values: neither may appear anywhere. Captures go to <outDir>.
//
//   bun run build
//   node test/asks/smoke.mjs <playwright-core dir> [outDir]
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [pwDir, outDir = join(tmpdir(), 'tomo-asks-smoke')] = process.argv.slice(2)
if (!pwDir) throw new Error('usage: node test/asks/smoke.mjs <playwright-core dir> [outDir]')
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const { _electron } = require(resolve(pwDir))
mkdirSync(outDir, { recursive: true })

const work = mkdtempSync(join(tmpdir(), 'tomo-asks-smoke-'))
const bundle = spawnSync('bun', ['build', join(repo, 'test/asks/smoke-query.ts'), '--target=node', '--format=cjs', '--external=electron', `--outfile=${join(work, 'smoke-query.cjs')}`], { stdio: 'inherit', shell: true })
if (bundle.status !== 0) throw new Error('bundling smoke-query failed')
const data = join(work, 'data')
mkdirSync(data)
writeFileSync(join(data, 'config.json'), JSON.stringify({ titleModel: '', memoryModel: '' }))

// Longer than any step line's clip, so a cut-off prefix would show too.
const TOKEN = 'ghp_CANARY_' + 'x9'.repeat(30) + '_END'
const PIN = 'PINCANARY7731'
const env = { ...process.env, CHAT_V2_HEADLESS: '1', CHAT_V2_FAKE_QUERY: join(work, 'smoke-query.cjs'), OPENAI_API_KEY: 'sk-test' }
delete env.ELECTRON_RUN_AS_NODE
const app = await _electron.launch({ executablePath: require(join(repo, 'node_modules/electron')), args: [repo, `--user-data-dir=${data}`], env })
const log = []
app.process().stdout.on('data', (d) => log.push(...d.toString().split('\n').filter(Boolean)))
app.process().stderr.on('data', (d) => log.push(...d.toString().split('\n').filter(Boolean)))

const ok = (cond, what) => {
  if (!cond) throw new Error(`FAILED: ${what}\n--- app output ---\n${log.slice(-60).join('\n')}`)
  console.log(`ok: ${what}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (f, what, ms = 10_000) => {
  const t0 = Date.now()
  while (!(await f())) {
    if (Date.now() - t0 > ms) {
      const shown = await page.evaluate(() => [...document.querySelectorAll('.msg')].slice(-3).map((m) => m.textContent ?? '').join(' | ')).catch(() => '')
      ok(false, `${what}
--- last messages ---
${shown.slice(-1200)}`)
    }
    await sleep(50)
  }
  ok(true, what)
}
const win = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.id)
const frames = async (n = 6) => {
  for (let i = 0; i < n; i++) {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.webContents.capturePage())
    await sleep(120)
  }
}
/** The card (or the whole window), in both themes. */
const shots = async (name, selector) => {
  for (const t of ['light', 'dark']) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), t)
    await page.mouse.move(2, 2)
    await frames()
    const b = selector ? await page.locator(selector).first().boundingBox() : null
    const clip = b ? { x: Math.round(b.x - 16), y: Math.round(b.y - 16), width: Math.round(b.width + 32), height: Math.round(b.height + 32) } : undefined
    const png = await app.evaluate(async ({ BrowserWindow }, clip) => {
      const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
      return (await w.webContents.capturePage(clip)).toPNG().toString('base64')
    }, clip)
    writeFileSync(join(outDir, `${name}-${t}.png`), Buffer.from(png, 'base64'))
  }
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'))
}
const say = async (text) => {
  const box = page.locator('textarea').first()
  await box.fill(text)
  await box.press('Enter')
}
const lastReply = () => page.evaluate(() => [...document.querySelectorAll('[data-role="assistant"], .msg')].map((m) => m.textContent ?? '').join('\n'))

const page = await app.firstWindow()
await page.waitForSelector('textarea', { timeout: 30_000 })
await sleep(600)
void win

// 1. A choice, with previews.
await say('Please pick a layout for the pricing page')
await until(() => page.locator('[data-ask=choice]').count().then((n) => n === 1), 'a choice card shows in the reply')
ok((await page.locator('[data-option]').count()) === 3, 'with its three options')
ok(await page.locator('[data-ask-send]').isDisabled(), 'Send waits for a pick')
await shots('1-choice', '[data-ask=choice]')
await page.locator('[data-option="One table"]').hover()
await sleep(150)
ok((await page.locator('[data-ask=choice] pre').textContent()).includes('Projects'), "hovering an option shows its preview")
await page.locator('[data-option="One table"]').click()
await page.locator('[data-ask-note]').fill('keep it short')
await shots('2-picked', '[data-ask=choice]')
await page.keyboard.press('Escape')
await sleep(200)
ok((await page.locator('[data-ask=choice]').count()) === 1, 'Escape does not answer it')
await page.locator('[data-ask-send]').click()
await until(() => lastReply().then((t) => t.includes('The user chose: One table') && t.includes('keep it short')), 'the pick and the note reach the bot')
await until(() => page.locator('[data-ask]').count().then((n) => n === 0), 'and the card goes')

// 2. A choice answered in the composer instead.
await say('pick a layout again')
await until(() => page.locator('[data-ask=choice]').count().then((n) => n === 1), 'a second choice card')
await say('Neither, use cards in a row')
await until(() => lastReply().then((t) => t.includes('answered in their own words') && t.includes('cards in a row')), 'words typed in the composer answer it')

// 3. A secret in its private card.
await say('I need my token for the PR')
await until(() => page.locator('[data-ask=secret]').count().then((n) => n === 1), 'a secret card shows')
ok((await page.locator('textarea').first().getAttribute('placeholder'))?.includes('private card'), 'the composer says to type it in the card')
ok((await page.locator('[data-secret-input]').getAttribute('type')) === 'password', 'its box hides what is typed')
await page.locator('[data-secret-input]').fill(TOKEN)
await shots('3-secret', '[data-ask=secret]')
await page.locator('[data-ask-send]').click()
await until(() => lastReply().then((t) => t.includes('{{secret:github-token}}')), 'the bot gets the placeholder')

// 4. A word in the composer is a reply, not a secret; a secret pasted there by mistake is saved privately.
await say('I need my pin')
await until(() => page.locator('[data-ask=secret]').count().then((n) => n === 1), 'a secret card for the PIN')
await say('nevermind')
await until(() => lastReply().then((t) => t.includes("didn't enter it, and said: nevermind")), '"nevermind" is taken as a reply, not saved as the secret')
await say('and I need my pin too')
await until(() => page.locator('[data-ask=secret]').count().then((n) => n === 1), 'a second secret card')
await say(PIN)
await until(() => lastReply().then((t) => t.includes('{{secret:bank-pin}}')), 'a token pasted in the composer is saved privately instead')

// 4b. A job's thread asks for a secret while the user is in Tomo's chat: the card shows above the composer.
const BANK = 'BankPass#2026_CANARY'
await say('start a bank login job')
await until(() => page.locator('[data-ask-elsewhere] [data-ask=secret]').count().then((n) => n === 1), "a job's secret card shows above Tomo's composer", 20_000)
ok((await page.locator('textarea').first().getAttribute('placeholder'))?.includes('private card'), 'and the composer says to type it in the card')
ok(await page.locator('[data-ask-elsewhere] [data-secret-input]').evaluate((e) => e === document.activeElement), 'its box has focus')
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.setSize(820, 760))
await sleep(500)
await shots('6-secret-elsewhere-narrow', '[data-ask-elsewhere]')
await page.locator('textarea').first().focus()
await say('cancel')
await until(() => lastReply().then((t) => t.includes('You said: cancel')), '"cancel" typed to Tomo stays a message to Tomo')
ok((await page.locator('[data-ask-elsewhere] [data-ask=secret]').count()) === 1, "and the job's card still waits")
await page.locator('textarea').first().focus()
await say(BANK)
await until(() => page.locator('[data-ask-elsewhere]').count().then((n) => n === 0), "the password pasted into Tomo's composer goes to the job's card")
ok(!(await lastReply()).includes(BANK), "and isn't posted in Tomo's chat")
await say('pick a layout, narrow')
await until(() => page.locator('[data-ask=choice]').count().then((n) => n === 1), 'a choice card in a narrow window')
await shots('7-choice-narrow', '[data-ask=choice]')
await page.locator('[data-ask-decline]').click()
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.setSize(1280, 840))
await sleep(400)

await say('what secrets do I have')
await until(() => lastReply().then((t) => t.includes('github-token') && t.includes('bank-pin') && t.includes('bank-password')), 'list_secrets names all three')

// 5. Tomo changes settings, each on the user's OK.
const approval = '[data-computer-wait=approval]'
const approve = async () => {
  await sleep(900) // Approve arms after a beat.
  await page.locator(`${approval} .cu-btn.primary`).click()
}
await say('make it dark please')
await until(() => page.locator(approval).count().then((n) => n === 1), 'changing the theme asks first')
ok((await page.locator(approval).textContent()).includes('theme to dark'), 'and the card says what changes')
ok((await page.evaluate(() => document.documentElement.dataset.theme)) !== 'dark', 'nothing changed before the OK')
await approve()
await until(() => page.evaluate(() => document.documentElement.dataset.theme === 'dark'), 'approved, the window turns dark')
await say('connect the github server')
await until(() => page.locator(approval).count().then((n) => n === 1), 'connecting a server asks first')
const card = await page.locator(approval).textContent()
ok(card.includes('npx -y @modelcontextprotocol/server-github'), 'the card shows the exact command that would run')
ok(card.includes('GITHUB_PERSONAL_ACCESS_TOKEN = «github-token»') && !card.includes(TOKEN.slice(0, 12)), 'and the token by its name, never its value')
await shots('5-mcp-approval', approval)
await approve()
await until(() => lastReply().then((t) => t.includes('Connected github')), 'approved, the server is connected')
await say('now remove the github server')
await until(() => page.locator(approval).count().then((n) => n === 1), 'removing it asks too')
await page.locator(`${approval} .cu-btn.line`).click()
await until(() => lastReply().then((t) => t.includes("didn't approve")), 'denied, nothing changes')
const mcpFile = readFileSync(join(data, 'mcp.json'), 'utf8')
ok(mcpFile.includes('"github"') && mcpFile.includes('GITHUB_PERSONAL_ACCESS_TOKEN'), 'mcp.json keeps the server')
await page.evaluate(() => (document.documentElement.dataset.theme = 'light'))

// 6. Settings › Secrets.
await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,')
await page.locator('button', { hasText: 'Secrets' }).first().click()
await until(() => page.locator('[data-secret]').count().then((n) => n === 3), 'Settings › Secrets lists all three')
await shots('4-settings', '#settings-secrets')

// 7. Nowhere in the page or the data folder.
const html = await page.evaluate(() => document.documentElement.outerHTML)
ok(!html.includes(TOKEN) && !html.includes(PIN) && !html.includes(BANK), 'the page holds no value')
await app.close()
const hits = []
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p)
    else if (st.size < 200 * 1024 * 1024) {
      const buf = readFileSync(p)
      for (const v of [TOKEN, PIN, BANK, TOKEN.slice(0, 24)]) if (buf.includes(v) || buf.includes(Buffer.from(v, 'utf16le'))) hits.push(`${p}: ${v.slice(0, 12)}…`)
    }
  }
}
walk(data)
ok(hits.length === 0, `no file in the data folder holds a value${hits.length ? `: ${hits.join(', ')}` : ''}`)
console.log('asks smoke passed')
