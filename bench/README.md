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
