// The built-in tools the runtime offers the model: Read, Glob, Grep and Bash. Claude Code used to
// bring these; their names, input keys and behaviour follow Claude Code's, because the app's
// permission rules and step lines read those keys (computer/policy.ts, agent/rules.ts).
//
// A tool never throws for a user error: it answers with the reason and isError. Every tool stops
// when the reply is aborted (ctx.signal): a walk ends early, a running command's process tree is killed.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import type { ContentBlock } from './types'

export interface BuiltinContext {
  cwd: string
  signal: AbortSignal
  /** Default: process.platform. */
  platform?: NodeJS.Platform
  /** Told of every process a command starts, so the app can stop it on quit. */
  track?: (child: ChildProcess) => void
}

export interface BuiltinResult {
  content: ContentBlock[]
  isError?: boolean
}

export interface Builtin {
  name: 'Read' | 'Glob' | 'Grep' | 'Bash'
  description: string
  /** JSON Schema of the input. */
  parameters: Record<string, unknown>
  run(input: Record<string, unknown>, ctx: BuiltinContext): Promise<BuiltinResult>
}

// ---------- shared helpers ----------

const ok = (text: string): BuiltinResult => ({ content: [{ type: 'text', text }] })
const fail = (text: string): BuiltinResult => ({ content: [{ type: 'text', text }], isError: true })

/** An input value, with null read as absent (strict schemas send null for optional keys). */
const str = (i: Record<string, unknown>, k: string): string | undefined => (typeof i[k] === 'string' ? (i[k] as string) : undefined)
const num = (i: Record<string, unknown>, k: string): number | undefined => {
  const v = i[k]
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : undefined
}
const bool = (i: Record<string, unknown>, k: string): boolean | undefined => {
  const v = i[k]
  return typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : undefined
}

const schema = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false })

const errCode = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Cut text to `max` characters, with a note saying where to read on. */
const capText = (text: string, max: number, note: string) => (text.length <= max ? text : `${text.slice(0, max)}\n\n[${note}]`)

/** A file holds binary data when its first 8 KB has a NUL byte. */
const looksBinary = (buf: Buffer) => buf.subarray(0, 8192).includes(0)

/** Directories a walk passes over unless the pattern names them. */
const SKIP_DIRS = ['.git', 'node_modules']

/** Files a walk yields, by absolute path and path relative to the root ('/'-separated). */
interface Walked {
  abs: string
  rel: string
}

/**
 * Walk the files under `root`. Directories in `skip` are passed over, symlinked directories aren't
 * followed (no cycles), and the walk stops at `maxDepth` levels or when `signal` aborts.
 */
async function* walk(root: string, opts: { skip: Set<string>; maxDepth: number; signal: AbortSignal }): AsyncGenerator<Walked> {
  const stack: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: '', depth: 0 }]
  while (stack.length) {
    if (opts.signal.aborted) return
    const { dir, rel, depth } = stack.pop()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue // unreadable directory: pass over it
    }
    for (const e of entries) {
      const abs = join(dir, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (!opts.skip.has(e.name) && depth + 1 < opts.maxDepth) stack.push({ dir: abs, rel: r, depth: depth + 1 })
      } else if (e.isFile()) yield { abs, rel: r }
      else if (e.isSymbolicLink()) {
        const s = await stat(abs).catch(() => null)
        if (s?.isFile()) yield { abs, rel: r }
      }
    }
  }
}

/** Stat each path for its mtime and sort newest first (ties by path). */
const newestFirst = async (paths: string[]): Promise<string[]> => {
  const withTime = await Promise.all(paths.map(async (p) => ({ p, t: (await stat(p).catch(() => null))?.mtimeMs ?? 0 })))
  return withTime.sort((a, b) => b.t - a.t || a.p.localeCompare(b.p)).map((x) => x.p)
}

// ---------- glob matching ----------

const REGEX_SPECIAL = /[.+^$()|\\/]/

