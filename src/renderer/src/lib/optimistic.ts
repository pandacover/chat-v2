// Optimistic actions: the page shows what an action will do the moment the user does it, then
// the main process confirms it. If it fails, the change is taken back and the error shown, so the
// page never keeps something that didn't happen.
//
// Actions on the same thing (a job's title, a server's switch) can overlap: the user renames twice
// in a row, or flips a switch on and off. Each run gets a turn on its key, and only the newest turn
// may settle the page: an older call that fails doesn't undo the newer change on show, and an
// older result landing late doesn't overwrite it. When an older call fails under a newer one, what
// the page shows may hold its change, so once the last call on the key ends the page is reloaded
// from the main process (`resync`).

/** Shows the action's outcome now, and returns what takes it back (or nothing, if nothing to). */
export type Apply = () => (() => void) | void

export interface Action<A> {
  /** What the action is about ('rename:<id>'): overlapping runs on one key settle newest first. */
  key: string
  apply: Apply
  call: () => Promise<A>
  /** The confirmed result, for the newest run on its key only. */
  settle?: (result: A) => void
  /** A failed call, after its change was taken back (when it was still the newest). */
  fail: (error: unknown) => void
  /** Reloads what the key is about, after overlapping calls on it where an older one failed. */
  resync?: () => void
}

/** How a run ended: the call's result, or that it failed (a call may well resolve to undefined). */
export type Outcome<A> = { ok: true; value: A } | { ok: false }

export class Optimist {
  private turns = new Map<string, number>()
  private open = new Map<string, number>()
  private stale = new Set<string>()

  /** Runs `action`, and says how it ended. */
  async run<A>({ key, apply, call, settle, fail, resync }: Action<A>): Promise<Outcome<A>> {
    const turn = (this.turns.get(key) ?? 0) + 1
    this.turns.set(key, turn)
    this.open.set(key, (this.open.get(key) ?? 0) + 1)
    const undo = apply()
    try {
      const result = await call()
      if (this.isNewest(key, turn)) settle?.(result)
      return { ok: true, value: result }
    } catch (e) {
      if (this.isNewest(key, turn)) undo?.()
      else this.stale.add(key)
      fail(e)
      return { ok: false }
    } finally {
      const left = (this.open.get(key) ?? 1) - 1
      if (left > 0) this.open.set(key, left)
      else {
        this.open.delete(key)
        this.turns.delete(key)
        if (this.stale.delete(key)) resync?.()
      }
    }
  }

  /** Whether a run on `key` is still waiting for its call. */
  pending(key: string): boolean {
    return this.open.has(key)
  }

  private isNewest(key: string, turn: number) {
    return this.turns.get(key) === turn
  }
}

/**
 * Latest wins, for loads that replace what is on show (opening a chat): a load that lands after a
 * newer one started is dropped, so a slow first click can't win over a quick second one.
 */
export class Latest {
  private seq = 0
  /** A ticket for a new load; `current()` is false once a newer one was taken. */
  take(): { current: () => boolean } {
    const mine = ++this.seq
    return { current: () => mine === this.seq }
  }
}
