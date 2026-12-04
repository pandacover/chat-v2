// Tomo's benchmark. Run it on two commits to compare them: the same script, the same machine.
//
//   bun install && bun run build
//   node scripts/bench/run.mjs <playwright-core dir> [--label name] [--runs 5] [--messages 10] [--skip tests,typecheck,package]
//
// It measures, in order:
//   - tests: `bun test`, wall time and pass/fail counts
//   - typecheck: `bun run typecheck`, wall time
//   - build: `bun run build`, wall time and the size of out/ (main, preload, renderer)
//   - package: `electron-builder --dir` for this machine's platform, the unpacked app's size
//     (what an installer carries, before compression) and the largest parts of it
//   - startup: the built app launched hidden `--runs` times on a fresh data folder: time to the
//     first window, to its page loading, and to the composer showing; then the memory of every
//     process of the app (RSS) and of the main process alone, after it has sat idle for 3 s
//   - messages: `--messages` messages sent in one chat through the UI, with the model replaced by
//     a local server that answers at once (mock-model.mjs), so the time is Tomo's own overhead:
//     from Enter to the model request (before), from the model's answer to the reply showing
//     done (after), and the whole. The first message is reported apart (it may start processes).
//     Memory again after the messages.
//   - sqlite: the app's own database code (src/main/services/Db.ts) under Bun: creating chats,
//     writing messages and streamed lines, loading a chat's path, and listing chats.
//
// Results go to bench/results/<label>.json, and a table to stdout.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REPLY, startMock } from './mock-model.mjs'

