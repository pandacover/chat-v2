// How fast each user action shows on screen: the time from the action to the first change it makes
// in the page (time to first visual feedback). Run it on two commits, on the same machine.
//
//   bun install && bun run build
//   node scripts/bench/feedback.mjs <playwright-core dir> [--label name] [--reps 5] [--delays 0,150]
//
// Linux needs a display: xvfb-run -a node …
//
// The app runs hidden on a fresh data folder, with the model replaced by the local stand-in
// (mock-model.mjs), so no time is the model's. Each action is done from inside the page (a click,
// a key, a paste) and timed there, with performance.now(), until the page shows what the action
// asked for: the new title, the message in the chat, the chip of a file, the row gone. That is the
// first frame the user could see it in, give or take one frame of paint.
//
// `--delays` runs everything again with that many milliseconds added to every call into the main
// process (each handler of ipcMain.handle waits first): a stand-in for a busy main process or a slow
// disk, where waiting on a round trip shows. 0 is the app as it is.
//
// Results go to bench/results/feedback-<label>.json, and a table to stdout.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cpus, platform, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REPLY, startMock } from './mock-model.mjs'

const args = process.argv.slice(2)
const pwDir = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'))
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
if (!pwDir) throw new Error('usage: node scripts/bench/feedback.mjs <playwright-core dir> [--label name] [--reps 5] [--delays 0,150]')
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const { _electron } = require(resolve(pwDir))
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim()
const label = opt('label', git('rev-parse', '--abbrev-ref', 'HEAD').replace(/[^\w.-]+/g, '-'))
const REPS = Number(opt('reps', '5'))
const DELAYS = opt('delays', '0,150').split(',').map(Number)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.error('[feedback]', ...a)
const round = (x) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10)
const median = (xs) => {
  const s = xs.filter((x) => x !== null).sort((a, b) => a - b)
  return s.length === 0 ? null : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}

// Runs `act` in the page and resolves to the milliseconds until `done()` holds (null after 5 s).
const HELPER = `(act, done) => new Promise((resolve) => {
  let over = false
  const t0 = performance.now()
  const check = () => {
    if (over) return
    let ok = false
    try { ok = done() } catch {}
    if (!ok) return
    over = true
    obs.disconnect()
    clearTimeout(timer)
    resolve(performance.now() - t0)
  }
  const obs = new MutationObserver(check)
  obs.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true })
  const timer = setTimeout(() => { over = true; obs.disconnect(); resolve(null) }, 5000)
  act()
  check()
})`
// Shared page-side helpers, given to every action.
const LIB = `
  const rows = () => [...document.querySelectorAll('.chat-row')]
  const rowOf = (title) => rows().find((r) => r.querySelector('.nav-item')?.textContent?.trim() === title)
  const typeInto = (el, value) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const enter = (el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  const composer = () => document.querySelector('textarea')
  const userTexts = () => [...document.querySelectorAll('[data-user-text]')].map((e) => e.textContent)
  const label = (el, text) => [...el.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === text)
`
const time = (page, act, done) => page.evaluate(`(() => { ${LIB} return (${HELPER})(() => { ${act} }, () => ${done}) })()`)

const results = {
  label,
  commit: git('rev-parse', 'HEAD'),
  date: new Date().toISOString(),
  machine: { platform: platform(), cpus: cpus().length, cpu: cpus()[0]?.model },
  reps: REPS,
  delays: {}
}

