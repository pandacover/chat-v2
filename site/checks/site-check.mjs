// node site/checks/site-check.mjs <playwright-core> <url> <outDir>: screenshots the site (full page, both themes,
// desktop and phone) in headless Edge, and checks the page's working parts.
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

for (const [label, viewport, scale] of [['desktop', { width: 1440, height: 900 }, 1], ['phone', { width: 390, height: 844 }, 2]]) {
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: scale, colorScheme: scheme })
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
    await page.goto(url, { waitUntil: 'networkidle' })
    ok((await page.evaluate(() => document.documentElement.dataset.theme)) === scheme, `${label}/${scheme}: System follows the OS`)
    // Scroll through so lazy images load and reveals run.
    const h = await page.evaluate(() => document.body.scrollHeight)
    for (let y = 0; y < h; y += 500) {
      await page.evaluate((y) => scrollTo(0, y), y)
      await sleep(120)
    }
    await sleep(900)
    const broken = await page.evaluate(() => [...document.images].filter((i) => i.checkVisibility() && (!i.complete || i.naturalWidth === 0)).map((i) => i.src))
    ok(broken.length === 0, `${label}/${scheme}: every visible image loaded ${broken.join(' ')}`)
    const shown = await page.evaluate(() => [...document.querySelectorAll('img[src*="/shots/"]')].filter((i) => i.checkVisibility()).map((i) => i.src.split('/').pop()))
    ok(shown.length > 0 && shown.every((s) => s.includes(`-${scheme}.`)), `${label}/${scheme}: only ${scheme} screenshots show (${shown.length})`)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    ok(overflow <= 0, `${label}/${scheme}: no sideways scroll (${overflow}px)`)
    await page.evaluate(() => scrollTo(0, 0))
    await sleep(300)
    await page.screenshot({ path: join(outDir, `${label}-${scheme}-top.png`) })
    await page.screenshot({ path: join(outDir, `${label}-${scheme}-full.png`), fullPage: true })

    if (label === 'desktop' && scheme === 'light') {
      // The tour's tabs swap the screenshot.
      await page.getByRole('tab', { name: "Scout's thread" }).click()
      await sleep(200)
      const tourShot = await page.evaluate(() => [...document.querySelectorAll('#tour img')].filter((i) => i.checkVisibility()).map((i) => i.src.split('/').pop()))
      ok(tourShot.length === 1 && tourShot[0] === 'browser-light.webp', `tour tab shows Scout's thread (${tourShot})`)
      // The theme switch overrides the OS, and is kept across a reload.
      await page.getByRole('radio', { name: 'Dark' }).first().click()
      ok((await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark', 'Dark switches the page to dark')
      await page.reload({ waitUntil: 'networkidle' })
      ok((await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark', 'Dark is kept after a reload')
      const links = await page.evaluate(() => [...document.querySelectorAll('[data-download]')].map((a) => `${a.dataset.download} ${a.getAttribute('href')}`))
      console.log('download links:', links.join(' | '))
      ok(links.length === 4 && links.every((l) => /github\.com\/pandacover\/chat-v2\//.test(l)), 'download buttons point at the GitHub releases')
    }
    ok(errors.length === 0, `${label}/${scheme}: no page errors ${errors.join(' ')}`)
    await ctx.close()
  }
}
await browser.close()
console.log(fails.length ? `${fails.length} FAILED` : 'all ok')
process.exit(fails.length ? 1 : 0)
