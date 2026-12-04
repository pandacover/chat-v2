// Reading a session file again after it grew parses only what was appended, and still sees every
// change: a new entry, a line still being written, a file rewritten or removed.
import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readEntries } from '../src/main/agent/runtime/sessions'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const fileIn = () => {
  const d = mkdtempSync(join(tmpdir(), 'tomo-entries-'))
  dirs.push(d)
  return join(d, 's.jsonl')
}
const entry = (uuid: string) => JSON.stringify({ uuid, parentUuid: null, kind: 'user', items: [], cost: 0, at: '' })
const ids = (file: string) => readEntries(file).map((e) => e.uuid)

test('sees appended entries, and a half-written line once it is finished', () => {
  const file = fileIn()
  expect(ids(file)).toEqual([])
  writeFileSync(file, entry('a') + '\n')
  expect(ids(file)).toEqual(['a'])
  appendFileSync(file, entry('b') + '\n')
  expect(ids(file)).toEqual(['a', 'b'])
  const c = entry('c')
  appendFileSync(file, c.slice(0, 10))
  expect(ids(file)).toEqual(['a', 'b'])
  appendFileSync(file, c.slice(10) + '\n' + entry('d') + '\n')
  expect(ids(file)).toEqual(['a', 'b', 'c', 'd'])
})

test('a last line with no newline still counts, as before', () => {
  const file = fileIn()
  writeFileSync(file, entry('a') + '\n' + entry('b'))
  expect(ids(file)).toEqual(['a', 'b'])
  appendFileSync(file, '\n' + entry('c') + '\n')
  expect(ids(file)).toEqual(['a', 'b', 'c'])
})

test('a file rewritten shorter or removed is read again', () => {
  const file = fileIn()
  writeFileSync(file, entry('a') + '\n' + entry('b') + '\n')
  expect(ids(file)).toEqual(['a', 'b'])
  writeFileSync(file, entry('x') + '\n')
  expect(ids(file)).toEqual(['x'])
  rmSync(file)
  expect(ids(file)).toEqual([])
})

test('callers get their own array', () => {
  const file = fileIn()
  writeFileSync(file, entry('a') + '\n')
  readEntries(file).push(JSON.parse(entry('z')))
  expect(ids(file)).toEqual(['a'])
})