/** The index of the brace that closes the one at `open`, or -1. */
const closingBrace = (s: string, open: number) => {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === '{') depth++
    else if (s[i] === '}' && --depth === 0) return i
  }
  return -1
}

/**
 * A glob as an anchored regex over '/'-separated relative paths. Supports `**` (any number of
 * directories), `*`, `?`, `{a,b}` (nestable), `[abc]` and `[!abc]`. Dotfiles match like any file.
 */
export const globToRegExp = (glob: string, nocase = false): RegExp => {
  let out = ''
  let braces = 0
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    const prev = i === 0 ? '/' : glob[i - 1]!
    const segStart = prev === '/' || (braces > 0 && (prev === '{' || prev === ','))
    if (c === '\\' && i + 1 < glob.length) {
      const next = glob[++i]!
      out += REGEX_SPECIAL.test(next) || /[*?[\]{}]/.test(next) ? `\\${next}` : next
    } else if (c === '*') {
      let j = i
      while (glob[j + 1] === '*') j++
      const double = j > i
      i = j
      const next = glob[i + 1]
      if (double && segStart && next === '/') {
        out += '(?:[^/]*/)*' // `**/`: zero or more directories
        i++
      } else if (double && segStart && (next === undefined || (braces > 0 && (next === ',' || next === '}')))) out += '.*'
      else out += '[^/]*'
    } else if (c === '?') out += '[^/]'
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2)
      if (end === -1) out += '\\['
      else {
        let body = glob.slice(i + 1, end)
        const negate = body[0] === '!' || body[0] === '^'
        if (negate) body = body.slice(1)
        out += `[${negate ? '^' : ''}${body.replace(/\\/g, '\\\\')}]`
        i = end
      }
    } else if (c === '{' && closingBrace(glob, i) !== -1) {
      out += '(?:'
      braces++
    } else if (c === ',' && braces > 0) out += '|'
    else if (c === '}' && braces > 0) {
      out += ')'
      braces--
    } else out += REGEX_SPECIAL.test(c) || c === '{' || c === '}' || c === ']' ? `\\${c}` : c
  }
  return new RegExp(`^${out}$`, nocase ? 'i' : '')
}

/** The directories a pattern names, so a walk doesn't pass over them. */
const skipFor = (...patterns: Array<string | undefined>) => new Set(SKIP_DIRS.filter((d) => !patterns.some((p) => p?.includes(d))))

