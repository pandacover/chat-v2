// The launcher for shots.mjs: the built app, hidden, with the scripted model, the
// fake computer platform, a mock ElevenLabs and a mock web page. Window 1440x900 CSS px at 2x.
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const here = dirname(fileURLToPath(import.meta.url))
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function launch({ repo, pwDir, outDir, width = 1440, height = 900, scale = 2 }) {
  repo = resolve(repo)
  const require = createRequire(import.meta.url)
  const { _electron } = require(resolve(pwDir))
  mkdirSync(outDir, { recursive: true })
  const work = mkdtempSync(join(tmpdir(), 'tomo-site-shots-'))
  for (const [src, name] of [
    [join(here, 'site-query.ts'), 'site-query'],
    [join(repo, 'test/computer/e2e-platform.ts'), 'e2e-platform']
  ]) {
    const r = spawnSync('bun', ['build', src, '--target=node', '--format=cjs', '--external=electron', `--outfile=${join(work, `${name}.cjs`)}`], { stdio: 'inherit', shell: true })
    if (r.status !== 0) throw new Error(`bundling ${name} failed`)
  }
  const page = readFileSync(join(here, 'page.html'))
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/page')) {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(page)
      return
    }
    req.resume()
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ text: 'Find three quiet cafés near me with good wifi.' }))
    })
  }).listen(0)
  await new Promise((r) => server.once('listening', r))
  const port = server.address().port
  const data = join(work, 'data')
  mkdirSync(data)
  writeFileSync(join(data, 'config.json'), JSON.stringify({ titleModel: '', memoryModel: '' }))
  const env = {
    ...process.env,
    CHAT_V2_HEADLESS: '1',
    CHAT_V2_FAKE_QUERY: join(work, 'site-query.cjs'),
    CHAT_V2_FAKE_COMPUTER: join(work, 'e2e-platform.cjs'),
    ELEVENLABS_BASE_URL: `http://127.0.0.1:${port}`,
    SITE_SHOTS_PAGE: `http://127.0.0.1:${port}/page`
  }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({
    executablePath: require(join(repo, 'node_modules/electron')),
    args: [repo, `--user-data-dir=${data}`, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    env
  })
  const log = []
  app.process().stdout.on('data', (d) => log.push(...d.toString().split('\n').filter(Boolean)))
  app.process().stderr.on('data', (d) => log.push(...d.toString().split('\n').filter(Boolean)))
  const errors = []
  let win = await app.firstWindow()
  for (let i = 0; i < 40 && !win.url().includes('index.html'); i++) {
    for (const w of app.windows()) if (w.url().includes('index.html')) win = w
    await sleep(100)
  }
  win.on('pageerror', (e) => errors.push(String(e)))
  win.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  await win.waitForSelector('textarea')

  const size = async () => {
    await app.evaluate(
      ({ BrowserWindow }, { width, height, scale }) => {
        const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
        w.setContentSize(width * scale, height * scale)
        w.webContents.setZoomFactor(scale)
      },
      { width, height, scale }
    )
    await sleep(400)
  }
  await size()

  const capture = async (name, tries = 3) => {
    try {
      const png = await app.evaluate(async ({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))
        for (let i = 0; i < 6; i++) {
          await w.webContents.capturePage()
          await new Promise((r) => setTimeout(r, 150))
        }
        return (await w.webContents.capturePage()).toPNG().toString('base64')
      })
      writeFileSync(join(outDir, `${name}.png`), Buffer.from(png, 'base64'))
      console.log('shot', name)
    } catch (e) {
      if (tries > 1) return capture(name, tries - 1)
      console.log(`(no capture of ${name}: ${String(e).split('\n')[0]})`)
    }
  }
  const theme = async (t) => {
    await win.evaluate((t) => localStorage.setItem('chat-v2:theme', t), t)
    await win.reload()
    await win.waitForSelector('textarea')
    await size()
  }
  const close = async () => {
    await app.close().catch(() => {})
    server.close()
  }
  return { app, win, capture, theme, size, close, log, errors, data }
}
