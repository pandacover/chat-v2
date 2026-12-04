import { describe, expect, test } from 'bun:test'
import { findTarget, instructionFor, makePathCache, makeRecorder, pathText, shorten, taskKey, toPath, type TraceEvent } from '../../src/main/computer/fastpath'

const W = (title: string, process = 'SystemSettings') => ({ title, process })
const home = W('Settings')
const pers = W('Settings - Personalization')
const colors = W('Settings - Colors')
const system = W('Settings - System')
const btn = (name: string, type = 'Button') => ({ name, type })

/** What a scouting run for "turn on dark mode" looks like: one wrong turn, a retry, scrolling about. */
export const darkModeTrace: TraceEvent[] = [
  { kind: 'open', target: 'ms-settings:', ok: true, window: W('Desktop', 'explorer'), after: home },
  { kind: 'click', target: btn('System', 'ListItem'), ok: true, window: home, after: system },
  { kind: 'keys', combo: 'alt+left', ok: true, window: system, after: home },
  { kind: 'hover', target: btn('Apps', 'ListItem'), ok: true, window: home, after: home },
  { kind: 'click', target: btn('Personalization', 'ListItem'), ok: false, window: home, after: home },
  { kind: 'click', target: btn('Personalization', 'ListItem'), ok: true, window: home, after: pers },
  { kind: 'scroll', amount: 5, at: { x: 500, y: 400 }, ok: true, window: pers, after: pers },
  { kind: 'scroll', amount: -5, at: { x: 500, y: 400 }, ok: true, window: pers, after: pers },
  { kind: 'click', target: btn('Colors', 'ListItem'), ok: true, window: pers, after: colors },
  { kind: 'focus', title: 'Settings', ok: true, window: colors, after: colors },
  { kind: 'click', target: btn('Choose your mode', 'ComboBox'), ok: true, window: colors, after: colors },
  { kind: 'click', target: btn('Dark', 'ListItem'), ok: true, window: colors, after: colors }
]

describe('shorten', () => {
  test('drops failed actions, detours, idle hovers, no-op focus and cancelling scrolls', () => {
    const out = shorten(darkModeTrace)
    expect(out.map(instructionFor)).toEqual(['Open ms-settings:', 'Click “Personalization”', 'Click “Colors”', 'Click “Choose your mode”', 'Click “Dark”'])
  })

  test('a toggle clicked twice is gone; a button clicked twice is one click', () => {
    const t = (target: { name: string; type: string }): TraceEvent => ({ kind: 'click', target, ok: true, window: home, after: home })
    expect(shorten([t(btn('Night light', 'ToggleSwitch')), t(btn('Night light', 'ToggleSwitch'))])).toEqual([])
    expect(shorten([t(btn('Next')), t(btn('Next'))]).length).toBe(1)
  })

  test('merges typing and applies backspaces', () => {
    const field = btn('Search', 'Edit')
    const out = shorten([
      { kind: 'type', text: 'dakr', target: field, ok: true, window: home },
      { kind: 'keys', combo: 'backspace', ok: true, window: home },
      { kind: 'keys', combo: 'backspace', ok: true, window: home },
      { kind: 'type', text: 'rk mode', target: field, ok: true, window: home },
      { kind: 'type', text: 'dark mode', target: field, replace: true, submit: true, ok: true, window: home }
    ])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ kind: 'type', text: 'dark mode', submit: true })
  })

  test('keeps typing inside a detour that a back action closes', () => {
    const dialog = W('Rename')
    const out = shorten([
      { kind: 'click', target: btn('Rename'), ok: true, window: home, after: dialog },
      { kind: 'type', text: 'notes', ok: true, window: dialog, after: dialog },
      { kind: 'keys', combo: 'esc', ok: true, window: dialog, after: home }
    ])
    expect(out).toHaveLength(3)
  })

  test('a hover right before a click stays (hover menus)', () => {
    const out = shorten([
      { kind: 'hover', target: btn('File', 'MenuItem'), ok: true, window: home },
      { kind: 'click', target: btn('Save as', 'MenuItem'), ok: true, window: home }
    ])
    expect(out.map((e) => e.kind)).toEqual(['hover', 'click'])
  })
})

describe('path and cache', () => {
  test('the path reads as one short line a step', () => {
    const p = toPath('turn on dark mode', darkModeTrace, 1)
    expect(p.recorded).toBe(12)
    expect(p.steps).toHaveLength(5)
    expect(pathText(p).split('\n')[1]).toBe('2. Click “Personalization” [ListItem] (SystemSettings)')
  })

  test('the key ignores phrasing and word order, not the app', () => {
    expect(taskKey('Show me how to turn on dark mode, please')).toBe(taskKey('[mode: teach] how do I turn dark mode on?'))
    expect(taskKey('dark mode', 'explorer')).not.toBe(taskKey('dark mode', 'chrome'))
  })

  test('saves, finds and drops a path; keeps at most 200', () => {
    const cache = makePathCache()
    const p = toPath('turn on dark mode', darkModeTrace, 1)
    cache.put(p, 'explorer')
    expect(cache.get('how do I turn on dark mode', 'explorer')?.steps).toHaveLength(5)
    expect(cache.get('turn on dark mode', 'chrome')).toBeNull()
    cache.drop('turn on dark mode', 'explorer')
    expect(cache.get('turn on dark mode', 'explorer')).toBeNull()
    for (let i = 0; i < 205; i++) cache.put({ ...p, task: `task ${i}`, savedAt: i })
    expect(cache.get('task 0')).toBeNull()
    expect(cache.get('task 204')).not.toBeNull()
  })

  test('a recorder keeps only what happens while it records', () => {
    const r = makeRecorder()
    r.push(darkModeTrace[0]!)
    r.start()
    r.push(darkModeTrace[1]!)
    expect(r.stop()).toHaveLength(1)
    r.push(darkModeTrace[2]!)
    expect(r.events()).toHaveLength(1)
  })

  test('finds a control again by name and type, then by name', () => {
    const els = [
      { id: 1, name: 'Colors', type: 'Text' },
      { id: 2, name: 'Colors', type: 'ListItem' }
    ]
    expect(findTarget(els, btn('colors', 'ListItem'))?.id).toBe(2)
    expect(findTarget(els, btn('Colors', 'Button'))?.id).toBe(1)
    expect(findTarget(els, btn('Accent', 'Button'))).toBeNull()
  })
})
