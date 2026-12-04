# Benchmarks

`scripts/bench/run.mjs` measures Tomo on this machine and saves the numbers here, in `results/<label>.json`. Run the same script on two commits, on the same machine, to compare them.

```bash
bun install && bun run build
# Linux needs a display: xvfb-run -a node …
node scripts/bench/run.mjs <playwright-core dir> --label <name> [--runs 5] [--messages 10] [--skip tests,typecheck,package,startup,messages,sqlite]
```

The model is replaced by a local server that answers at once (`scripts/bench/mock-model.mjs`, speaking both Anthropic's and OpenAI's APIs), so message times are Tomo's own overhead, not the model's. The header of `run.mjs` says what each number is.

- `baseline-main.json`: `main` at e51a195 (Claude Agent SDK), before the switch to OpenAI.
- `openai-chatgpt.json`: the `claude/openai-chatgpt` branch, on Tomo's own runtime over OpenAI's Responses API, same machine.

| | main (Claude Agent SDK) | OpenAI branch |
| --- | --- | --- |
| Message, app overhead (median) | 477 ms | 29 ms |
| First message | 486 ms | 86 ms |
| Composer ready after launch | 512 ms | 454 ms |
| Unpacked app | 642 MB | 283 MB |
| Files outside app.asar | 356 MB | 0 MB |
| Tests | 498 pass in 33 s | 558 pass in 35 s |

## Reliability under faults

`scripts/bench/faults.ts` breaks one network path at a time, the way a bad network, a failing server or a crash does, and counts how many trials still end with the whole, correct result. The model API is a fake (a fetch function), so it runs anywhere and nothing leaves the machine.

```bash
bun scripts/bench/faults.ts --label <name> [--trials 10] [--only drop-mid-text,…]
```

- `reliability-before.json`: `claude/openai-chatgpt` at f00065b.
- `reliability-after.json`: `claude/network-reliability`.

| Fault | Before | After |
| --- | --- | --- |
| HTTP 500/502/503 before the stream opens | 10/10 | 10/10 |
| 429 with Retry-After | 10/10 | 10/10 |
| Connection refused or reset before any answer | 10/10 | 10/10 |
| Broken events mixed into the stream | 10/10 | 10/10 |
| Stream closes before any text | 10/10 | 10/10 |
| Stream closes in the middle of the reply | 0/10 | 10/10 |
| Server accepts the request and never answers | 0/10 (hung) | 10/10 |
| Stream goes silent before any text | 0/10 (hung) | 10/10 |
| Stream goes silent in the middle of the reply | 0/10 (hung) | 10/10 |
| ChatGPT token refused as expired (401) | 0/10 | 10/10 |
| Web search's own stream drops | 0/10 | 10/10 |
| A user's stdio MCP server exits between calls | 0/5 | 5/5 |
| App dies while the second of two actions runs | 0/5 | 5/5 |
| Speech-to-text answers 503 once | 0/5 | 5/5 |
| Speech-to-text never answers | 0/5 (hung) | 5/5 |
| **All trials** | **50/130** | **130/130** |

A trial that has no result after 15 s counts as hung. Timeouts are shortened for the trials with `TOMO_HTTP_HEADERS_TIMEOUT_MS`, `TOMO_STREAM_IDLE_TIMEOUT_MS`, `TOMO_HTTP_TIMEOUT_MS` and `TOMO_RETRY_BASE_MS`; the app's defaults are 90 s to start answering, 5 minutes of silence in a stream, 2 minutes per voice transcription try, and a first retry after about 0.5 s.

## Time to first visual feedback

`scripts/bench/feedback.mjs` measures, for each user action, the time from the click or key press until the page first shows its effect (median of 7 runs, in the page with `performance.now` and a `MutationObserver`). It runs with no added delay, and again with 150 ms added to every call into the main process, which stands in for a busy main process or a slow disk.

```bash
bun run build
xvfb-run -a node scripts/bench/feedback.mjs <playwright-core dir> --label <name> [--reps 7] [--delays 0,150]
```

- `feedback-before-openai-chatgpt.json`: `claude/openai-chatgpt` at f00065b.
- `feedback-optimistic-ui.json`: `claude/optimistic-ui`, where actions show at once and roll back if the call fails.