/** How deep a walk must go for a pattern: unlimited with `**` or braces, else its segment count. */
const depthFor = (pattern: string) => (/\*\*|\{/.test(pattern) ? Infinity : pattern.split('/').length)

/** Split an absolute pattern into its literal leading directory and the glob after it. */
const splitAbsolute = (pattern: string): { base: string; rest: string } => {
  const parts = pattern.split('/')
  let n = 0
  while (n < parts.length - 1 && !/[*?[{]/.test(parts[n]!)) n++
  let base = parts.slice(0, n).join('/') || '/'
  if (/^[a-zA-Z]:$/.test(base)) base += '/' // a Windows drive's root
  return { base, rest: parts.slice(n).join('/') }
}

/** Forward slashes for a pattern (Windows paths may use backslashes; on POSIX a backslash escapes). */
const normPattern = (p: string, platform: NodeJS.Platform) => {
  const s = platform === 'win32' ? p.replace(/\\/g, '/') : p
  return s.replace(/^(\.\/)+/, '')
}

// ---------- Read ----------

const READ_LINES = 2000
const LINE_CHARS = 2000
const READ_CAP = 256 * 1024
/** Above this a text file isn't loaded: Grep or Bash read parts of it. */
const READ_MAX_BYTES = 50 * 1024 * 1024
const IMAGE_MAX_BYTES = 20 * 1024 * 1024
const PDF_MAX_BYTES = 32 * 1024 * 1024

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }
/** Extensions that are binary however they start. */
const BINARY_EXTS = new Set([
  '.zip',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.class',
  '.jar',
  '.mp3',
  '.mp4',
  '.mov',
  '.wav',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.ico',
  '.bmp',
  '.tiff',
  '.sqlite',
  '.db'
])

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`

const Read: Builtin = {
  name: 'Read',
  description: [
    'Reads a file from the local filesystem.',
    '- file_path must be an absolute path.',
    `- Reads up to ${READ_LINES} lines from the start by default; offset (1-based line) and limit read a part of a long file.`,
    '- Text comes back numbered like `cat -n` (line number, a tab, the line); lines longer than 2000 characters are cut.',
    '- Images (PNG, JPG, GIF, WebP) come back as images you can see; PDFs come back as documents.',
    '- It reads files, not directories: list a directory with Bash (ls) or Glob.'
  ].join('\n'),
  parameters: schema(
    {
      file_path: { type: 'string', description: 'The absolute path of the file to read' },
      offset: { type: 'number', description: 'The line to start reading from (1-based). Only for files too long to read at once' },
      limit: { type: 'number', description: 'How many lines to read. Only for files too long to read at once' }
    },
    ['file_path']
  ),
  async run(input) {
    const path = str(input, 'file_path')
    if (!path) return fail('file_path is required.')
    if (!isAbsolute(path)) return fail(`file_path must be an absolute path, not "${path}".`)
    const info = await stat(path).catch((e: unknown) => e as NodeJS.ErrnoException)
    if (info instanceof Error) {
      if (errCode(info) === 'ENOENT' || errCode(info) === 'ENOTDIR') return fail(`File does not exist: ${path}`)
      if (errCode(info) === 'EACCES' || errCode(info) === 'EPERM') return fail(`Permission denied: ${path}`)
      return fail(`Could not read ${path}: ${errText(info)}`)
    }
    if (info.isDirectory()) return fail(`${path} is a directory, not a file. List it with Bash (ls) or find files in it with Glob.`)
    const ext = extname(path).toLowerCase()

    const image = IMAGE_TYPES[ext]
    if (image) {
      if (info.size === 0) return fail(`The image is empty: ${path}`)
      if (info.size > IMAGE_MAX_BYTES) return fail(`The image is too large to read (${mb(info.size)}; the most is ${mb(IMAGE_MAX_BYTES)}).`)
      const data = await readFile(path).catch((e: unknown) => e as Error)
      if (data instanceof Error) return fail(`Could not read ${path}: ${errText(data)}`)
      return { content: [{ type: 'image', source: { type: 'base64', media_type: image, data: data.toString('base64') } }] }
    }
    if (ext === '.pdf') {
      if (info.size > PDF_MAX_BYTES) return fail(`The PDF is too large to read (${mb(info.size)}; the most is ${mb(PDF_MAX_BYTES)}).`)
      const data = await readFile(path).catch((e: unknown) => e as Error)
      if (data instanceof Error) return fail(`Could not read ${path}: ${errText(data)}`)
      return { content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: data.toString('base64') }, title: basename(path) }] }
    }
    if (BINARY_EXTS.has(ext)) return fail(`${path} is a binary file (${ext}) and can't be read as text.`)
    if (info.size > READ_MAX_BYTES) return fail(`${path} is too large to read (${mb(info.size)}). Search it with Grep, or read parts with Bash (sed -n 'START,ENDp').`)

    const buf = await readFile(path).catch((e: unknown) => e as Error)
    if (buf instanceof Error) return fail(`Could not read ${path}: ${errText(buf)}`)
    if (buf.length === 0) return ok(`The file ${path} exists but is empty.`)
    if (looksBinary(buf)) return fail(`${path} is a binary file and can't be read as text.`)

    const lines = buf.toString('utf8').replace(/^﻿/, '').split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop() // the final newline ends the last line
    const total = lines.length
    const start = Math.max(1, Math.floor(num(input, 'offset') ?? 1))
    const limit = Math.max(1, Math.floor(num(input, 'limit') ?? READ_LINES))
    if (start > total) return ok(`The file has ${total} line${total === 1 ? '' : 's'}; offset ${start} is past the end.`)

    let out = ''
    let last = start - 1
    for (let n = start; n <= total && n < start + limit; n++) {
      let line = lines[n - 1]!.replace(/\r$/, '')
      if (line.length > LINE_CHARS) line = `${line.slice(0, LINE_CHARS)}... [line cut]`
      const row = `${String(n).padStart(6)}\t${line}\n`
      if (out.length + row.length > READ_CAP) {
        out += `\n[Output cut at 256 KB. Read on with offset ${n}.]`
        return ok(out)
      }
      out += row
      last = n
    }
    if (last < total) out += `\n[Showing lines ${start}-${last} of ${total}. Read on with offset ${last + 1}.]`
    return ok(out.replace(/\n$/, ''))
  }
}

