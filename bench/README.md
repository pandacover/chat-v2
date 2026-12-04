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
