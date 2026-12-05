// The runtime's built-in tools (Read, Glob, Grep, Bash): Claude Code's input keys and behaviour,
// errors as results rather than throws, and abort/timeout killing a running command.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUILTINS, type BuiltinContext, type BuiltinResult, globToRegExp } from '../src/main/agent/runtime/builtins'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'tomo-builtins-'))
  dirs.push(dir)
  return dir
}
const ctxFor = (cwd: string, signal = new AbortController().signal): BuiltinContext => ({ cwd, signal })
const text = (r: BuiltinResult) => r.content.map((c) => (c.type === 'text' ? c.text : '')).join('')
const run = (name: string, input: Record<string, unknown>, ctx: BuiltinContext) => BUILTINS[name]!.run(input, ctx)
/** Write a file with a given mtime (seconds ago), making parent directories. */
const put = (root: string, rel: string, body: string | Buffer, ageSec = 0) => {
  const p = join(root, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
  const t = Date.now() / 1000 - ageSec
  utimesSync(p, t, t)
  return p
}

describe('schemas', () => {
  test('each is a strict-friendly object schema with Claude Code keys', () => {
    expect(Object.keys(BUILTINS).sort()).toEqual(['Bash', 'Glob', 'Grep', 'Read'])
    for (const b of Object.values(BUILTINS)) {
      expect(b.parameters.type).toBe('object')
      expect(b.parameters.additionalProperties).toBe(false)
      expect(b.description.length).toBeGreaterThan(20)
    }
    expect((BUILTINS.Read!.parameters.required as string[])).toEqual(['file_path'])
    expect((BUILTINS.Glob!.parameters.required as string[])).toEqual(['pattern'])
    expect((BUILTINS.Grep!.parameters.required as string[])).toEqual(['pattern'])
    expect((BUILTINS.Bash!.parameters.required as string[])).toEqual(['command'])
  })
})

describe('Read', () => {
  test('numbers lines like cat -n, with offset and limit', async () => {
    const dir = tempDir()
    const p = put(dir, 'a.txt', Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')
    const all = await run('Read', { file_path: p }, ctxFor(dir))
    expect(all.isError).toBeUndefined()
    expect(text(all).split('\n')[0]).toBe('     1\tline 1')
    expect(text(all).split('\n')).toHaveLength(10)
    const part = text(await run('Read', { file_path: p, offset: 3, limit: 2 }, ctxFor(dir)))
    expect(part).toContain('     3\tline 3\n     4\tline 4')
    expect(part).not.toContain('line 5\n')
    expect(part).toContain('offset 5')
  })

  test('cuts very long lines and says when a file is empty', async () => {
    const dir = tempDir()
    const long = put(dir, 'long.txt', 'x'.repeat(5000))
    expect(text(await run('Read', { file_path: long }, ctxFor(dir)))).toContain('[line cut]')
    const empty = put(dir, 'empty.txt', '')
    const r = await run('Read', { file_path: empty }, ctxFor(dir))
    expect(r.isError).toBeUndefined()
    expect(text(r)).toContain('empty')
  })

  test('an image comes back as an image block', async () => {
    const dir = tempDir()
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
    const p = put(dir, 'pic.png', png)
    const r = await run('Read', { file_path: p }, ctxFor(dir))
    const block = r.content[0]!
    expect(block.type).toBe('image')
    if (block.type === 'image') {
      expect(block.source.media_type).toBe('image/png')
      expect(Buffer.from(block.source.data, 'base64').equals(png)).toBe(true)
    }
    const jpg = put(dir, 'pic.JPG', Buffer.from([0xff, 0xd8, 0xff]))
    const j = (await run('Read', { file_path: jpg }, ctxFor(dir))).content[0]!
    expect(j.type === 'image' && j.source.media_type).toBe('image/jpeg')
  })

  test('a PDF comes back as a document block', async () => {
    const dir = tempDir()
    const p = put(dir, 'doc.pdf', '%PDF-1.4\n')
    const block = (await run('Read', { file_path: p }, ctxFor(dir))).content[0]!
    expect(block.type).toBe('document')
    expect(block.type === 'document' && block.title).toBe('doc.pdf')
  })

  test('missing files, directories, relative paths and binaries are errors', async () => {
    const dir = tempDir()
    const missing = await run('Read', { file_path: join(dir, 'nope.txt') }, ctxFor(dir))
    expect(missing.isError).toBe(true)
    expect(text(missing)).toContain('does not exist')
    const d = await run('Read', { file_path: dir }, ctxFor(dir))
    expect(d.isError).toBe(true)
    expect(text(d)).toContain('directory')
    expect((await run('Read', { file_path: 'a.txt' }, ctxFor(dir))).isError).toBe(true)
    const bin = put(dir, 'blob.dat', Buffer.from([1, 2, 0, 3, 4]))
    expect((await run('Read', { file_path: bin }, ctxFor(dir))).isError).toBe(true)
  })
})

describe('Glob', () => {
  test('globToRegExp handles **, *, ?, braces and classes', () => {
    expect(globToRegExp('**/*.ts').test('a.ts')).toBe(true)
    expect(globToRegExp('**/*.ts').test('x/y/a.ts')).toBe(true)
    expect(globToRegExp('*.ts').test('x/a.ts')).toBe(false)
    expect(globToRegExp('src/**').test('src/a/b.c')).toBe(true)
    expect(globToRegExp('file?.txt').test('file1.txt')).toBe(true)
    expect(globToRegExp('file?.txt').test('file10.txt')).toBe(false)
    expect(globToRegExp('*.{ts,tsx}').test('a.tsx')).toBe(true)
    expect(globToRegExp('*.{ts,tsx}').test('a.js')).toBe(false)
    expect(globToRegExp('{src,lib}/**/*.{a,b}').test('lib/x/y.b')).toBe(true)
    expect(globToRegExp('*.[ch]').test('a.h')).toBe(true)
    expect(globToRegExp('*.[!ch]').test('a.h')).toBe(false)
    expect(globToRegExp('a+b(c).txt').test('a+b(c).txt')).toBe(true)
  })

  test('** and braces, newest first, absolute paths, skips node_modules', async () => {
    const dir = tempDir()
    const old = put(dir, 'src/old.ts', '', 300)
    const mid = put(dir, 'src/deep/mid.tsx', '', 200)
    const fresh = put(dir, 'fresh.ts', '', 10)
    put(dir, 'src/skip.js', '', 5)
    put(dir, 'node_modules/pkg/index.ts', '', 1)
    const r = text(await run('Glob', { pattern: '**/*.{ts,tsx}' }, ctxFor(dir)))
    expect(r.split('\n')).toEqual([fresh, mid, old])
    const named = text(await run('Glob', { pattern: 'node_modules/**/*.ts' }, ctxFor(dir)))
    expect(named).toBe(join(dir, 'node_modules/pkg/index.ts'))
    const sub = text(await run('Glob', { pattern: '*.ts', path: join(dir, 'src') }, ctxFor(dir)))
    expect(sub).toBe(old)
    const abs = text(await run('Glob', { pattern: `${dir}/src/**/*.tsx` }, ctxFor('/')))
    expect(abs).toBe(mid)
  })

  test('says when nothing matches, and truncates at 100', async () => {
    const dir = tempDir()
    expect(text(await run('Glob', { pattern: '*.none' }, ctxFor(dir)))).toBe('No files found')
    for (let i = 0; i < 105; i++) put(dir, `f${i}.txt`, '')
    const r = text(await run('Glob', { pattern: '*.txt' }, ctxFor(dir)))
    expect(r.split('\n').filter((l) => l.endsWith('.txt'))).toHaveLength(100)
    expect(r).toContain('truncated')
  })

  test('stops when aborted', async () => {
    const dir = tempDir()
    put(dir, 'a.ts', '')
    const ac = new AbortController()
    ac.abort()
    expect((await run('Glob', { pattern: '**/*' }, ctxFor(dir, ac.signal))).isError).toBe(true)
  })
})

describe('Grep', () => {
  const tree = () => {
    const dir = tempDir()
    put(dir, 'a.ts', 'one\ntwo\nNeedle here\nfour\nfive\n', 100)
    put(dir, 'b.js', 'needle\nother\n', 10)
    put(dir, 'c.ts', 'nothing\n', 5)
    put(dir, 'node_modules/x/n.ts', 'needle\n', 1)
    put(dir, 'bin.dat', Buffer.from([110, 101, 101, 100, 108, 101, 0, 1]), 1)
    return dir
  }

  test('files_with_matches by default, newest first', async () => {
    const dir = tree()
    const r = text(await run('Grep', { pattern: 'needle', '-i': true }, ctxFor(dir)))
    expect(r.split('\n')).toEqual(['Found 2 files', join(dir, 'b.js'), join(dir, 'a.ts')])
    expect(text(await run('Grep', { pattern: 'needle' }, ctxFor(dir))).split('\n')).toEqual(['Found 1 file', join(dir, 'b.js')])
    expect(text(await run('Grep', { pattern: 'zzz' }, ctxFor(dir)))).toBe('No files found')
  })

  test('content mode with -i and -C', async () => {
    const dir = tree()
    const r = text(await run('Grep', { pattern: 'needle', '-i': true, output_mode: 'content', '-C': 1, glob: '*.ts' }, ctxFor(dir)))
    const a = join(dir, 'a.ts')
    expect(r.split('\n')).toEqual([`${a}-2-two`, `${a}:3:Needle here`, `${a}-4-four`])
    const noNum = text(await run('Grep', { pattern: 'Needle', output_mode: 'content', '-n': false }, ctxFor(dir)))
    expect(noNum).toBe(`${a}:Needle here`)
    const after = text(await run('Grep', { pattern: 'Needle', output_mode: 'content', '-A': 2 }, ctxFor(dir)))
    expect(after.split('\n')).toEqual([`${a}:3:Needle here`, `${a}-4-four`, `${a}-5-five`])
  })

  test('count mode, type and glob filters', async () => {
    const dir = tree()
    const c = text(await run('Grep', { pattern: 'e', output_mode: 'count', type: 'ts' }, ctxFor(dir)))
    expect(c).toContain(`${join(dir, 'a.ts')}:3`)
    expect(c).not.toContain('b.js')
    expect(c).not.toContain('node_modules')
    const g = text(await run('Grep', { pattern: 'needle', '-i': true, glob: '*.js' }, ctxFor(dir)))
    expect(g.split('\n')).toEqual(['Found 1 file', join(dir, 'b.js')])
    const braces = text(await run('Grep', { pattern: 'needle', '-i': true, glob: '*.{js,ts}' }, ctxFor(dir)))
    expect(braces.split('\n')).toHaveLength(3)
  })

  test('a single file, multiline, head_limit and a bad regex', async () => {
    const dir = tree()
    const a = join(dir, 'a.ts')
    expect(text(await run('Grep', { pattern: 'two', path: a, output_mode: 'content' }, ctxFor(dir)))).toBe(`${a}:2:two`)
    const ml = text(await run('Grep', { pattern: 'two.Needle', multiline: true, output_mode: 'content' }, ctxFor(dir)))
    expect(ml.split('\n')).toEqual([`${a}:2:two`, `${a}:3:Needle here`])
    const head = text(await run('Grep', { pattern: '.', output_mode: 'content', path: a, head_limit: 2 }, ctxFor(dir)))
    expect(head).toContain(`${a}:2:two`)
    expect(head).toContain('first 2 of 5')
    const bad = await run('Grep', { pattern: '(' }, ctxFor(dir))
    expect(bad.isError).toBe(true)
    expect(text(bad)).toContain('Invalid regex')
  })
})

describe('Bash', () => {
  test('runs a command in cwd, stdout and stderr together', async () => {
    const dir = tempDir()
    const r = await run('Bash', { command: 'echo hello; echo oops 1>&2; pwd', description: 'Say hello' }, ctxFor(dir))
    expect(r.isError).toBeUndefined()
    expect(text(r)).toContain('hello')
    expect(text(r)).toContain('oops')
    expect(text(r)).toContain(dir)
    expect(text(await run('Bash', { command: 'true' }, ctxFor(dir)))).toBe('(no output)')
  })

  test('a non-zero exit is an error with its code', async () => {
    const r = await run('Bash', { command: 'echo failing; exit 3' }, ctxFor(tempDir()))
    expect(r.isError).toBe(true)
    expect(text(r)).toBe('failing\nExit code 3')
  })

  test('long output keeps its end', async () => {
    const r = text(await run('Bash', { command: 'for i in $(seq 1 20000); do echo "row $i"; done' }, ctxFor(tempDir())))
    expect(r.length).toBeLessThan(31000)
    expect(r).toContain('Output cut')
    expect(r).toContain('row 20000')
  })

  test('a timeout kills the process tree', async () => {
    const dir = tempDir()
    const started = Date.now()
    const r = await run('Bash', { command: `sleep 5 & sleep 5; touch ${join(dir, 'late')}`, timeout: 300 }, ctxFor(dir))
    expect(Date.now() - started).toBeLessThan(3000)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('timed out')
  })

  test('abort kills the running command', async () => {
    const ac = new AbortController()
    const started = Date.now()
    const p = run('Bash', { command: 'sleep 10' }, ctxFor(tempDir(), ac.signal))
    setTimeout(() => ac.abort(), 200)
    const r = await p
    expect(Date.now() - started).toBeLessThan(3000)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('aborted')
  })

  test('run_in_background is refused, and errors never throw', async () => {
    const dir = tempDir()
    expect((await run('Bash', { command: 'echo x', run_in_background: true }, ctxFor(dir))).isError).toBe(true)
    expect((await run('Bash', { command: '' }, ctxFor(dir))).isError).toBe(true)
    expect((await run('Bash', { command: 'echo x' }, ctxFor(join(dir, 'missing')))).isError).toBe(true)
  })
})