// ---------- Glob ----------

const GLOB_MAX = 100

const Glob: Builtin = {
  name: 'Glob',
  description: [
    'Fast file pattern matching that works with any size of codebase.',
    '- Supports glob patterns like "**/*.js", "src/**/*.{ts,tsx}", "*.[ch]" or "file?.txt".',
    `- Returns matching absolute paths, the most recently modified first (at most ${GLOB_MAX}).`,
    '- Skips .git and node_modules unless the pattern names them.',
    '- Use it to find files by name; use Grep to search what files contain.'
  ].join('\n'),
  parameters: schema(
    {
      pattern: { type: 'string', description: 'The glob pattern to match files against' },
      path: { type: 'string', description: 'The directory to search in. Omit it to search the working directory' }
    },
    ['pattern']
  ),
  async run(input, ctx) {
    const platform = ctx.platform ?? process.platform
    const raw = str(input, 'pattern')
    if (!raw) return fail('pattern is required.')
    let pattern = normPattern(raw, platform)
    let root = resolve(ctx.cwd, str(input, 'path') || '.')
    if (isAbsolute(pattern) || /^[a-zA-Z]:\//.test(pattern)) {
      const { base, rest } = splitAbsolute(pattern)
      root = base
      pattern = rest
    }
    const info = await stat(root).catch(() => null)
    if (!info) return fail(`Directory does not exist: ${root}`)
    if (!info.isDirectory()) return fail(`Not a directory: ${root}`)

    const re = globToRegExp(pattern, platform === 'win32')
    const found: string[] = []
    for await (const f of walk(root, { skip: skipFor(pattern), maxDepth: depthFor(pattern), signal: ctx.signal })) if (re.test(f.rel)) found.push(f.abs)
    if (ctx.signal.aborted) return fail('The search was aborted.')
    if (!found.length) return ok('No files found')
    const sorted = await newestFirst(found)
    const shown = sorted.slice(0, GLOB_MAX)
    const note = sorted.length > GLOB_MAX ? `\n(Results are truncated: showing the ${GLOB_MAX} newest of ${sorted.length}. Use a more specific path or pattern.)` : ''
    return ok(shown.join('\n') + note)
  }
}

// ---------- Grep ----------

const GREP_HEAD = 250
const GREP_MAX_BYTES = 5 * 1024 * 1024
const GREP_CAP = 100_000
const GREP_LINE_CHARS = 2000
const GREP_CONCURRENCY = 16

/** File types by name, as ripgrep's --type knows them (the common ones). */
const TYPES: Record<string, string[]> = {
  js: ['js', 'jsx', 'mjs', 'cjs'],
  ts: ['ts', 'tsx', 'mts', 'cts'],
  py: ['py', 'pyi'],
  rust: ['rs'],
  go: ['go'],
  java: ['java'],
  kotlin: ['kt', 'kts'],
  swift: ['swift'],
  c: ['c', 'h'],
  cpp: ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx', 'h'],
  cs: ['cs'],
  rb: ['rb'],
  ruby: ['rb'],
  php: ['php'],
  sh: ['sh', 'bash', 'zsh'],
  css: ['css', 'scss', 'sass', 'less'],
  html: ['html', 'htm'],
  json: ['json'],
  yaml: ['yml', 'yaml'],
  toml: ['toml'],
  xml: ['xml'],
  md: ['md', 'markdown'],
  markdown: ['md', 'markdown'],
  sql: ['sql'],
  svelte: ['svelte'],
  vue: ['vue']
}

