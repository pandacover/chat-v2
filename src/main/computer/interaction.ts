import { Deferred, Effect } from 'effect'
import { notifyAll } from '../bounded'
import type { RuleId } from '@shared/rules'
import type { ScreenRect } from './platform/types'

/**
 * What an approval is for: a call under one of the bot's rules (agent/rules.ts), a request across
 * bots (team), or a tool of an MCP server the user connected (mcp, agent/mcp.ts). An approval asked
 * without one (the model's own ask before an irreversible step, a change to a bot, an MCP tool its
 * server marks destructive) is always the user's.
 */
export type ApprovalKind = RuleId | 'team' | 'mcp'

/** An approval Tomo may answer for the user: where it is asked, what it is, and what it is for. */
export interface DeputyRequest {
  readonly owner: Owner
  readonly title: string
  readonly detail: string
  readonly kind: ApprovalKind
}

/**
 * Answers approvals for the user where they let it (services/Chat.ts): approved, or left to the
 * user with a note for their card on why. Null when it isn't its to answer.
 */
export type Deputy = (
  request: DeputyRequest,
  signal: AbortSignal,
  /** Called once it starts deciding (the bot's name), so the reply can show that it is. */
  deciding?: (by: string) => void
) => Promise<{ approved: true } | { approved: false; note: string } | null>

/** The reply a wait belongs to, so the chat can show it in the right place. */
export interface Owner {
  readonly sessionId: string
  readonly messageId: string
}

/** A Show-me step: the control to spotlight (input space) and what to do with it. */
export interface TeachTarget {
  rect: ScreenRect
  instruction: string
  step: number
  total: number
  /** The wait's id, set once it waits, so a press on the overlay answers this step and no other. */
  id?: string
}

/**
 * How a Show-me step ended: done (Done, or "ok" typed), clicked (the user clicked inside the
 * spotlight), they couldn't find it, they handed the rest over ("Do it for me"), said something
 * else, or the reply was stopped.
 */
export type TeachOutcome =
  | { kind: 'done' }
  | { kind: 'clicked' }
  | { kind: 'cant_find' }
  | { kind: 'hand_over' }
  | { kind: 'said'; text: string }
  | { kind: 'stopped' }

/** What computer use is waiting on the human for; null when the wait is over. */
export type Waiting =
  | ({ kind: 'approval'; id: string; title: string; detail: string } & Owner)
  | ({ kind: 'teach'; id: string; instruction: string; step: number; total: number } & Owner)
  | null

/**
 * Moments where the model blocks on the human: approving a risky action, or performing a step in
 * Show-me mode. Each has at most one outstanding request; a new one releases the old.
 */
export const makeInteraction = (hooks: {
  /** Show or clear the Show-me spotlight. */
  readonly spotlight: (target: TeachTarget | null) => void
  /** The overlay frame goes while the human decides. */
  readonly notActing: () => void
}) => {
  let approval: { wait: Extract<Waiting, { kind: 'approval' }>; done: Deferred.Deferred<boolean> } | null = null
  let teach: { wait: Extract<Waiting, { kind: 'teach' }>; target: TeachTarget; done: Deferred.Deferred<TeachOutcome> } | null = null
  let seq = 0
  const listeners = new Set<(w: Waiting) => void>()
  const current = (): Waiting => approval?.wait ?? teach?.wait ?? null
  const changed = () => {
    const w = current()
    // Every listener hears, even after one throws: the waits queued for their turn (nextChange)
    // listen here too, and one that never heard would wait for good.
    notifyAll(listeners, w)
  }

  const resolveApproval = (id: string, approved: boolean) =>
    Effect.gen(function* () {
      if (!approval || approval.wait.id !== id) return false
      const d = approval.done
      approval = null
      yield* Deferred.succeed(d, approved)
      changed()
      return true
    })

  /** Resolve the step waiting for the user; with an id, only if it is still that one. */
  const resolveTeach = (outcome: TeachOutcome, id?: string) =>
    Effect.gen(function* () {
      if (!teach || (id !== undefined && teach.wait.id !== id)) return false
      const d = teach.done
      teach = null
      yield* Deferred.succeed(d, outcome)
      changed()
      return true
    })

  const mine = (o: Owner, w: Owner) => o.sessionId === w.sessionId && o.messageId === w.messageId

  /** Completes at the next change of what waits. */
  const nextChange = Effect.callback<void>((resume) => {
    listeners.add(on)
    function on() {
      listeners.delete(on)
      resume(Effect.void)
    }
    return Effect.sync(() => void listeners.delete(on))
  })

  return {
    /**
     * Shows Approve / Deny and waits for the answer. A new approval of the same reply releases its
     * old one (denied); another reply's waits its turn, so two chats never deny each other's.
     */
    requestApproval: (owner: Owner, title: string, detail: string) =>
      Effect.gen(function* () {
        while (approval && !mine(owner, approval.wait)) yield* nextChange
        if (approval) yield* resolveApproval(approval.wait.id, false)
        const done = yield* Deferred.make<boolean>()
        const entry = { wait: { kind: 'approval' as const, id: `ap_${++seq}`, title, detail, ...owner }, done }
        approval = entry
        hooks.notActing()
        changed()
        return yield* Deferred.await(done).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (approval !== entry) return
              approval = null
              changed()
            })
          )
        )
      }),
    resolveApproval,
    teach: (owner: Owner, target: TeachTarget) =>
      Effect.gen(function* () {
        if (teach) yield* resolveTeach({ kind: 'stopped' })
        const done = yield* Deferred.make<TeachOutcome>()
        const { instruction, step, total } = target
        const id = `t_${++seq}`
        const entry = { wait: { kind: 'teach' as const, id, instruction, step, total, ...owner }, target: { ...target, id }, done }
        teach = entry
        hooks.spotlight(entry.target)
        changed()
        return yield* Deferred.await(done).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (teach !== entry) return
              teach = null
              changed()
            })
          )
        )
      }),
    resolveTeach,
    teachPending: () => teach !== null,
    /** The Show-me step waiting now, even while an approval waits too. */
    teachWait: () => teach?.wait ?? null,
    /** The spotlight of the step waiting now (input space), if one waits. */
    teachTarget: (): TeachTarget | null => teach?.target ?? null,
    /** The control of step `id` moved: the spotlight follows it. Ignored once that step is over. */
    moveTeach: (id: string, rect: ScreenRect) =>
      Effect.sync(() => {
        if (!teach || teach.wait.id !== id) return false
        teach.target = { ...teach.target, rect }
        hooks.spotlight(teach.target)
        return true
      }),
    current,
    subscribe: (f: (w: Waiting) => void) => {
      listeners.add(f)
      return () => void listeners.delete(f)
    },
    clearTeach: () => Effect.sync(() => hooks.spotlight(null)),
    /** Deny and release everything outstanding (Stop, the reply ended); with an owner, only its waits. */
    cancelAll: (owner?: Owner) =>
      Effect.gen(function* () {
        if (approval && (!owner || mine(owner, approval.wait))) yield* resolveApproval(approval.wait.id, false)
        if (teach && (!owner || mine(owner, teach.wait))) {
          yield* resolveTeach({ kind: 'stopped' })
          hooks.spotlight(null)
        }
        if (!owner) hooks.spotlight(null)
      })
  }
}

export type Interaction = ReturnType<typeof makeInteraction>
