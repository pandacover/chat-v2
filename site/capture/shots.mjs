// The website's product screenshots, taken in the real app, hidden, with a scripted model (site-query.ts),
// the fake computer platform and a mock web page: nothing reaches the desktop or the network.
//
//   bun run build                                   (in the repo, so out/ is current)
//   node site/capture/shots.mjs <playwright-core dir> <outDir> light
//   node site/capture/shots.mjs <playwright-core dir> <outDir> dark
//   python site/capture/crop.py <outDir> site/static/shots
//
// ONLY=settings (scene names, comma separated) runs some scenes. A failed scene saves zz-fail-*.png.
import { resolve } from 'node:path'
import { here, launch, sleep } from './lib.mjs'

const [pwDir, outDir, theme = 'light'] = process.argv.slice(2)
if (!pwDir || !outDir) throw new Error('usage: node site/capture/shots.mjs <playwright-core dir> <outDir> [light|dark]')
const s = await launch({ repo: resolve(here, '../..'), pwDir, outDir })
const { win } = s
const composer = () => win.locator('textarea').first()
const send = async (text) => {
  await composer().fill(text)
  await composer().press('Enter')
}
const until = async (f, what, ms = 20000) => {
  const t0 = Date.now()
  while (!(await f().catch(() => false))) {
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`)
    await sleep(100)
  }
}
const scene = async (name, f) => {
  if (process.env.ONLY && !process.env.ONLY.split(',').includes(name)) return
  try {
    await f()
  } catch (e) {
    console.log(`SCENE ${name} FAILED: ${String(e).split('\n')[0]}`)
    await s.capture(`zz-fail-${name}-${theme}`)
  }
}
const park = () => win.mouse.move(1100, 560)
const sidebarRow = (text) => win.locator('[data-row]').filter({ hasText: text }).locator('button.nav-item').first()

try {
  await win.evaluate(async () => {
    await window.api.settings.update({ elevenLabsKey: 'sk_test' })
    await window.api.bots.create({ name: 'Scout', avatar: 'tint:blue', instructions: 'You research things on the web and report back with sources.', model: 'claude-sonnet-5-5', modules: ['browser'] })
    await window.api.bots.create({ name: 'Otto', avatar: 'tint:green', instructions: 'You handle tasks on the computer: files, apps and settings.', model: 'claude-opus-5-5', modules: ['computer'] })
    await window.api.bots.create({ name: 'Quill', avatar: 'tint:warm', instructions: 'You write and edit: drafts, emails, summaries.', model: 'claude-fable-5-2', modules: [] })
  })
  await s.theme(theme)
  await sleep(1000)
  await s.capture(`home-${theme}`)

  await scene('handoff', async () => {
    await send('Find three quiet cafés near me with good wifi, and make me a comparison card.')
    await until(() => win.locator('[data-row]').filter({ hasText: 'Quiet cafés' }).count().then((n) => n > 0), 'the job row')
    await until(() => win.getByText('Scout found them').count().then((n) => n > 0), "Tomo's answer to the report", 40000)
    await sleep(1500)
    await s.capture(`tomo-chat-${theme}`)
  })

  await scene('voice', async () => {
    await win.keyboard.press('Control+m')
    await sleep(2200)
    await s.capture(`voice-${theme}`)
    await win.keyboard.press('Escape')
    await sleep(900)
  })

  await scene('job', async () => {
    await sidebarRow('Quiet cafés').click()
    await sleep(800)
    await win.locator('[data-job-bot="Scout"]').click()
    await park()
    await sleep(1200)
    await s.capture(`job-thread-${theme}`)
    await win.getByText('Café comparison').first().click()
    await park()
    await sleep(1500)
    await s.capture(`job-artifact-${theme}`)
  })

  await scene('approval', async () => {
    await win.locator('[data-primary-entry]').click()
    await sleep(600)
    await send('Delete the old installers in my Downloads folder.')
    await until(() => win.locator('[data-computer-wait="approval"]').count().then((n) => n > 0), 'the approval card', 40000)
    await sleep(1800)
    await s.capture(`approval-${theme}`)
    await sidebarRow('Tidy Downloads').click()
    await sleep(600)
    await win.locator('[data-job-bot="Otto"]').click()
    await park()
    await sleep(1500)
    await s.capture(`approval-thread-${theme}`)
    await win.locator('[data-computer-wait="approval"]').first().getByRole('button', { name: /Approve|Allow/ }).first().click()
    await sleep(1500)
  })

  await scene('teach', async () => {
    await win.locator('[data-primary-entry]').click()
    await sleep(600)
    await send('Show me how to turn on Night light.')
    await until(() => win.locator('[data-computer-wait]').count().then((n) => n > 0), 'the Show-me step', 40000)
    await sleep(1800)
    await s.capture(`teach-${theme}`)
    await sidebarRow('Night light').click()
    await sleep(600)
    await win.locator('[data-job-bot="Otto"]').click()
    await park()
    await sleep(1500)
    await s.capture(`teach-thread-${theme}`)
  })

  await scene('search', async () => {
    await win.keyboard.press('Control+k')
    await sleep(300)
    await win.keyboard.type('caf')
    await sleep(700)
    await s.capture(`search-${theme}`)
    await win.keyboard.press('Escape')
    await sleep(400)
  })

  await scene('settings', async () => {
    await win.keyboard.press('Control+,')
    await sleep(600)
    for (const tab of ['Bots', 'Connections', 'Model', 'Usage', 'Appearance', 'Memory']) {
      await win.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: tab }).click()
      await sleep(500)
      if (tab === 'Bots') {
        await win.evaluate(() => [...document.querySelectorAll('[aria-label="Settings"] button')].find((b) => b.textContent.trim().endsWith('Scout'))?.click())
        await sleep(500)
      }
      await s.capture(`settings-${tab.toLowerCase()}-${theme}`)
    }
    await win.keyboard.press('Escape')
    await sleep(400)
  })
} catch (e) {
  console.error('FAILED', e)
  console.error(s.log.slice(-40).join('\n'))
  await s.capture(`zz-failure-${theme}`)
} finally {
  console.log('page errors:', s.errors.length ? s.errors.join('\n') : 'none')
  await s.close()
}