/** A --glob filter: a pattern without '/' matches the file name, one with '/' the relative path; '!' excludes. */
const globFilter = (glob: string, nocase: boolean) => {
  const negate = glob.startsWith('!')
  const g = (negate ? glob.slice(1) : glob).replace(/^(\.\/)+/, '')
  const byPath = g.includes('/')
  const re = globToRegExp(byPath ? g.replace(/^\//, '') : g, nocase)
  return (f: Walked) => re.test(byPath ? f.rel : (f.rel.split('/').pop() ?? '')) !== negate
}

/** Compile the model's pattern: plain first, then with 'u' (for \p{...}), so either flavour works. */
const compile = (pattern: string, flags: string): RegExp | string => {
  try {
    return new RegExp(pattern, flags)
  } catch (e) {
    try {
      return new RegExp(pattern, `${flags}u`)
    } catch {
      return errText(e)
    }
  }
}

/** The 0-based numbers of the lines a file's matches fall on. */
const matchingLines = (lines: string[], text: string, re: RegExp, multiline: boolean): number[] => {
  if (!multiline) {
    const hits: number[] = []
    for (let i = 0; i < lines.length; i++) if (re.test(lines[i]!)) hits.push(i)
    return hits
  }
  // Multiline: match over the whole text, then map each match's span to its lines.
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  const lineAt = (idx: number) => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid]! <= idx) lo = mid
      else hi = mid - 1
    }
    return lo
  }
  const hit = new Set<number>()
  re.lastIndex = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const a = lineAt(m.index)
    const b = lineAt(m.index + Math.max(0, m[0].length - 1))
    for (let l = a; l <= b && l < lines.length; l++) hit.add(l)
    if (m[0].length === 0) re.lastIndex++
  }
  return [...hit].sort((x, y) => x - y)
}

interface FileHits {
  abs: string
  lines: string[]
  hits: number[]
}