const mock = await startMock()
const data = mkdtempSync(join(tmpdir(), 'tomo-feedback-'))
writeFileSync(join(data, 'config.json'), JSON.stringify({ auth: 'apiKey', titleModel: '', memoryModel: '' }))
const env = { ...process.env, CHAT_V2_HEADLESS: '1', OPENAI_BASE_URL: `${mock.url}/v1`, OPENAI_API_KEY: 'bench', ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: 'bench' }
delete env.ELECTRON_RUN_AS_NODE
const electronPath = require(join(repo, 'node_modules/electron'))
const app = await _electron.launch({ executablePath: electronPath, args: [repo, `--user-data-dir=${data}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])], env })
const page = await app.firstWindow()
await page.setViewportSize({ width: 1280, height: 860 }).catch(() => {})
await page.locator('textarea').first().waitFor({ timeout: 30_000 })

// Every invoke handler waits `globalThis.__benchDelay` ms first (Electron keeps them in a map).
await app.evaluate(({ ipcMain }) => {
  globalThis.__benchDelay = 0
  for (const [channel, handler] of ipcMain._invokeHandlers) {
    ipcMain._invokeHandlers.set(channel, async (...a) => {
      if (globalThis.__benchDelay) await new Promise((r) => setTimeout(r, globalThis.__benchDelay))
      return handler(...a)
    })
  }
})
const setDelay = (ms) => app.evaluate((_, ms) => (globalThis.__benchDelay = ms), ms)

// Jobs to act on: Bench 1…8, each a thread with one exchange (for edit and regenerate).
const JOBS = 8
await page.evaluate(async (n) => {
  for (let i = 1; i <= n; i++) {
    const view = await window.api.sessions.create()
    await window.api.sessions.rename(view.session.id, `Bench ${i}`)
  }
  // Every section of the sidebar unfolded, so a row that moves (pinned, finished) stays in sight.
  localStorage.setItem('tomo:sidebar-sections', JSON.stringify({ pinned: true, working: true, settled: true }))
}, JOBS)
await page.reload()
await page.locator('textarea').first().waitFor({ timeout: 30_000 })
await sleep(500)

/** Waits until no reply streams and the composer shows Send, for the next action. */
const idle = async (extra = 0) => {
  await page.waitForFunction(() => ![...document.querySelectorAll('span.sr-only')].some((s) => s.textContent?.trim() === 'Stop'), null, { timeout: 15_000 }).catch(() => {})
  await sleep(250 + extra)
}
const openRow = async (title) => {
  await page.evaluate(`(() => { ${LIB} rowOf(${JSON.stringify(title)})?.querySelector('.nav-item')?.click() })()`)
  await page.waitForFunction((t) => [...document.querySelectorAll('.chat-row .nav-item.on')].some((b) => b.textContent?.trim() === t), title, { timeout: 10_000 })
  await idle()
}

let n = 0
for (const delay of DELAYS) {
  log(`delay ${delay} ms`)
  await setDelay(delay)
  const wait = () => idle(delay * 4)
  const times = {}
  const add = (name, ms) => (times[name] ??= []).push(round(ms))

  for (let r = 0; r < REPS; r++) {
    const a = `Bench ${(r % (JOBS / 2)) * 2 + 1}`
    const b = `Bench ${(r % (JOBS / 2)) * 2 + 2}`
    // Opening a job from the sidebar: until the row shows it open.
    await openRow(b)
    add('open job', await time(page, `rowOf(${JSON.stringify(a)}).querySelector('.nav-item').click()`, `rowOf(${JSON.stringify(a)})?.querySelector('.nav-item.on')`))
    await wait()

    // Sending in a job's thread: until the message shows in the chat.
    const text = `Feedback ${++n}`
    add('send (job thread)', await time(page, `const c = composer(); typeInto(c, ${JSON.stringify(text)}); enter(c)`, `userTexts().includes(${JSON.stringify(text)})`))
    await wait()

    // Editing that message: until the new text shows.
    const edited = `Edited ${n}`
    add(
      'edit message',
      await time(
        page,
        `const all = [...document.querySelectorAll('[data-user-text]')]; const msg = all[all.length - 1].closest('.msg') ?? all[all.length - 1].parentElement.parentElement.parentElement;
         label(msg, 'Edit · makes a branch').click()`,
        `document.querySelector('.msg textarea')`
      ).then(async () => {
        await sleep(50)
        return time(
          page,
          `const t = document.querySelector('.msg textarea'); typeInto(t, ${JSON.stringify(edited)}); [...document.querySelectorAll('[data-edit-actions] button')].find((x) => x.textContent.trim() === 'Send').click()`,
          `userTexts().includes(${JSON.stringify(edited)})`
        )
      })
    )
    await wait()

    // Regenerating the reply: until the old reply gives way (a new one starts).
    add(
      'regenerate',
      await time(
        page,
        `const replies = document.querySelectorAll('[data-reply-scope]'); window.__old = replies[replies.length - 1]; label(window.__old, 'Regenerate · makes a branch').click()`,
        `!window.__old.isConnected || !window.__old.textContent.includes(${JSON.stringify(REPLY)})`
      )
    )
    await wait()

    // Renaming in the sidebar (Enter in the field): until the row shows the new title.
    const title = `Renamed ${n}`
    await page.evaluate(`(() => { ${LIB} rowOf(${JSON.stringify(a)}).querySelector('.nav-item').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })()`)
    await page.waitForSelector('.chat-row input')
    add('rename job', await time(page, `const i = document.querySelector('.chat-row input'); typeInto(i, ${JSON.stringify(title)}); enter(i)`, `rowOf(${JSON.stringify(title)})?.querySelector('.nav-item')`))
    await wait()
    await page.evaluate(async ([from, to]) => {
      const s = (await window.api.sessions.list()).find((x) => x.title === from)
      if (s) await window.api.sessions.rename(s.id, to)
    }, [title, a])

    // Pinning and unpinning: until the pin's button says the other thing.
    for (const [name, now, next] of [
      ['pin job', 'Pin job', 'Unpin job'],
      ['unpin job', 'Unpin job', 'Pin job']
    ])
      add(name, await time(page, `label(rowOf(${JSON.stringify(b)}), ${JSON.stringify(now)}).click()`, `label(rowOf(${JSON.stringify(b)}), ${JSON.stringify(next)})`)), await wait()

    // Mark finished, then reopen.
    for (const [name, now, next] of [
      ['mark job finished', 'Mark finished', 'Reopen'],
      ['reopen job', 'Reopen', 'Mark finished']
    ])
      add(name, await time(page, `label(rowOf(${JSON.stringify(b)}), ${JSON.stringify(now)}).click()`, `label(rowOf(${JSON.stringify(b)}), ${JSON.stringify(next)})`)), await wait()

    // The window's pin (always on top), on and off.
    for (const name of ['keep window on top', 'unpin window'])
      add(
        name,
        await time(
          page,
          `window.__top = document.querySelector('[data-bar-actions] button[aria-pressed]') ?? [...document.querySelectorAll('button[aria-pressed]')].find((x) => /on top|Unpin window/.test(x.getAttribute('aria-label') ?? '')); window.__was = window.__top.getAttribute('aria-pressed'); window.__top.click()`,
          `document.querySelector('button[aria-pressed]') && [...document.querySelectorAll('button[aria-pressed]')].some((x) => x.getAttribute('aria-pressed') !== window.__was && /on top|Unpin window/.test(x.getAttribute('aria-label') ?? ''))`
        )
      ),
        await wait()

    // Switching the model of the job: until the picker shows the new one.
    await page.evaluate(() => document.querySelector('[data-model-picker] > button')?.click())
    if (await page.waitForSelector('[data-model-picker] [role=option]', { timeout: 5000 }).catch(() => null)) {
      add(
        'switch model',
        await time(
          page,
          `const opts = [...document.querySelectorAll('[data-model-picker] [role=option]')]; const pick = opts.find((o) => o.getAttribute('aria-selected') !== 'true'); window.__model = pick.querySelector('span span').textContent.trim(); pick.querySelector('button').click()`,
          `document.querySelector('[data-model-picker] > button span')?.textContent.trim() === window.__model`
        )
      )
      await wait()
    }

    // Pasting a 2 MB file into the composer: until its chip shows.
    add(
      'attach file',
      await time(
        page,
        `const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(2 * 1024 * 1024)], 'bench-${n}.bin', { type: 'application/octet-stream' }));
         composer().dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))`,
        `document.body.textContent.includes('bench-${n}.bin')`
      )
    )
    await wait()
    await page.evaluate(`(() => { ${LIB} const c = composer(); typeInto(c, '') })()`)
    await page.evaluate(() => {
      for (const b of document.querySelectorAll('button[aria-label^="Remove"]')) b.click()
    })
    await wait()

    // Deleting a job (after its confirm): until its row is gone. A new one takes its place.
    await page.evaluate(async (i) => {
      const view = await window.api.sessions.create()
      await window.api.sessions.rename(view.session.id, `Doomed ${i}`)
    }, n)
    await page.reload()
    await page.locator('textarea').first().waitFor({ timeout: 30_000 })
    await wait()
    const doomed = `Doomed ${n}`
    await page.evaluate(`(() => { ${LIB} label(rowOf(${JSON.stringify(doomed)}), 'Delete').click() })()`)
    await page.waitForFunction(() => [...document.querySelectorAll('.chat-row button')].some((x) => x.textContent.trim() === 'Delete'))
    add('delete job', await time(page, `[...document.querySelectorAll('.chat-row button')].find((x) => x.textContent.trim() === 'Delete').click()`, `!rowOf(${JSON.stringify(doomed)}) && !rows().some((r) => r.textContent.includes('Delete this job?'))`))
    await wait()

    // Sending to Tomo (the primary's conversation): until the message shows.
    await page.evaluate(() => document.querySelector('[data-primary-entry]')?.click())
    await idle()
    const said = `To Tomo ${n}`
    add('send (Tomo)', await time(page, `const c = composer(); typeInto(c, ${JSON.stringify(said)}); enter(c)`, `userTexts().includes(${JSON.stringify(said)})`))
    await wait()
    log(`  rep ${r + 1}/${REPS}`)
  }
  results.delays[delay] = Object.fromEntries(Object.entries(times).map(([k, xs]) => [k, { median: round(median(xs)), runs: xs }]))
}

await app.close()
await mock.close()
rmSync(data, { recursive: true, force: true })

mkdirSync(join(repo, 'bench/results'), { recursive: true })
const file = join(repo, 'bench/results', `feedback-${label}.json`)
writeFileSync(file, JSON.stringify(results, null, 2) + '\n')
const names = Object.keys(results.delays[DELAYS[0]] ?? {})
console.log(`| action | ${DELAYS.map((d) => `+${d} ms per call`).join(' | ')} |`)
console.log(`| --- | ${DELAYS.map(() => '---').join(' | ')} |`)
for (const k of names) console.log(`| ${k} | ${DELAYS.map((d) => results.delays[d][k]?.median ?? 'n/a').join(' | ')} |`)
log(`saved ${file}`)
