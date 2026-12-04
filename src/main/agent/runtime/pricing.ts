// What a model call costs at API prices, in dollars per million tokens (OpenAI's pricing page,
// December 2026). A ChatGPT sign-in is paid by the plan; the cost shown is what the API would charge.
export interface Price {
  input: number
  cachedInput: number
  output: number
}

export const PRICES: Readonly<Record<string, Price>> = {
  'gpt-6.2-astra': { input: 8, cachedInput: 0.4, output: 40 },
  'gpt-6.2-sol': { input: 2, cachedInput: 0.1, output: 10 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5 }
}

/** A dated snapshot (gpt-6.2-sol-2026-11-20) is priced as its model. */
export const priceOf = (model: string): Price | null => PRICES[model] ?? Object.entries(PRICES).find(([id]) => model.startsWith(`${id}-`))?.[1] ?? null

/** Dollars for one call: input not from the cache, cached input, and output (reasoning included). */
export const costOf = (model: string, u: { uncached: number; cached: number; output: number }) => {
  const p = priceOf(model)
  return p ? (u.uncached * p.input + u.cached * p.cachedInput + u.output * p.output) / 1_000_000 : 0
}

/** Models that can't turn reasoning off (effort "none"): the lowest they take is "low". */
export const reasonsAlways = (model: string) => /astra|sol/.test(model)