const Grep: Builtin = {
  name: 'Grep',
  description: [
    'A powerful search tool for file contents.',
    '- Supports full regex syntax (JavaScript flavour), e.g. "log.*Error" or "function\\s+\\w+".',
    '- Filter files with glob (e.g. "*.js", "**/*.{ts,tsx}") or type (e.g. "js", "py", "rust").',
    '- output_mode: "content" shows matching lines, "files_with_matches" only paths (the default, newest first), "count" match counts per file.',
    '- multiline: true lets patterns span lines and "." match newlines.',
    `- Skips .git, node_modules, binary files and files over 5 MB. Results stop at head_limit (default ${GREP_HEAD}; 0 for no limit).`
  ].join('\n'),
  parameters: schema(
    {
      pattern: { type: 'string', description: 'The regular expression to search for in file contents' },
      path: { type: 'string', description: 'File or directory to search in. Defaults to the working directory' },
      glob: { type: 'string', description: 'Glob to filter files, e.g. "*.js" or "*.{ts,tsx}"' },
      type: { type: 'string', description: 'File type to search, e.g. "js", "py", "rust"' },
      output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'], description: 'What to show. Default: files_with_matches' },
      '-i': { type: 'boolean', description: 'Case-insensitive search' },
      '-n': { type: 'boolean', description: 'Show line numbers (content mode). Default: true' },
      '-A': { type: 'number', description: 'Lines to show after each match (content mode)' },
      '-B': { type: 'number', description: 'Lines to show before each match (content mode)' },
      '-C': { type: 'number', description: 'Lines to show before and after each match (content mode)' },
      multiline: { type: 'boolean', description: 'Let patterns span lines, with "." matching newlines' },
      head_limit: { type: 'number', description: `Show only the first N lines or entries (default ${GREP_HEAD}; 0 for all)` }
    },
    ['pattern']
  ),
  async run(input, ctx) {
    const platform = ctx.platform ?? process.platform
    const pattern = str(input, 'pattern')
    if (!pattern) return fail('pattern is required.')
    const mode = str(input, 'output_mode') ?? 'files_with_matches'
    if (!['content', 'files_with_matches', 'count'].includes(mode)) return fail(`output_mode must be content, files_with_matches or count, not "${mode}".`)
    const multiline = bool(input, 'multiline') ?? false
    const re = compile(pattern, `${bool(input, '-i') ? 'i' : ''}${multiline ? 'gms' : ''}`)
    if (typeof re === 'string') return fail(`Invalid regex: ${re}`)
    const headRaw = num(input, 'head_limit')
    const head = headRaw === undefined ? GREP_HEAD : headRaw <= 0 ? Infinity : Math.floor(headRaw)

    // What to search: one file, or the files under a directory that pass the filters.
    const root = resolve(ctx.cwd, str(input, 'path') || '.')
    const info = await stat(root).catch(() => null)
    if (!info) return fail(`Path does not exist: ${root}`)
    const glob = str(input, 'glob')
    const type = str(input, 'type')
    let files: string[]
    if (info.isFile()) files = [root]
    else {
      const nocase = platform === 'win32'
      const filters: Array<(f: Walked) => boolean> = []
      if (glob) for (const g of glob.split(/[\s,](?![^{]*\})/).filter(Boolean)) filters.push(globFilter(normPattern(g, platform), nocase))
      if (type) {
        const exts = new Set(TYPES[type.toLowerCase()] ?? [type.toLowerCase().replace(/^\./, '')])
        filters.push((f) => exts.has(extname(f.rel).slice(1).toLowerCase()))
      }
      files = []
      for await (const f of walk(root, { skip: skipFor(glob, root), maxDepth: Infinity, signal: ctx.signal })) if (filters.every((keep) => keep(f))) files.push(f.abs)
      if (ctx.signal.aborted) return fail('The search was aborted.')
      files.sort()
    }

    // Search them a few at a time, keeping results in path order.
    const results: Array<FileHits | null> = new Array(files.length).fill(null)
    let next = 0
    const worker = async () => {
      while (next < files.length && !ctx.signal.aborted) {
        const i = next++
        const abs = files[i]!
        const s = await stat(abs).catch(() => null)
        if (!s || s.size > GREP_MAX_BYTES || s.size === 0) continue
        const buf = await readFile(abs).catch(() => null)
        if (!buf || looksBinary(buf)) continue
        const text = buf.toString('utf8')
        const lines = text.split('\n').map((l) => l.replace(/\r$/, ''))
        if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
        const hits = matchingLines(lines, text, re, multiline)
        if (hits.length) results[i] = { abs, lines, hits }
      }
    }
    await Promise.all(Array.from({ length: Math.min(GREP_CONCURRENCY, files.length) }, worker))
    if (ctx.signal.aborted) return fail('The search was aborted.')
    const matched = results.filter((r): r is FileHits => r !== null)

    const limited = (rows: string[], what: string) => {
      const shown = rows.slice(0, head)
      const note = rows.length > shown.length ? `\n\n[Showing the first ${shown.length} of ${rows.length} ${what}. Raise head_limit or narrow the search to see more.]` : ''
      return capText(shown.join('\n'), GREP_CAP, 'Output cut at 100,000 characters. Narrow the search to see more.') + note
    }

    if (mode === 'files_with_matches') {
      if (!matched.length) return ok('No files found')
      const sorted = await newestFirst(matched.map((m) => m.abs))
      return ok(`Found ${sorted.length} file${sorted.length === 1 ? '' : 's'}\n${limited(sorted, 'files')}`)
    }
    if (mode === 'count') {
      if (!matched.length) return ok('No matches found')
      const total = matched.reduce((n, m) => n + m.hits.length, 0)
      const rows = matched.map((m) => `${m.abs}:${m.hits.length}`)
      return ok(`${limited(rows, 'files')}\n\nFound ${total} matching line${total === 1 ? '' : 's'} across ${matched.length} file${matched.length === 1 ? '' : 's'}.`)
    }

    // Content: ripgrep's layout. "path:N:line" for a match, "path-N-line" for context, "--" between groups.
    if (!matched.length) return ok('No matches found')
    const numbers = bool(input, '-n') ?? true
    const ctxN = num(input, '-C')
    const before = Math.max(0, Math.floor(num(input, '-B') ?? ctxN ?? 0))
    const after = Math.max(0, Math.floor(num(input, '-A') ?? ctxN ?? 0))
    const rows: string[] = []
    for (const m of matched) {
      const isHit = new Set(m.hits)
      const show = new Set<number>()
      for (const h of m.hits) for (let l = Math.max(0, h - before); l <= Math.min(m.lines.length - 1, h + after); l++) show.add(l)
      const order = [...show].sort((a, b) => a - b)
      let prev = -2
      for (const l of order) {
        if ((before || after) && prev >= 0 && l > prev + 1) rows.push('--')
        const sep = isHit.has(l) ? ':' : '-'
        let line = m.lines[l]!
        if (line.length > GREP_LINE_CHARS) line = `${line.slice(0, GREP_LINE_CHARS)}... [line cut]`
        rows.push(numbers ? `${m.abs}${sep}${l + 1}${sep}${line}` : `${m.abs}${sep}${line}`)
        prev = l
      }
      if ((before || after) && m !== matched[matched.length - 1]) rows.push('--')
    }
    return ok(limited(rows, 'lines'))
  }
}

