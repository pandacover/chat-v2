// Svelte transitions don't honour prefers-reduced-motion on their own; these do.
import { fade as svelteFade, fly as svelteFly, slide as svelteSlide } from 'svelte/transition'
import type { FadeParams, FlyParams, ScaleParams, SlideParams } from 'svelte/transition'

const reduce = window.matchMedia('(prefers-reduced-motion: reduce)')

/** The app's single easing curve, matching --ease-out in CSS. */
export const ease = (t: number) => {
  // cubic-bezier(0.2, 0.8, 0.2, 1) approximated by an exponential ease-out.
  return t === 1 ? 1 : 1 - Math.pow(2, -10 * t)
}

const gate = <P extends { duration?: number }>(p: P): P => (reduce.matches ? { ...p, duration: 0 } : p)

export const fade = (node: Element, p: FadeParams = {}) => svelteFade(node, gate({ duration: 160, easing: ease, ...p }))
export const fly = (node: Element, p: FlyParams = {}) => svelteFly(node, gate({ duration: 220, easing: ease, y: 6, ...p }))
export const slide = (node: Element, p: SlideParams = {}) => svelteSlide(node, gate({ duration: 200, easing: ease, ...p }))
/**
 * Folds a part of a flex column away, its gap to the part before it included, so what follows
 * moves up in one glide instead of a slide and a final snap of the gap.
 */
export const collapse = (node: Element, p: { duration?: number } = {}) => {
  const el = node as HTMLElement
  const h = el.offsetHeight
  const mt = parseFloat(getComputedStyle(el).marginTop) || 0
  const gap = el.previousElementSibling ? parseFloat(getComputedStyle(el.parentElement!).rowGap) || 0 : 0
  return gate({
    duration: 200,
    easing: ease,
    ...p,
    css: (t: number) => `overflow:hidden;height:${t * h}px;margin-top:${mt * t - gap * (1 - t)}px;opacity:${t}`
  })
}
/**
 * Grows in from a little smaller, fading in. Svelte's own scale reads the element's computed
 * transform and opacity first, which makes the browser work out the page's styles at once, once
 * per pop: the send button pops twice a message. Nothing that pops has a transform or opacity of
 * its own, so this starts from none and skips that read.
 */
export const pop = (_node: Element, p: ScaleParams = {}) => {
  const { start = 0.97, opacity = 0, ...rest } = p
  const sd = 1 - start
  const od = 1 - opacity
  return gate({
    duration: 180,
    easing: ease,
    ...rest,
    css: (_t: number, u: number) => `transform: scale(${1 - sd * u}); opacity: ${1 - od * u}`
  })
}
