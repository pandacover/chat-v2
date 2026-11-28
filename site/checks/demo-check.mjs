// node site/checks/demo-check.mjs <playwright-core> <url> <outDir>: plays the hero demo's paths in headless Edge.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [pwDir, url, outDir] = process.argv.slice(2)
const require = createRequire(import.meta.url)
const { chromium } = require(resolve(pwDir))
mkdirSync(outDir, { recursive: true })
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const fails = []
const ok = (cond, what) => {
  console.log(`${cond ? 'ok' : 'FAIL'}: ${what}`)
  if (!cond) fails.push(what)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

for (const scheme of ['light', 'dark']) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: scheme })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  await page.goto(url, { waitUntil: 'networkidle' })
  const hero = page.locator('section').first()
  const chip = (t) => hero.getByRole('button', { name: t })
  const thread = page.locator('[aria-live="polite"]')
  const waitText = async (t, ms = 20000, what = t) => {
    try {
      await thread.getByText(t).first().waitFor({ timeout: ms })
      ok(true, `${scheme}: ${what}`)
    } catch {
      ok(false, `${scheme}: ${what}`)
    }
  }
  const shot = (n) => hero.screenshot({ path: join(outDir, `${n}-${scheme}.png`) })

  if (scheme === 'light') await shot('0-home')

  // Cafés: the handoff, the bot at work in the sidebar, the report, the card's preview.
  await chip('Find three quiet cafés near me with good wifi').click()
  await waitText('Scout\'s on it', 5000, 'Tomo hands the cafés to Scout')
  await page.waitForTimeout(1200)
  ok(await page.locator('aside[aria-label="Bots and jobs"]').getByText('Working').isVisible(), `${scheme}: Scout shows Working in the sidebar`)
  if (scheme === 'light') await shot('1-working')
  await waitText('Scout found them', 20000, "Tomo answers Scout's report")
  ok(await page.locator('aside[aria-label="Bots and jobs"]').getByText('Done').isVisible(), `${scheme}: Scout shows Done`)
  await thread.getByRole('button', { name: /Café comparison/ }).click()
  await sleep(500)
  ok(await thread.getByText('Northside Roasters').nth(1).isVisible(), `${scheme}: the comparison card opens`)
  await sleep(400)
  await shot('2-cafes')
  ok(!(await chip('Find three quiet cafés near me with good wifi').count()), `${scheme}: a played suggestion leaves the list`)

  // Downloads: the approval card, answered with Ctrl+Enter.
  await chip('Clear the old installers out of my Downloads').click()
  await thread.getByText('Needs your OK').waitFor({ timeout: 15000 })
  ok(await page.locator('aside[aria-label="Bots and jobs"]').getByText('Waiting for you').isVisible(), `${scheme}: Otto shows Waiting for you`)
  await sleep(500)
  await shot('3-approval')
  await page.keyboard.press('Control+Enter')
  await waitText('Done: Otto cleared', 15000, 'Ctrl+Enter approves, and Otto deletes them')

  // New topic: a clean chat and the full list again.
  await hero.getByRole('button', { name: 'New topic' }).last().click()
  await sleep(600)
  ok((await thread.count()) === 0 && (await chip('Find three quiet cafés near me with good wifi').count()) === 1, `${scheme}: New topic starts over`)

  // Deny.
  await chip('Clear the old installers out of my Downloads').click()
  await thread.getByText('Needs your OK').waitFor({ timeout: 15000 })
  await thread.getByRole('button', { name: /Deny/ }).click()
  await waitText('Left them alone', 10000, 'Deny leaves the files')

  // Show me: Done through both steps.
  await chip('Show me how to turn on Night light').click()
  await thread.getByRole('button', { name: 'Done' }).waitFor({ timeout: 15000 })
  await sleep(400)
  await shot('4-teach')
  await thread.getByRole('button', { name: 'Done' }).click()
  await thread.getByText('Switch on Night light').waitFor({ timeout: 5000 })
  await thread.getByRole('button', { name: 'Done' }).click()
  await waitText("Night light's on", 10000, 'Done twice finishes the walkthrough')

  // Email.
  await chip('Draft a thank-you email to my landlord').click()
  await waitText("Quill's draft is ready", 20000, 'Quill drafts the email')

  // Free text, typed: an honest answer naming the bot.
  const input = page.locator('#demo-input')
  await input.fill('Find flights to Lisbon in March')
  await input.press('Enter')
  await waitText('to Scout', 10000, 'free text: Tomo says Scout would take it')
  ok(await input.evaluate((el) => document.activeElement === el), `${scheme}: the caret stays in the composer`)
  await input.fill("what's 15% of 80?")
  await input.press('Enter')
  await waitText("I'd answer that one myself", 10000, 'free text: a quick question stays with Tomo')

  // Stop mid-job.
  await hero.getByRole('button', { name: 'New topic' }).last().click()
  await chip('Find three quiet cafés near me with good wifi').click()
  await thread.getByText('Opening localguide.com').waitFor({ timeout: 8000 })
  await hero.getByRole('button', { name: 'Stop' }).click()
  await sleep(1500)
  ok((await thread.getByText(/Reading reviews|Checking wifi/).count()) === 0 && (await hero.getByRole('button', { name: 'Send' }).count()) === 1, `${scheme}: Stop ends the job`)
  ok(!(await page.locator('aside[aria-label="Bots and jobs"]').getByText('Working').count()), `${scheme}: nobody shows Working after Stop`)
  await sleep(4000)
  ok((await thread.getByText('Scout found them').count()) === 0, `${scheme}: nothing arrives after Stop`)

  ok(errors.length === 0, `${scheme}: no page errors ${errors.join(' ')}`)
  await ctx.close()
}

// Phone: the demo fits without the sidebar.
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })
const page = await ctx.newPage()
await page.goto(url, { waitUntil: 'networkidle' })
await page.locator('section').first().getByRole('button', { name: 'Clear the old installers out of my Downloads' }).click()
await page.getByText('Needs your OK').waitFor({ timeout: 15000 })
await sleep(500)
ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, 'phone: no sideways scroll with the demo open')
await page.locator('section').first().screenshot({ path: join(outDir, '5-phone.png') })
await ctx.close()

await browser.close()
console.log(fails.length ? `${fails.length} FAILED` : 'all ok')
process.exit(fails.length ? 1 : 0)
