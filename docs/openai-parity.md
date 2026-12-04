# Claude to OpenAI: parity checklist

Tomo ran every reply through the Claude Agent SDK, which started Claude Code, a 370 MB native binary. It now runs on its own agent runtime (`src/main/agent/runtime`) over the OpenAI Responses API, signed in with an OpenAI API key or Sign in with ChatGPT. The runtime keeps the SDK's `query()` contract (messages, hooks, MCP servers, sessions), so the rest of the app changed little.

Status: **done** means built and covered by automated tests. **Done, unverified** means built and tested against a mock, but not yet against the real service or platform (see the end).

## Sign-in and keys

| Feature (before) | Now | Status |
| --- | --- | --- |
| Claude sign-in (Claude Code's `/login`) | Sign in with ChatGPT in Settings: browser sign-in with PKCE on a loopback port, dynamic client registration, encrypted tokens in `chatgpt.json`, refresh, sign out with revoke (`runtime/chatgpt.ts`, `services/ChatGpt.ts`) | Done, unverified |
| Anthropic API key in Settings or `ANTHROPIC_API_KEY` | OpenAI API key in Settings or `OPENAI_API_KEY`, encrypted with the OS keychain | Done |
| Sign-in errors shown in plain words | Same, reworded for ChatGPT and OpenAI; a refused ChatGPT sign-in is dropped so Settings asks again | Done |
| Key kept away from MCP servers and commands | `OPENAI_API_KEY` is blanked for started MCP servers and Bash commands | Done |

## Models

| Feature (before) | Now | Status |
| --- | --- | --- |
| Fable, Opus, Sonnet, Haiku | GPT-6.2 Astra, GPT-6.2 Sol (default), GPT-6 Luna (small model for titles, memory, summaries) | Done |
| Effort levels and thinking off | Responses `reasoning.effort`; "off" is `none`, or `low` on models that always reason | Done |
| Judge capped below Opus | Judge capped at Sol | Done |
| Old chats with Claude model ids | Fall back to the default model | Done |
| Cost per reply | Computed from OpenAI prices with cached input (`runtime/pricing.ts`) | Done |

## The reply loop

| Feature (before) | Now | Status |
| --- | --- | --- |
| Streaming text line by line | SSE stream of `response.output_text.delta`, same `stream_event` messages | Done |
| Tool calls, parallel read-only calls | Function tools; read-only batches run side by side | Done |
| In-process MCP tool sets (browser, computer, memory, notes, team, video, schedule, recall) | Same `createSdkMcpServer` and `tool()` API, served in process | Done |
| The user's MCP servers (stdio, HTTP, SSE) | Connected by the runtime with the MCP SDK, with status, failure reasons and timeouts | Done |
| Tool search (deferred tools) | `ToolSearch` built in: names only until loaded, loaded tools kept across resumes | Done |
| Permission prompts (`canUseTool`) and deny with interrupt | Same | Done |
| PostToolUse and PostToolUseFailure hooks (context, `continue: false`) | Same | Done |
| Built-in Read, Glob, Grep, Bash | Rebuilt (`runtime/builtins.ts`), same input keys; Bash kills the process tree on stop | Done |
| WebSearch | Hosted `web_search` tool through a nested call, with sources | Done, unverified |
| Images and PDFs in prompts | `input_image` and `input_file` | Done, unverified for PDFs on a ChatGPT sign-in |
| Interrupt, Stop, max turns | Same results (`error_during_execution`, `error_max_turns`) | Done |
| Retries on overload and server errors | Up to 8 retries before the stream starts, honouring `retry-after`; a stream cut before any text is retried | Done |
| Context limit | Claude Code compacted; now `truncation: auto` drops the oldest turns, and Tomo's own rollover still bounds its chat | Done |
| Rate limit pause and auto-continue | Same pause; with no reset time reported it waits the default and continues | Done |

## Sessions and history

| Feature (before) | Now | Status |
| --- | --- | --- |
| Resume a session at a checkpoint, in place or as a fork | JSONL sessions in `sessions/`, one entry per message uuid, resume and fork by chain | Done |
| Running cost per session | Kept on each entry | Done |
| Failed calls resumable | Error entries are written, so a reply that ended on an error resumes there | Done |
| Old Claude Code sessions | Not readable by the new runtime: those chats carry their history as a transcript once, as chats from before Claude did | Done |
| Log export with every tool call | Reads the new session format (and the old one) | Done |

## Usage

| Feature (before) | Now | Status |
| --- | --- | --- |
| Plan usage meter (5-hour and weekly windows) | OpenAI reports no plan meter to apps. Settings says so and points to ChatGPT Settings › Usage | Not possible, by OpenAI's API |
| API key spend today, this week, this month | Same, from the runtime's cost | Done |

## Packaging

| Feature (before) | Now | Status |
| --- | --- | --- |
| Claude Code binary unpacked beside app.asar (355 MB) | Gone. Nothing ships outside app.asar | Done |
| macOS check that the binary is signed | Now checks nothing ships outside app.asar | Done, unverified (needs a Mac runner) |

## Not verified yet

These need real credentials or other machines, which this work didn't have:

- Sign in with ChatGPT against OpenAI's live service, and replies paid by a ChatGPT plan. The revoke and key-set URLs follow OpenAI's docs but were not called for real.
- Real replies on an OpenAI API key (the tests use a mock Responses server).
- Web search and PDF input against the live API.
- macOS and Windows builds, signing, and computer use on them.
