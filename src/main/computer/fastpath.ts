// Show me, try it first (beta): in Show-me mode Tomo first does the task itself while every action
// is recorded as a small event (no screenshots), then shortens the trace without a model, saves it
// per task, and walks the user through the short path. Pure: no Effect, no platform, so it is cheap
// to test and to run.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

/** The control an action went to, as ui_elements named it. */
export interface TraceTarget {
  readonly name: string
  readonly type: string
}

export interface TraceWindow {
  readonly title: string
  readonly process: string
}

/** One recorded action. `window` is where it happened, `after` the active window once it settled. */
export type TraceEvent = {
  readonly ok: boolean
  readonly window: TraceWindow | null
  readonly after?: TraceWindow | null
} & (
  | { readonly kind: 'click'; readonly target?: TraceTarget; readonly at?: { x: number; y: number }; readonly button?: string; readonly count?: number; readonly mods?: ReadonlyArray<string> }
  | { readonly kind: 'hover'; readonly target?: TraceTarget; readonly at?: { x: number; y: number } }
  | { readonly kind: 'type'; readonly text: string; readonly target?: TraceTarget; readonly replace?: boolean; readonly submit?: boolean }
  | { readonly kind: 'keys'; readonly combo: string }
  | { readonly kind: 'scroll'; readonly amount: number; readonly horizontal?: boolean; readonly at: { x: number; y: number } }
  | { readonly kind: 'drag'; readonly from: { x: number; y: number }; readonly to: { x: number; y: number } }
  | { readonly kind: 'open'; readonly target: string }
  | { readonly kind: 'focus'; readonly title: string }
)

/** One step of the short path, ready to show: what to do, and what to spotlight. */
export interface PathStep {
  readonly instruction: string
  readonly kind: TraceEvent['kind']
  readonly target?: TraceTarget
  /** For open steps: the app, page or URL. For keys: the chord. */
  readonly value?: string
  /** The app the step happens in, to find the control again. */
  readonly process?: string
}

export interface FastPath {
  readonly task: string
  readonly steps: ReadonlyArray<PathStep>
  /** Actions recorded, and steps after shortening. */
  readonly recorded: number
  readonly savedAt: number
}

/** Records a scouting run's actions in order. */
export const makeRecorder = () => {
  const events: TraceEvent[] = []
  let on = false
  return {
    start: () => {
      events.length = 0
      on = true
    },
    stop: (): ReadonlyArray<TraceEvent> => {
      on = false
      return [...events]
    },
    recording: () => on,
    push: (e: TraceEvent) => {
      if (on) events.push(e)
    },
    events: (): ReadonlyArray<TraceEvent> => events
  }
}
export type Recorder = ReturnType<typeof makeRecorder>

const sameWindow = (a: TraceWindow | null | undefined, b: TraceWindow | null | undefined) =>
  !!a && !!b && a.title === b.title && a.process === b.process

const sameTarget = (a: TraceTarget | undefined, b: TraceTarget | undefined) =>
  !!a && !!b && a.name.toLowerCase() === b.name.toLowerCase() && a.type.toLowerCase() === b.type.toLowerCase()