const args = process.argv.slice(2)
const pwDir = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'))
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
if (!pwDir) throw new Error('usage: node scripts/bench/run.mjs <playwright-core dir> [--label name] [--runs 5] [--messages 10] [--skip a,b]')
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const { _electron } = require(resolve(pwDir))
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim()
const label = opt('label', git('rev-parse', '--abbrev-ref', 'HEAD').replace(/[^\w.-]+/g, '-'))
const RUNS = Number(opt('runs', '5'))
const MESSAGES = Number(opt('messages', '10'))
const skip = new Set(opt('skip', '').split(',').filter(Boolean))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length === 0 ? null : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}
const stats = (xs) => ({ median: round(median(xs)), min: round(Math.min(...xs)), max: round(Math.max(...xs)), runs: xs.map(round) })
const round = (x) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10)
const sizeOf = (p) => {
  if (!existsSync(p)) return 0
  const s = statSync(p)
  if (!s.isDirectory()) return s.size
  return readdirSync(p).reduce((sum, e) => sum + sizeOf(join(p, e)), 0)
}
const mb = (bytes) => round(bytes / 1024 / 1024)
const timed = (cmd, cmdArgs, env = process.env) => {
  const t0 = performance.now()
  const r = spawnSync(cmd, cmdArgs, { cwd: repo, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, shell: process.platform === 'win32' })
  return { ms: performance.now() - t0, status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

/** Every process of the app (the root and its descendants) with its RSS in KB, from `ps`. */
const treeMemory = (rootPid) => {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss='], { encoding: 'utf8' })
    .split('\n')
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 3 && r.every(Number.isFinite))
  const kids = new Map()
  for (const [pid, ppid] of rows) kids.set(ppid, [...(kids.get(ppid) ?? []), pid])
  const rss = new Map(rows.map(([pid, , kb]) => [pid, kb]))
  const all = []
  const walk = (pid) => {
    all.push(pid)
    for (const k of kids.get(pid) ?? []) walk(k)
  }
  walk(rootPid)
  return { totalMb: round(all.reduce((s, p) => s + (rss.get(p) ?? 0), 0) / 1024), mainMb: round((rss.get(rootPid) ?? 0) / 1024), processes: all.length }
}

const results = {
  label,
  commit: git('rev-parse', 'HEAD'),
  date: new Date().toISOString(),
  machine: { platform: platform(), release: release(), cpus: cpus().length, cpu: cpus()[0]?.model, memoryGb: round(totalmem() / 1024 ** 3) },
  versions: { node: process.version, bun: timed('bun', ['--version']).out.trim(), electron: require(join(repo, 'node_modules/electron/package.json')).version }
}
const log = (...a) => console.error('[bench]', ...a)

if (!skip.has('tests')) {
  log('tests')
  const r = timed('bun', ['test'])
  const count = (word) => Number(new RegExp(`(\\d+) ${word}`).exec(r.out)?.[1] ?? NaN)
  results.tests = { ms: round(r.ms), pass: count('pass'), fail: count('fail'), skip: count('skip'), ok: r.status === 0 }
}

if (!skip.has('typecheck')) {
  log('typecheck')
  const r = timed('bun', ['run', 'typecheck'])
  results.typecheck = { ms: round(r.ms), ok: r.status === 0 }
}

log('build')
{
  const r = timed('bun', ['run', 'build'])
  if (r.status !== 0) throw new Error(`build failed:\n${r.out}`)
  const out = join(repo, 'out')
  results.build = { ms: round(r.ms), outMb: mb(sizeOf(out)), mainKb: round(sizeOf(join(out, 'main')) / 1024), preloadKb: round(sizeOf(join(out, 'preload')) / 1024), rendererMb: mb(sizeOf(join(out, 'renderer'))) }
}

if (!skip.has('package')) {
  log('package')
  const dist = mkdtempSync(join(tmpdir(), 'tomo-bench-dist-'))
  const target = process.platform === 'darwin' ? '--mac' : process.platform === 'win32' ? '--win' : '--linux'
  const r = timed('bunx', ['electron-builder', target, 'dir', '--publish', 'never', `-c.directories.output=${dist}`], { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' })
  const unpacked = readdirSync(dist)
    .map((d) => join(dist, d))
    .find((d) => statSync(d).isDirectory() && /unpacked|mac/.test(d))
  if (r.status !== 0 || !unpacked) results.package = { ok: false, error: r.out.slice(-2000) }
  else {
    const resources = process.platform === 'darwin' ? join(unpacked, readdirSync(unpacked).find((d) => d.endsWith('.app')), 'Contents/Resources') : join(unpacked, 'resources')
    const asarUnpacked = join(resources, 'app.asar.unpacked')
    const biggest = existsSync(join(asarUnpacked, 'node_modules'))
      ? readdirSync(join(asarUnpacked, 'node_modules'), { recursive: true })
          .filter((p) => String(p).split(/[\\/]/).length === (String(p).startsWith('@') ? 2 : 1))
          .map((p) => ({ name: String(p), mb: mb(sizeOf(join(asarUnpacked, 'node_modules', String(p)))) }))
          .filter((x) => x.mb >= 1)
          .sort((a, b) => b.mb - a.mb)
      : []
    results.package = { ok: true, ms: round(r.ms), target: `${target.slice(2)} dir`, appMb: mb(sizeOf(unpacked)), asarMb: mb(sizeOf(join(resources, 'app.asar'))), asarUnpackedMb: mb(sizeOf(asarUnpacked)), unpackedModules: biggest }
  }
  rmSync(dist, { recursive: true, force: true })
}

const electronPath = require(join(repo, 'node_modules/electron'))
/** Launches the built app hidden on a fresh data folder, with `config` in config.json. */
const launch = async (extraEnv = {}, config = {}) => {
  const data = mkdtempSync(join(tmpdir(), 'tomo-bench-data-'))
  writeFileSync(join(data, 'config.json'), JSON.stringify(config))
  const env = { ...process.env, CHAT_V2_HEADLESS: '1', ...extraEnv }
  delete env.ELECTRON_RUN_AS_NODE
  const t0 = Date.now()
  const app = await _electron.launch({ executablePath: electronPath, args: [repo, `--user-data-dir=${data}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])], env })
  return { app, data, t0 }
}

if (!skip.has('startup')) {
  log('startup')
  const runs = []
  for (let i = 0; i < RUNS; i++) {
    const { app, data, t0 } = await launch()
    const page = await app.firstWindow()
    const window = Date.now() - t0
    await page.waitForLoadState('load')
    const loaded = Date.now() - t0
    await page.locator('textarea').first().waitFor({ timeout: 30_000 })
    const ready = Date.now() - t0
    await sleep(3000)
    const mem = treeMemory(app.process().pid)
    const heap = await app.evaluate(() => process.memoryUsage().heapUsed)
    runs.push({ window, loaded, ready, ...mem, mainHeapMb: round(heap / 1024 / 1024) })
    await app.close()
    rmSync(data, { recursive: true, force: true })
  }
  results.startup = {
    firstWindowMs: stats(runs.map((r) => r.window)),
    pageLoadedMs: stats(runs.map((r) => r.loaded)),
    composerReadyMs: stats(runs.map((r) => r.ready)),
    idleMemoryMb: stats(runs.map((r) => r.totalMb)),
    idleMainMemoryMb: stats(runs.map((r) => r.mainMb)),
    idleMainHeapMb: stats(runs.map((r) => r.mainHeapMb)),
    processes: median(runs.map((r) => r.processes))
  }
}

if (!skip.has('messages')) {
  log('messages')
  const mock = await startMock()
  // Both providers' variables: whichever the app uses points at the stand-in model.
  const env = {
    ANTHROPIC_BASE_URL: mock.url,
    ANTHROPIC_API_KEY: 'bench',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    OPENAI_BASE_URL: `${mock.url}/v1`,
    OPENAI_API_KEY: 'bench'
  }
  const { app, data } = await launch(env, { auth: 'apiKey', titleModel: '', memoryModel: '' })
  const page = await app.firstWindow()
  const composer = page.locator('textarea').first()
  await composer.waitFor({ timeout: 30_000 })
  const out = []
  for (let i = 0; i < MESSAGES; i++) {
    await composer.fill(`Benchmark message ${i + 1}`)
    const before = mock.requests.length
    const replies = await page.locator('[data-reply-scope]').count()
    // Watched from inside the page: when the new reply shows the model's text, and when the
    // composer is back to Send (the reply is done).
    await page.evaluate(
      ({ replies, text }) => {
        window.__bench = new Promise((resolve) => {
          const marks = {}
          const check = () => {
            const all = document.querySelectorAll('[data-reply-scope]')
            const last = all[all.length - 1]
            if (!marks.text && all.length > replies && last?.textContent?.includes(text)) marks.text = Date.now()
            const stop = [...document.querySelectorAll('span.sr-only')].some((s) => s.textContent?.trim() === 'Stop')
            if (marks.text && !stop) {
              marks.done = Date.now()
              obs.disconnect()
              resolve(marks)
            }
          }
          const obs = new MutationObserver(check)
          obs.observe(document.body, { subtree: true, childList: true, characterData: true })
        })
      },
      { replies, text: REPLY }
    )
    const sent = Date.now()
    await composer.press('Enter')
    const marks = await page.evaluate(() => window.__bench)
    const reqs = mock.requests.slice(before)
    if (reqs.length === 0) throw new Error('no model request reached the stand-in model')
    out.push({ total: marks.done - sent, before: reqs[0].at - sent, after: marks.done - reqs[reqs.length - 1].end, modelRequests: reqs.length, api: reqs[0].api })
    await sleep(200)
  }
  const mem = treeMemory(app.process().pid)
  await app.close()
  await mock.close()
  rmSync(data, { recursive: true, force: true })
  const rest = out.slice(1)
  results.messages = {
    api: out[0]?.api,
    firstMessage: out[0],
    totalMs: stats(rest.map((r) => r.total)),
    beforeModelMs: stats(rest.map((r) => r.before)),
    afterModelMs: stats(rest.map((r) => r.after)),
    modelRequestsPerMessage: median(rest.map((r) => r.modelRequests)),
    memoryAfterMb: mem
  }
}

if (!skip.has('sqlite')) {
  log('sqlite')
  const r = timed('bun', [join(repo, 'scripts/bench/sqlite.ts')])
  if (r.status !== 0) results.sqlite = { ok: false, error: r.out.slice(-2000) }
  else results.sqlite = JSON.parse(r.out.trim().split('\n').pop())
}

mkdirSync(join(repo, 'bench/results'), { recursive: true })
const file = join(repo, 'bench/results', `${label}.json`)
writeFileSync(file, JSON.stringify(results, null, 2) + '\n')
console.log(JSON.stringify(results, null, 2))
log(`saved ${file}`)
