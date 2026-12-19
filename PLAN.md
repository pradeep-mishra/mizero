# mizero — plan

A micro agent harness with a TUI. One tool: `bash`. Built for frontier models: the harness stays out of the way and the model decides everything.

Built **from scratch** to learn how a harness works. No LLM SDKs, no TUI frameworks.
Allowed crates (four): `serde_json`, `ureq` (rustls, no default features), `unicode-width`, `unicode-segmentation`. The test suite alone uses Node: `vitest`, `typescript`, `string-width`.

Inspiration: [microsoft/FreeHand runtime](https://github.com/microsoft/FreeHand/tree/main/src/freehand/runtime).

---

## 1. Decisions

| Area | Decision |
|---|---|
| Language | Rust (cargo, four crates) |
| API | `Provider` interface. v1 ships one: OpenAI-compatible Chat Completions (streaming, raw `fetch` + own SSE parser) |
| Transcript format | mizero's own neutral message format; providers convert to/from the wire format |
| Tools | One: `bash` |
| Execution | Fresh `bash -lc` per call, own process group, stdin `/dev/null`, output → file |
| cwd | Tracked across calls (env vars are not) |
| Safety | YOLO by default; `--confirm` to approve each command |
| Editing | Plain bash (heredocs, `sed`, `python3`, `git apply`). No helper scripts — FreeHand shows frontier models don't need them |
| Context | Model-editable `transcript.json` + auto-compaction fallback + `/compact` |
| Status line | Appended to the transcript after every turn |
| TUI | Custom renderer: append-only scrollback + small live region |
| Reasoning | Collapsed one-liner; Ctrl+O expands |
| v1 extras | Sessions + `--resume`, headless `-p`, AGENTS.md |
| v2 | Sign in with ChatGPT + Responses API provider (see §7) |
| Later | Images, cost display, sandboxing, `apply_patch` (only if edit failures show up in real runs) |

---

## 2. Architecture

```
            ┌──────────────┐   events    ┌─────────────┐
 user ────▶ │   TUI / -p   │ ◀────────── │    Agent    │
            └──────────────┘   submit()  │  (loop.ts)  │
                                         └──────┬──────┘
                          ┌─────────────────────┼─────────────────────┐
                          ▼                     ▼                     ▼
                   llm/Provider           tools/bash.ts         session/*.ts
                (neutral msgs ⇄ wire)   (spawn, kill, cwd)   (transcript, journal)
```

The Agent knows nothing about the UI. It emits typed events; the TUI and headless mode are two consumers.

```
src/
  main.rs             calls cli::run
  cli.rs              arg parsing (hand-written): -p, --resume [id], --model, --confirm, --json
  config.rs           env + ~/.mizero/config.json
  llm/
    types.rs          neutral Message, StreamEvent, Provider, ProviderError
    sse.rs            Server-Sent Events parser (bytes → events), shared by all providers
    retry.rs          backoff + jitter + retry-after, provider-agnostic
    providers/
      chat_completions.rs   v1: request build, delta accumulation, error classification
      (openai_responses.rs  v2)
  agent/
    turn_loop.rs      the turn loop
    events.rs         event types
    prompt.rs         system prompt + env info + AGENTS.md
    status.rs         status-line note
    compact.rs        summarization fallback
  tools/
    bash.rs           the only tool
  session/
    store.rs          session dir layout, meta.json
    transcript.rs     save / hash / reload-if-edited / last-good revert
    journal.rs        append-only JSONL log
  tui/
    terminal.rs       raw mode, key decoding
    renderer.rs       scrollback commit + live region diff
    look.rs           every glyph and colour code
    width.rs          cell width and graphemes
    input.rs          line editor (multi-line, history)
    markdown.rs       minimal streaming styling
    inline.rs         inline markdown (inline/regex.rs, characters.rs, patterns.rs)
    app.rs            wires agent events → screen
  headless.rs         -p mode
  sys.rs              the only unsafe: terminal, signals, process groups
  entropy.rs          random bytes and jitter
  jsnum.rs            JavaScript number text
  nodecompat.rs       Node string and path semantics
```

---

## 3. Session directory

`~/.mizero/sessions/<id>/`

| File | Purpose | Who writes |
|---|---|---|
| `transcript.json` | Exactly what the model sees next call, in mizero's neutral format (no system prompt) | Harness after every turn; **model may edit** |
| `transcript.last_good.json` | Last transcript the API accepted | Harness |
| `journal.jsonl` | Everything: calls, tool runs, usage, edits, errors | Harness, append-only |
| `outputs/t003_c1.txt` | Full output of each bash call | bash tool |
| `meta.json` | id, cwd, model, counters, transcript hash, last tracked cwd | Harness |

The system prompt tells the model the transcript path.

---

## 4. Core components

### 4.1 LLM layer (`llm/`)
The agent loop talks only to the `Provider` interface and the neutral types. Nothing outside `llm/providers/` knows a wire format.

**Neutral types** (`llm/types.ts`) — also the `transcript.json` format the model may edit:
```ts
type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; reasoning?: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };
type ToolCall = { id: string; name: string; arguments: string };  // arguments = raw JSON text

type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_call"; call: ToolCall }                         // emitted once, complete
  | { type: "usage"; input: number; output: number; cachedInput?: number }
  | { type: "done"; finish: "stop" | "tool_calls" | "length" | "other" };

interface Provider {
  id: string;                                                    // "chat-completions"
  stream(req: {
    model: string; system: string; messages: Message[]; tools: ToolSpec[];
    maxOutputTokens: number; signal: AbortSignal;
  }): AsyncIterable<StreamEvent>;                                // throws ProviderError
}

class ProviderError extends Error {
  kind: "retryable" | "overflow" | "rejected_input" | "auth" | "fatal";
  status?: number; retryAfterMs?: number; body?: string;
}
```
- `kind` is what the loop reacts to: `retryable` → backoff, `overflow` → force compact, `rejected_input` → restore last-good transcript, `auth` → refresh credentials once (v2) then fail, `fatal` → stop.
- Credentials come from an `auth()` function passed to the provider (`() => Promise<headers>`). v1: static API key. v2: OAuth token with refresh. The provider never reads config itself.

**v1 provider: `chat-completions`**
- `POST {baseURL}/chat/completions` with `stream: true`, `stream_options: {include_usage: true}`, `tools: [bash]`.
- **Neutral → wire**: `system` → first `system` message; `toolCalls` → `tool_calls: [{id, type:"function", function:{name, arguments}}]`; `tool` → `{role:"tool", tool_call_id, content}`.
- **SSE parser**: split on blank lines, read `data:` lines, stop at `[DONE]`. Handle chunks split mid-line.
- **Wire → events**: `content` → `text`; `reasoning_content` / `reasoning` → `reasoning`; `tool_calls[i]` merged by `index` (id + name first, `arguments` as fragments) and emitted as `tool_call` when the stream finishes.
- Error classification: 429/5xx/network → `retryable`; 401/403 → `auth`; 400 with "context length / maximum context / too long" → `overflow`; other 400/422 → `rejected_input`.
- Optional `cacheControl: true`: add `cache_control: {type:"ephemeral"}` to the system message and the last message (Anthropic models via OpenRouter).
- v1: reasoning is kept in the transcript but **not** sent back on the wire (portable).

**Shared**: `retry.ts` wraps any provider call (exponential backoff + jitter, honours `retryAfterMs`, max 5 tries). Abort via `AbortController` (Esc).

### 4.2 bash tool (`tools/bash.ts`)
Schema:
```json
{ "command": "string", "description": "string (5–10 words, for the UI)", "timeout_s": "integer, default 120" }
```
Run:
1. Open `outputs/tNNN_cK.txt` for writing.
2. Wrapped script: `trap 'pwd > "$MIZERO_CWD_FILE"' EXIT; <command>`.
3. `spawn('bash', ['-lc', script], { cwd: trackedCwd, stdio: ['ignore', fd, fd], detached: true, env })`.
   - stdout+stderr → **same file fd**: ordering is preserved, no pipes, background jobs (`nohup … &`) can't hang the call.
   - `detached: true` → own process group → `process.kill(-pid, 'SIGKILL')` on timeout / Esc kills children too.
4. env: inherit + `PAGER=cat GIT_PAGER=cat CI=1 TERM=dumb NO_COLOR=1`, `MIZERO_SESSION=<dir>`.
5. On exit: read the cwd file → new tracked cwd. Read output file; if > `maxChars` bytes (default 30k), **truncate the middle**: `head … [N bytes truncated; full output: <path>] … tail`.
6. Return `output + "[exit 0, 1.3s]"` or `"[killed after 120s timeout]"`.

Tool errors (bad JSON args, invalid timeout) are returned to the model as text, never thrown.

### 4.3 Agent loop (`agent/loop.ts`)
```
submit(userText):
  append user message
  loop:
    reloadTranscriptIfEdited()          # model may have edited it via bash
    maybeCompact()                      # fallback when near the window
    resp = callModel()                  # streams events to the UI
      on overflow error  → force compact once, retry
      on 400 after edit  → restore last_good, add a [harness] note, retry
      on empty reply     → retry (max 3)
    append assistant message (text + tool_calls)
    for each tool call: run bash, append tool result
    append status note
    save transcript, journal, meta
    if no tool calls and finish_reason != "length": done → reply is the final answer
```
- **Steering is out of v1**: input typed while a turn runs is queued and sent when the turn ends.
- **Unpaired tool calls** (crash or Esc mid-tool): before each call, add `"[interrupted]"` results for any `tool_call_id` without one.

### 4.4 Editable transcript (`session/transcript.ts`)
- After each turn: write `transcript.json`, store its sha256 in memory.
- Before each call: hash the file; if it differs → parse and validate (array of message objects).
  - Invalid → keep the in-memory transcript; add note `[harness] transcript.json could not be loaded (<err>)`.
  - Valid → adopt it; items appended since the last save (the current turn) are kept after it; add a note with the before/after counts.
- After the API accepts a request → copy it to `transcript.last_good.json`.

### 4.5 Status line (`agent/status.ts`)
After every turn, a short user-role note:
`[mizero] turn 12 · context 48.2k/400k · in 310k out 9k · 4m12s`
Context = `usage.prompt_tokens` from the last response.

### 4.6 Compaction fallback (`agent/compact.ts`)
- Trigger: `promptTokens > contextWindow - reserve` (reserve 16k), or overflow error, or `/compact`.
- Keep the most recent ~20k tokens of messages (never split a tool call from its result); summarize the rest.
- Summary call: separate request, no tools, structured format (Goal / Constraints / Done / In progress / Decisions / Next steps / Critical context — paths, errors, names verbatim).
- New transcript = `[user: "<summary>…</summary>"] + kept messages`.
- Token estimate when there's no usage yet: `chars / 4`.

### 4.7 System prompt (`agent/prompt.ts`)
Short: aim for about 400 tokens, like FreeHand's ~0.35K. No instructions on how to edit files; the model chooses. Contents:
- You are mizero, a coding agent with one tool, bash. The approach is yours.
- Environment: OS, shell, cwd, date, model.
- Commands: non-interactive, stdin closed; long jobs via `nohup CMD > LOG 2>&1 &`; long output is truncated in the middle and the full file path is given.
- Your context is in `<transcript path>`; you may edit it to remove noise. A status line follows each turn.
- A reply without a tool call ends the task: say what was done and where.
- Then `AGENTS.md` from the cwd (and `~/.mizero/AGENTS.md`) if present.

### 4.8 TUI (`tui/`)
**Model**: the terminal's own scrollback is the history. We only ever redraw the bottom live region.

- **terminal.ts**: `setRawMode`, decode keys (arrows, Alt+Enter, Esc vs escape sequences with a short timeout, bracketed paste `\e[200~`), hide/show cursor, resize events.
- **renderer.ts**:
  - `commit(lines)`: clear the live region, print lines (they become permanent scrollback), redraw the live region.
  - `setLive(lines)`: move the cursor up by the old height, clear to end of screen, print new lines. Diff to skip unchanged lines.
  - Wrap with `string-width`; the live region is capped to the terminal height.
- **Streaming text**: completed lines are committed as they arrive; only the partial line stays live.
- **Tool display**: `● <description>` then a dimmed `$ command`, then the last ~6 output lines + `[exit 0, 1.3s]`.
- **Reasoning**: live `thinking… 1.2k tokens`; committed as one dim line; Ctrl+O shows the full text of the last block.
- **Live region**: [partial stream] / spinner + status (model · ctx · tokens · cwd) / input box.
- **Keys**: Enter send · Alt+Enter newline · ↑/↓ history · Esc abort turn · Ctrl+C clear input / exit on empty · Ctrl+O expand reasoning.
- **Slash commands**: `/compact`, `/clear` (new session), `/model <name>`, `/exit`.
- **markdown.ts**: per-line styling only: headings bold, `code` cyan, code fences dim with a gutter, bullets. Stateful across lines (inside a fence or not).

### 4.9 Headless (`headless.ts`)
`mizero -p "task"`: final reply → stdout; progress → stderr; `--json` → one event per line on stdout. Exit code 0 done, 1 error, 130 aborted.

### 4.10 Config
Precedence: flags > env > `~/.mizero/config.json`.
```json
{
  "provider": "chat-completions",
  "baseURL": "https://openrouter.ai/api/v1",
  "apiKey": "$OPENROUTER_API_KEY",
  "model": "anthropic/claude-opus-4.5",
  "contextWindow": 400000,
  "maxOutputTokens": 32000,
  "bashTimeoutS": 120,
  "toolOutputMaxChars": 30000,
  "cacheControl": true
}
```
Env: `MIZERO_PROVIDER`, `MIZERO_BASE_URL`, `MIZERO_API_KEY`, `MIZERO_MODEL`.

---

## 5. Milestones (each one teaches one concept)

| # | Milestone | You learn | Done when |
|---|---|---|---|
| 0 | Scaffold: tsconfig, tsup, vitest, `bin/mizero` | Node CLI packaging | `mizero --version` works |
| 1 | Neutral types + `Provider` interface + SSE parser + `chat-completions` provider | How LLM streaming works; isolating wire formats | Unit tests with split chunks and recorded streams; streams "hello" from a real endpoint |
| 2 | bash tool | Processes, process groups, fds, timeouts | Tests: output order, timeout kills children, background job doesn't hang, cwd tracked |
| 3 | Agent loop + headless `-p` | The ReAct loop, tool-call round trips | `mizero -p "count .ts files here"` finishes correctly |
| 4 | Session store + journal + `--resume` | Persistence, crash safety | Kill mid-run, resume, unpaired calls repaired |
| 5 | System prompt + AGENTS.md | Prompting a bash-only agent | Agent edits a multi-file project with plain bash |
| 6 | Editable transcript + status line | Model-managed context | Agent trims its own transcript; bad edit is reverted |
| 7 | Compaction fallback + `/compact` | Summarization, token budgeting | Long session survives past the window |
| 8 | TUI: terminal + renderer | ANSI, raw mode, diff rendering | Static live region + scrollback commits without flicker |
| 9 | TUI: input, streaming, tool view, reasoning | Event-driven UI | Full interactive session |
| 10 | Polish: `--confirm`, errors, retries, resize | Robustness | Dogfood mizero on mizero |

Headless comes before the TUI on purpose: the agent works end-to-end before any UI code exists.

---

## 6. Known risks

- **Reasoning round-trip**: some providers (Anthropic via OpenRouter, interleaved thinking) want reasoning sent back with tool calls. v1 drops it; revisit if quality suffers.
- **Esc vs escape sequences**: a lone `\x1b` is ambiguous; needs a ~50ms timeout.
- **Model breaks transcript.json**: covered by validate + last-good revert.
- **YOLO**: the model can run anything as you. Run in a container/VM for untrusted tasks; `--confirm` otherwise.

---

## 7. v2: sign in with an account

### ChatGPT plan — supported
OpenAI documents "Sign in with ChatGPT" for open-source, locally run apps (developers.openai.com/siwc/token-sharing-open-source). Usage draws on the user's ChatGPT plan. FreeHand's `runtime/auth.py` is a working reference.

| Piece | Work |
|---|---|
| `auth/chatgpt.ts` | OAuth authorization-code + PKCE; local callback server on `127.0.0.1`; first sign-in uses the dynamic client id, then the issued one; verify the id token; refresh before expiry; serialize refreshes across processes |
| Storage | `~/.mizero/auth.json`, mode `0600`, written atomically. Tokens never logged, never in the journal or transcript |
| `llm/providers/openai-responses.ts` | Responses API (`/v1/responses`): `input` items instead of messages, `function_call` / `function_call_output` items, different SSE event names (`response.output_text.delta`, `response.function_call_arguments.delta`, `response.completed`, …) |
| CLI | `mizero login`, `mizero logout`, `mizero status`; config `"provider": "openai-responses", "auth": "chatgpt"` |
| Errors | Usage-limit error → stop with a clear message + link to the plan's usage page; `auth` → one refresh then ask to log in again |

No changes to the agent loop, transcript, TUI or bash tool: that's what the `Provider` interface is for.

### Claude plan (Free / Pro / Max) — not allowed
Anthropic's terms forbid third-party apps from offering Claude.ai login or using plan credentials or Claude Code's tokens (code.claude.com/docs/en/legal-and-compliance). mizero will **not** do this.
Allowed routes to Claude models: an Anthropic API key (Console), Amazon Bedrock, Google Vertex, Microsoft Foundry, or an OpenAI-compatible gateway in front of one of those. A native `anthropic-messages` provider can be added later the same way.