// ---------- Bash ----------

const BASH_TIMEOUT = 120_000
const BASH_MAX_TIMEOUT = 600_000
const BASH_OUTPUT = 30_000
/** After SIGTERM, how long a process group gets before SIGKILL. */
const KILL_GRACE = 2000

/** The shell a command runs in: PowerShell on Windows, else $SHELL when it's bash or zsh, else bash, else sh. */
export const shellFor = (platform: NodeJS.Platform, command: string): { file: string; args: string[] } => {
  if (platform === 'win32') return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', command] }
  const env = process.env.SHELL
  const file = env && /\/(bash|zsh)$/.test(env) && existsSync(env) ? env : existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'
  return { file, args: ['-c', command] }
}

/** Kill a child and everything it started: the process group on POSIX, taskkill /T on Windows. */
const killTree = (child: ChildProcess, platform: NodeJS.Platform) => {
  const pid = child.pid
  if (pid === undefined) return
  if (platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
    } catch {
      child.kill()
    }
    return
  }
  const signal = (s: NodeJS.Signals) => {
    try {
      process.kill(-pid, s)
    } catch {
      try {
        child.kill(s)
      } catch {
        /* already gone */
      }
    }
  }
  signal('SIGTERM')
  const hard = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signal('SIGKILL')
  }, KILL_GRACE)
  hard.unref()
  child.once('exit', () => clearTimeout(hard))
}