/** Keys and buttons that go back a page. */
const BACK_KEYS = /^(esc|escape|alt\+left|cmd\+\[|browserback|backspace)$/i
const BACK_NAMES = /^(back|go back|navigate back|previous|cancel|close)$/i
/** Hovering one of these opens what the next click needs. */
const MENUS = /menu|tooltip|flyout|popup/i
/** Controls a second click undoes. */
const TOGGLES = /check ?box|toggle|switch/i

const isBack = (e: TraceEvent) =>
  (e.kind === 'keys' && BACK_KEYS.test(e.combo.trim())) || (e.kind === 'click' && !!e.target && BACK_NAMES.test(e.target.name.trim()))

/** A plain left click, once, with no modifiers. */
const plainClick = (e: TraceEvent) => e.kind === 'click' && (e.button ?? 'left') === 'left' && (e.count ?? 1) === 1 && !(e.mods?.length)

/** Applies backspaces typed between two runs of typing. */
const applyBackspaces = (text: string, n: number) => Array.from(text).slice(0, Math.max(0, Array.from(text).length - n)).join('')

/**
 * Shortens a recorded trace without a model. In order:
 * 1. drops failed actions;
 * 2. cuts detours: from an action that led to a window until a back action (Esc, Back, Alt+Left)
 *    that returned to the window before it;
 * 3. drops hovers that don't open a menu for the next click, and focus switches to the window already in front;
 * 4. drops a toggle clicked twice in a row (net nothing) and repeated identical clicks;
 * 5. merges typing into the same field (backspaces applied; a replace keeps the last text);
 * 6. adds up scrolls in a row and drops those that cancel out.
 */
export const shorten = (trace: ReadonlyArray<TraceEvent>): TraceEvent[] => {
  let ev = trace.filter((e) => e.ok)

  // 2. Detours: a back action whose result is the window some earlier action started in.
  for (let changed = true; changed; ) {
    changed = false
    for (let j = 0; j < ev.length && !changed; j++) {
      const back = ev[j]!
      if (!isBack(back) || !back.after) continue
      for (let i = j - 1; i >= 0; i--) {
        // Only a detour of looking around: typing or dragging in it may be part of the task.
        if (ev[i]!.kind === 'type' || ev[i]!.kind === 'drag') break
        if (sameWindow(ev[i]!.window, back.after) && !sameWindow(ev[i]!.after ?? ev[i]!.window, back.after)) {
          ev = [...ev.slice(0, i), ...ev.slice(j + 1)]
          changed = true
          break
        }
      }
    }
  }

  // 3. Hovers that led nowhere, and focus switches that changed nothing.
  ev = ev.filter((e, i) => {
    if (e.kind === 'hover') {
      // Kept only where it opens something to click next: a menu, or a control that shows on hover.
      const next = ev[i + 1]
      return next?.kind === 'click' && (MENUS.test(e.target?.type ?? '') || MENUS.test(next.target?.type ?? '') || !next.target)
    }
    if (e.kind === 'focus') return !(e.window && e.window.title.toLowerCase().includes(e.title.toLowerCase()))
    return true
  })

  // 4–6, one pass with a look at the step before.
  const out: TraceEvent[] = []
  let backspaces = 0
  for (const e of ev) {
    const prev = out[out.length - 1]
    if (e.kind === 'keys' && /^backspace$/i.test(e.combo.trim()) && prev?.kind === 'type' && !prev.submit) {
      backspaces++
      continue
    }
    if (e.kind === 'click' && prev?.kind === 'click' && plainClick(e) && plainClick(prev) && sameTarget(e.target, prev.target)) {
      // A toggle clicked twice is back where it was; any other control clicked twice was a retry.
      if (TOGGLES.test(e.target!.type)) out.pop()
      continue
    }
    if (e.kind === 'type' && prev?.kind === 'type' && !prev.submit && (sameTarget(e.target, prev.target) || (!e.target && !e.replace))) {
      const base = e.replace ? '' : applyBackspaces(prev.text, backspaces)
      out[out.length - 1] = { ...prev, ...e, text: e.replace ? e.text : base + e.text, ...(prev.target ? { target: prev.target } : {}) }
      backspaces = 0
      continue
    }
    if (backspaces && prev?.kind === 'type') {
      out[out.length - 1] = { ...prev, text: applyBackspaces(prev.text, backspaces) }
      backspaces = 0
    }
    if (e.kind === 'scroll' && prev?.kind === 'scroll' && !!e.horizontal === !!prev.horizontal) {
      const amount = prev.amount + e.amount
      if (amount === 0) out.pop()
      else out[out.length - 1] = { ...prev, amount, after: e.after ?? null }
      continue
    }
    out.push(e)
  }
  if (backspaces && out[out.length - 1]?.kind === 'type') {
    const last = out[out.length - 1] as Extract<TraceEvent, { kind: 'type' }>
    out[out.length - 1] = { ...last, text: applyBackspaces(last.text, backspaces) }
  }
  return out.filter((e) => e.kind !== 'type' || e.text !== '' || e.submit)
}

const q = (s: string) => `“${s.length > 40 ? `${s.slice(0, 40)}…` : s}”`

/** The instruction for one step, in the words a Show-me callout uses ("Click …" ends on a click). */
export const instructionFor = (e: TraceEvent): string => {
  switch (e.kind) {
    case 'click': {
      const what = e.target ? q(e.target.name || e.target.type) : 'there'
      const verb = (e.count ?? 1) >= 3 ? 'Triple-click' : (e.count ?? 1) === 2 ? 'Double-click' : e.button === 'right' ? 'Right-click' : 'Click'
      const mods = e.mods?.length ? `${e.mods.join('+')}+` : ''
      return `${mods ? `${mods}${verb.toLowerCase()}` : verb} ${what}`
    }
    case 'hover':
      return `Point at ${e.target ? q(e.target.name) : 'it'}`
    case 'type':
      return `Type ${q(e.text)}${e.target ? ` in ${q(e.target.name)}` : ''}${e.submit ? ', then press Enter' : ''}`
    case 'keys':
      return `Press ${e.combo}`
    case 'scroll':
      return `Scroll ${e.horizontal ? (e.amount > 0 ? 'right' : 'left') : e.amount > 0 ? 'down' : 'up'}`
    case 'drag':
      return 'Drag it into place'
    case 'open':
      return `Open ${e.target}`
    case 'focus':
      return `Switch to ${e.title}`
  }
}

/** The short path from a recorded trace. */
export const toPath = (task: string, trace: ReadonlyArray<TraceEvent>, now = Date.now()): FastPath => ({
  task,
  recorded: trace.length,
  savedAt: now,
  steps: shorten(trace).map((e): PathStep => {
    const process = e.window?.process
    const base = { instruction: instructionFor(e), kind: e.kind, ...(process ? { process } : {}) }
    if ((e.kind === 'click' || e.kind === 'hover' || e.kind === 'type') && e.target) return { ...base, target: e.target }
    if (e.kind === 'open') return { ...base, value: e.target }
    if (e.kind === 'keys') return { ...base, value: e.combo }
    return base
  })
})

/** The path as the model reads it: one short line a step, no screenshots. */
export const pathText = (p: FastPath): string =>
  p.steps.map((s, i) => `${i + 1}. ${s.instruction}${s.target ? ` [${s.target.type}]` : ''}${s.process ? ` (${s.process})` : ''}`).join('\n')

const FILLER =
  /\b(please|can you|could you|would you|show me( how)?( to)?|teach me( how)?( to)?|how (do|can|could|should) i|walk me through|guide me( through)?|for me|i want to|the|a|an|my|on|in)\b/g

/** The cache key: the task in its plain words, and the app it starts in. */
export const taskKey = (task: string, process = '') =>
  `${task
    .toLowerCase()
    .replace(/\[mode:[^\]]*\]/g, ' ')
    .replace(FILLER, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .sort()
    .join(' ')}|${process.toLowerCase()}`

/** Where saved paths live: a file in the app's folder, or memory in tests. */
export interface PathStore {
  readonly read: () => Record<string, FastPath>
  readonly write: (all: Record<string, FastPath>) => void
}

/** A JSON file, written whole or not at all. A file that can't be read counts as empty. */
export const fileStore = (file: string): PathStore => {
  let cached: Record<string, FastPath> | null = null
  return {
    read: () => {
      if (cached) return cached
      try {
        cached = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, FastPath>) : {}
      } catch {
        cached = {}
      }
      return cached
    },
    write: (all) => {
      cached = all
      try {
        writeFileSync(`${file}.tmp`, JSON.stringify(all), 'utf8')
        renameSync(`${file}.tmp`, file)
      } catch {
        // Saving is best-effort: the path still works for this run.
      }
    }
  }
}

