# Waits in Tomo's main process

Every wait in the main process falls into one of three groups. A new wait should too.

1. **Bounded.** It has a time limit (`within` or `orAfter` in `src/main/bounded.ts`, or its own timer), and on timeout it kills or closes what it waited on.
2. **Ends with its reply.** It runs inside a reply and stops when that reply's signal aborts (Stop, a new message, quitting).
3. **A person's decision.** An approval or a sign-in waits for the user. Stop ends it.

## Rules that keep it deadlock free

- **One SQLite connection per process, short writes.** Transactions use `begin immediate`, so two processes never deadlock upgrading a read lock. `busy_timeout` makes another process's write a short wait, not an error. A failed transaction always rolls back.
- **One Tomo per profile.** `requestSingleInstanceLock` stops a second app from opening the same database.
- **No nested locks.** The only semaphores are per-thread (one reply per chat, in `FiberMap`) and the approval queue. Neither is taken while the other is held.
- **Claims are atomic.** Continue claims a message inside one database call, so two presses or a press in the gap after a reply ends start it once.
- **Cleanup is unconditional.** `Effect.ensuring` (not `try/finally` inside `Effect.gen`, which does not run when a yielded effect fails), and a reply's end always tells windows and listeners, even when saving its usage fails.
- **Listeners can't break the caller.** `notifyAll` calls each one inside its own try.
- **Child processes settle once.** Every tool runner ends on timeout even if the process ignores SIGTERM or a child it started keeps the pipe open (`exit`, then a short drain, then give up).
- **Approvals run one at a time.** Calls that run side by side ask in turn, so a newer approval can't deny an older one.

## Limits

| Wait | Limit |
| --- | --- |
| SQLite busy | 3 s |
| Tool set cleanup at the end of a reply | 10 s |
| Page script / assistant's page code / debugger command or capture | 10 s / 30 s / 10 s |
| Video worker start / frames | 15 s / 35 s |
| Pointing capture | 10 s |
| Windows control host start | 60 s |
| Linux / macOS desktop tool | 15 s / 20 s, then SIGKILL and a 2 s grace |
| Login shell PATH | its own timeout, then SIGKILL |

## Not proven

- Network waits (stream idle, header timeouts, retry deadlines, token refresh, ElevenLabs) rely on the reply's signal. Without Stop they wait as long as the server holds the connection.
- A tool call may run up to 24 h (`TOOL_TIMEOUT_MS`), and an approval has no time limit, by design.
- The single-instance lock, the overlay crash handling, the video worker start and pointing bounds are checked by reading only: their tests would need Electron.
- The stress test (`test/deadlock.test.ts`, "stress") also passes on the code before these fixes. It guards against regressions; the targeted tests are what show each fix.