const Bash: Builtin = {
  name: 'Bash',
  description: [
    'Runs a shell command and returns its output (stdout and stderr together).',
    "- The working directory is the session's; use absolute paths, and quote paths with spaces.",
    '- On Windows the command runs in PowerShell; elsewhere in bash (or zsh).',
    `- timeout is in milliseconds: default ${BASH_TIMEOUT}, at most ${BASH_MAX_TIMEOUT}. The command is killed when it runs out.`,
    `- Output over ${BASH_OUTPUT} characters keeps only its end. A non-zero exit code is reported as an error.`,
    "- Prefer Read, Glob and Grep for reading and searching files. Commands can't prompt for input, and nothing runs in the background.",
    '- description says in a few words what the command does, e.g. "List files in the project".'
  ].join('\n'),
  parameters: schema(
    {
      command: { type: 'string', description: 'The command to run' },
      description: { type: 'string', description: 'What the command does, in 5-10 words' },
      timeout: { type: 'number', description: `Timeout in milliseconds (max ${BASH_MAX_TIMEOUT})` }
    },
    ['command']
  ),
  async run(input, ctx) {
    const command = str(input, 'command')
    if (!command?.trim()) return fail('command is required.')
    if (bool(input, 'run_in_background'))
      return fail('run_in_background is not supported here. Run the command in the foreground with a timeout, or start it detached yourself (e.g. nohup ... > log 2>&1 &).')
    if (ctx.signal.aborted) return fail('The command was aborted before it started.')
    const platform = ctx.platform ?? process.platform
    const t = num(input, 'timeout')
    const timeout = t === undefined || t <= 0 ? BASH_TIMEOUT : Math.min(Math.floor(t), BASH_MAX_TIMEOUT)

    const { file, args } = shellFor(platform, command)
    return new Promise<BuiltinResult>((done) => {
      let child: ChildProcess
      try {
        // The app's OpenAI key stays with the app.
        child = spawn(file, args, {
          cwd: ctx.cwd,
          env: { ...process.env, OPENAI_API_KEY: '' },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: platform !== 'win32',
          windowsHide: true
        })
        ctx.track?.(child)
      } catch (e) {
        done(fail(`Could not start the shell (${file}): ${errText(e)}`))
        return
      }

      // stdout and stderr in the order they arrive, keeping only the end once it grows past the cap.
      let out = ''
      let cut = false
      const take = (chunk: string) => {
        out += chunk
        if (out.length > BASH_OUTPUT * 2) {
          out = out.slice(-BASH_OUTPUT)
          cut = true
        }
      }
      child.stdout?.setEncoding('utf8').on('data', take)
      child.stderr?.setEncoding('utf8').on('data', take)

      let why: 'timeout' | 'abort' | null = null
      const stop = (reason: 'timeout' | 'abort') => {
        if (why) return
        why = reason
        killTree(child, platform)
      }
      const timer = setTimeout(() => stop('timeout'), timeout)
      const onAbort = () => stop('abort')
      ctx.signal.addEventListener('abort', onAbort, { once: true })

      let settled = false
      const finish = (code: number | null, sig: NodeJS.Signals | null, spawnError?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ctx.signal.removeEventListener('abort', onAbort)
        if (spawnError) return done(fail(`Could not start the shell (${file}): ${spawnError.message}`))
        if (out.length > BASH_OUTPUT) {
          out = out.slice(-BASH_OUTPUT)
          cut = true
        }
        let text = out.replace(/\s+$/, '')
        if (cut) text = `[Output cut: showing the last ${BASH_OUTPUT} characters]\n${text}`
        if (why === 'timeout') return done(fail(`${text ? `${text}\n` : ''}Command timed out after ${timeout} ms and was killed.`))
        if (why === 'abort') return done(fail(`${text ? `${text}\n` : ''}Command was aborted.`))
        if (sig) return done(fail(`${text ? `${text}\n` : ''}Command was killed by ${sig}.`))
        if (code !== 0) return done(fail(`${text ? `${text}\n` : ''}Exit code ${code}`))
        done(ok(text || '(no output)'))
      }

      child.once('error', (e) => finish(null, null, e))
      // 'close' waits for the pipes; a background grandchild can hold them open, so after 'exit'
      // give them a moment and then stop reading.
      child.once('close', (code, sig) => finish(code, sig))
      child.once('exit', (code, sig) => {
        setTimeout(() => {
          child.stdout?.destroy()
          child.stderr?.destroy()
          finish(code, sig)
        }, 250).unref()
      })
    })
  }
}

export const BUILTINS: Readonly<Record<string, Builtin>> = Object.freeze({ Read, Glob, Grep, Bash })
