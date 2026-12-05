// Bounds for waits that depend on something outside Tomo (a page, a child process, the OS, a
// cleanup step). Every wait in the main process either has one of these, ends when its reply's
// signal aborts, or is a user decision that Stop ends (docs/concurrency.md).

/** The error a bounded wait fails with when its time runs out. */
export class TimedOut extends Error {
  constructor(readonly what: string, readonly ms: number) {
    super(`${what} took longer than ${Math.round(ms / 1000)} s`)
    this.name = 'TimedOut'
  }
}

/**
 * `p`, or a `TimedOut` failure after `ms`. The timer is cleared as soon as `p` settles, so nothing
 * lingers. `onTimeout` runs once when time runs out (to kill or close what `p` waits on).
 */
export const within = <A>(p: PromiseLike<A>, ms: number, what: string, onTimeout?: () => void): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try {
        onTimeout?.()
      } catch {}
      reject(new TimedOut(what, ms))
    }, ms)
    Promise.resolve(p).then(
      (v) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(v)
      },
      (e: unknown) => {
        if (done) return
        done = true
        clearTimeout(timer)
        reject(e)
      }
    )
  })

/** `p`, or `fallback` after `ms` (for waits whose result is optional). */
export const orAfter = <A, B>(p: PromiseLike<A>, ms: number, fallback: B): Promise<A | B> =>
  within(p, ms, 'wait').catch((e: unknown) => {
    if (e instanceof TimedOut) return fallback
    throw e
  })

/** Calls each listener, so one that throws can't stop the rest from hearing about a change. */
export const notifyAll = <A extends unknown[]>(listeners: Iterable<(...args: A) => void>, ...args: A): void => {
  for (const l of [...listeners]) {
    try {
      l(...args)
    } catch (e) {
      console.warn('A listener failed:', e)
    }
  }
}
