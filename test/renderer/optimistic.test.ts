import { describe, expect, test } from 'bun:test'
import { Latest, Optimist } from '../../src/renderer/src/lib/optimistic'

const deferred = <A>() => {
  let resolve!: (a: A) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<A>((res, rej) => ((resolve = res), (reject = rej)))
  return { promise, resolve, reject }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('Optimist', () => {
  test('shows the change before the call ends, and keeps it when the call succeeds', async () => {
    const o = new Optimist()
    let shown = 'old'
    const call = deferred<string>()
    const settled: string[] = []
    const run = o.run({ key: 'k', apply: () => ((shown = 'new'), () => (shown = 'old')), call: () => call.promise, settle: (r) => settled.push(r), fail: () => {} })
    expect(shown).toBe('new')
    expect(o.pending('k')).toBe(true)
    call.resolve('ok')
    expect(await run).toEqual({ ok: true, value: 'ok' })
    expect(shown).toBe('new')
    expect(settled).toEqual(['ok'])
    expect(o.pending('k')).toBe(false)
  })

  test('takes the change back and reports the error when the call fails', async () => {
    const o = new Optimist()
    let shown = 'old'
    const errors: unknown[] = []
    const result = await o.run({
      key: 'k',
      apply: () => ((shown = 'new'), () => (shown = 'old')),
      call: () => Promise.reject(new Error('disk full')),
      fail: (e) => errors.push(e)
    })
    expect(result).toEqual({ ok: false })
    expect(shown).toBe('old')
    expect((errors[0] as Error).message).toBe('disk full')
  })

  test('a call that throws before it returns a promise is a failure too', async () => {
    const o = new Optimist()
    let shown = 0
    await o.run({ key: 'k', apply: () => ((shown = 1), () => (shown = 0)), call: () => { throw new Error('bad input') }, fail: () => {} })
    expect(shown).toBe(0)
  })

  test('a call that resolves to undefined still went through', async () => {
    const o = new Optimist()
    let shown = 0
    const result = await o.run({ key: 'k', apply: () => ((shown = 1), () => (shown = 0)), call: async () => undefined, fail: () => {} })
    expect(result.ok).toBe(true)
    expect(shown).toBe(1)
  })

  test('an older call that fails does not undo a newer change, and the page resyncs', async () => {
    const o = new Optimist()
    let shown = 'a'
    const first = deferred<string>()
    const second = deferred<string>()
    let resyncs = 0
    const set = (v: string) => () => {
      const was = shown
      shown = v
      return () => (shown = was)
    }
    const one = o.run({ key: 'title', apply: set('b'), call: () => first.promise, fail: () => {}, resync: () => resyncs++ })
    const two = o.run({ key: 'title', apply: set('c'), call: () => second.promise, fail: () => {}, resync: () => resyncs++ })
    first.reject(new Error('lost'))
    await tick()
    expect(shown).toBe('c')
    expect(resyncs).toBe(0)
    second.resolve('ok')
    await Promise.all([one, two])
    expect(shown).toBe('c')
    // An older change failed under a newer one: what shows is reloaded once the last call ends.
    expect(resyncs).toBe(1)
  })

  test('an older result that lands late does not settle over a newer one', async () => {
    const o = new Optimist()
    const first = deferred<string>()
    const second = deferred<string>()
    const settled: string[] = []
    const one = o.run({ key: 'k', apply: () => {}, call: () => first.promise, settle: (r) => settled.push(r), fail: () => {} })
    const two = o.run({ key: 'k', apply: () => {}, call: () => second.promise, settle: (r) => settled.push(r), fail: () => {} })
    second.resolve('newer')
    await tick()
    first.resolve('older')
    await Promise.all([one, two])
    expect(settled).toEqual(['newer'])
  })

  test('keys are independent', async () => {
    const o = new Optimist()
    const a = deferred<number>()
    const settled: string[] = []
    const one = o.run({ key: 'a', apply: () => {}, call: () => a.promise, settle: () => settled.push('a'), fail: () => {} })
    await o.run({ key: 'b', apply: () => {}, call: async () => 1, settle: () => settled.push('b'), fail: () => {} })
    a.resolve(1)
    await one
    expect(settled).toEqual(['b', 'a'])
  })
})

describe('Latest', () => {
  test('only the newest ticket is current', () => {
    const l = new Latest()
    const a = l.take()
    expect(a.current()).toBe(true)
    const b = l.take()
    expect(a.current()).toBe(false)
    expect(b.current()).toBe(true)
  })
})
