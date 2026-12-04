// What makeDb (Db.ts) lends the stores chat.db is split into, and how they read stored JSON.
import type { SQLInputValue, StatementSync } from 'node:sqlite'

export interface Sql {
  all: <T>(sql: string, ...params: SQLInputValue[]) => T[]
  one: <T>(sql: string, ...params: SQLInputValue[]) => T | undefined
  run: (sql: string, ...params: SQLInputValue[]) => ReturnType<StatementSync['run']>
  transaction: <A>(f: () => A) => A
}

/** Stored JSON, or `fallback` when there is none or it doesn't parse. */
export const parseJson = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/** `rows` grouped by `key`, each group in the order the rows came. */
export const groupBy = <R, K, V>(rows: Iterable<R>, key: (r: R) => K, value: (r: R) => V): Map<K, V[]> => {
  const map = new Map<K, V[]>()
  for (const r of rows) {
    const list = map.get(key(r))
    if (list) list.push(value(r))
    else map.set(key(r), [value(r)])
  }
  return map
}
