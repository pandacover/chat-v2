// Renders the social card: node site/capture/og.mjs <playwright-core dir>. Writes site/static/og.png
// (1200x630) from og.html, in headless Edge or Chrome.
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [pwDir] = process.argv.slice(2)
if (!pwDir) throw new Error('usage: node site/capture/og.mjs <playwright-core dir>')
const here = dirname(fileURLToPath(import.meta.url))
const { chromium } = createRequire(import.meta.url)(resolve(pwDir))
const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome', headless: true })
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } })
await page.goto(pathToFileURL(join(here, 'og.html')).href, { waitUntil: 'networkidle' })
await page.evaluate(() => document.fonts.ready)
const out = join(here, '..', 'static', 'og.png')
await page.screenshot({ path: out })
await browser.close()
console.log('wrote', out)
