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