export const memoryStore = (): PathStore => {
  let all: Record<string, FastPath> = {}
  return { read: () => all, write: (next) => void (all = next) }
}

/** At most this many paths are kept; the oldest go first. */
export const MAX_PATHS = 200

/** Saved fastest paths, per task and starting app. A path that no longer works is dropped. */
export const makePathCache = (store: PathStore = memoryStore()) => ({
  get: (task: string, process?: string): FastPath | null => store.read()[taskKey(task, process)] ?? null,
  put: (path: FastPath, process?: string) => {
    const all = { ...store.read(), [taskKey(path.task, process)]: path }
    const keys = Object.keys(all).sort((a, b) => all[a]!.savedAt - all[b]!.savedAt)
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_PATHS))) delete all[k]
    store.write(all)
  },
  drop: (task: string, process?: string) => {
    const all = { ...store.read() }
    delete all[taskKey(task, process)]
    store.write(all)
  }
})
export type PathCache = ReturnType<typeof makePathCache>

/** Finds a recorded control again in a fresh control list: same name and type, then same name. */
export const findTarget = <E extends { name: string; type: string; disabled?: boolean }>(elements: ReadonlyArray<E>, t: TraceTarget): E | null => {
  const name = t.name.trim().toLowerCase()
  if (!name) return null
  const named = elements.filter((e) => e.name.trim().toLowerCase() === name)
  return named.find((e) => e.type.toLowerCase() === t.type.toLowerCase()) ?? named[0] ?? null
}