| action | before, +0 ms | after, +0 ms | before, +150 ms | after, +150 ms |
| --- | --- | --- | --- | --- |
| open job | 3.7 | 0.7 | 159.9 | 0.7 |
| send (job thread) | 11.4 | 4.6 | 163.5 | 1.8 |
| edit message | 12.8 | 5.3 | 165.4 | 7.3 |
| regenerate | 9.0 | 3.5 | 162.9 | 4.5 |
| rename job | 4.2 | 3.0 | 306.3 | 2.9 |
| pin job | 5.7 | 2.3 | 308.0 | 3.5 |
| unpin job | 4.7 | 2.8 | 306.5 | 2.3 |
| mark job finished | 5.7 | 3.0 | 306.8 | 2.9 |
| reopen job | 4.7 | 2.8 | 305.1 | 2.4 |
| keep window on top | 2.5 | 0.8 | 153.4 | 0.8 |
| unpin window | 2.2 | 0.6 | 152.9 | 0.6 |
| switch model | 4.6 | 0.7 | 307.3 | 0.8 |
| attach file | 16.8 | 3.9 | 168.1 | 4.1 |
| delete job | 7.9 | 3.4 | 311.6 | 3.7 |
| send (Tomo) | 2.7 | 2.4 | 2.4 | 2.8 |

All times in ms. "Open job" shows the row selected and the chat dimmed at once; the chat itself still lands when it loads.

## Final: `main` vs `claude/tomo-final`

`claude/tomo-final` is the OpenAI branch with the reliability, deadlock, optimistic UI and long-chat work merged in, plus the code cuts. Both were measured back to back on the same machine (Linux, 4 vCPU Xeon 2.3 GHz, 15.7 GB), with the same scripts: `run.mjs --runs 5 --messages 10`, then `long-chat.mjs` with 200 messages. On `main`, the scripts from this branch were copied in uncommitted, since `main` has no `long-chat.mjs`.

- `final-compare-main.json`, `long-chat-final-compare-main.json`: `main` at e51a195.
- `final-compare-tomo-final.json`, `long-chat-final-compare-tomo-final.json`: `claude/tomo-final` at 9500103.

Ratio is main divided by final, so above 1 means the final branch is faster or smaller.

| Metric | main | final | Ratio |
| --- | --- | --- | --- |
| Message, app overhead (median of 10) | 402 ms | 19 ms | 21.2x |
| Before the model request | 339 ms | 14 ms | 24.2x |
| After the model answers | 61 ms | 5 ms | 12.2x |
| First message | 451 ms | 67 ms | 6.7x |
| Long chat, messages 1 to 20 (median) | 413 ms | 17 ms | 24.3x |
| Long chat, messages 181 to 200 (median) | 416 ms | 21 ms | 19.8x |
| First window after launch | 381 ms | 381 ms | 1.0x |
| Composer ready after launch | 481 ms | 447 ms | 1.08x |
| Memory, idle, all processes | 704 MB | 705 MB | 1.0x |
| Memory, idle, main process | 202 MB | 195 MB | 1.03x |
| Memory after 10 messages | 762 MB | 749 MB | 1.02x |
| Unpacked app | 642 MB | 283 MB | 2.3x |
| Files outside app.asar | 356 MB | 0 MB | n/a |
| Built main bundle | 2.6 MB | 3.4 MB | 0.76x (own runtime now bundled) |
| SQLite: write 4000 messages, 40000 lines | 1472 ms | 1343 ms | 1.10x |
| SQLite: load a chat's path | 0.39 ms | 0.56 ms | 0.70x |
| SQLite: list chats | 1.53 ms | 1.57 ms | 0.97x |
| Tests | 498 pass in 33 s | 633 pass in 40 s | 135 more tests |
| Typecheck | 9.2 s | 9.3 s | 1.0x |

Message times use a local stand-in model that answers at once, so they are Tomo's own overhead, not the model's. Real replies are dominated by the model, so a user will not see a 21x faster reply end to end. SQLite times are sub-millisecond and move by a few tenths between runs.
