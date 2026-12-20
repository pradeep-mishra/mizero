# mizero

A micro coding-agent harness for the terminal. The model gets one tool, `bash`, and decides everything through it.

- Interactive TUI and headless `-p`, both on one agent loop.
- Sessions saved to disk; `--resume` picks one up again.
- `AGENTS.md` added to the system prompt.
- Long sessions are compacted automatically, or with `/compact`.
- Any OpenAI-compatible Chat Completions endpoint (OpenRouter by default).

Written in Rust (current stable toolchain, built with cargo). Runs on macOS (Linux is untested). Node is only for the test suite (`npm run verify`); the program itself needs no Node.

## Get the code

```sh
git clone https://github.com/pradeep-mishra/mizero.git mizero
cd mizero
```

Build and Install run from this folder, the one holding `Cargo.toml`.

## Build

```sh
cargo build --release
```

The binary is `target/release/mizero`. Building needs a C compiler (the TLS library, rustls's crypto backend, compiles C); on macOS the Xcode command line tools have one.

## Install

```sh
cargo install --path . --root ~/.local
```

This copies `mizero` to `~/.local/bin`; put that folder on your PATH, or pick another `--root`. To put it on your PATH for this shell: `export PATH="$HOME/.local/bin:$PATH"`. Then check it:

`mizero --version` prints the version.

To remove it: `cargo uninstall mizero --root ~/.local`.

## Test

`cargo test` runs the Rust unit tests. `npm run verify` builds with cargo and runs the whole suite against `target/release/mizero`; it needs Node 22+ and `npm install` once. Node is used for nothing else.

## Configure

mizero reads `~/.mizero/config.json`. Every field is optional. Every value below except `apiKey` is the default:

```json
{
  "provider": "chat-completions",
  "baseURL": "https://openrouter.ai/api/v1",
  "apiKey": "$OPENROUTER_API_KEY",
  "model": "anthropic/claude-opus-5.5",
  "contextWindow": 400000,
  "maxOutputTokens": 32000,
  "bashTimeoutS": 120,
  "toolOutputMaxChars": 30000,
  "cacheControl": true
}
```

| Field | Meaning |
|---|---|
| `provider` | Only `chat-completions` exists. |
| `baseURL` | Any OpenAI-compatible endpoint. mizero posts to `<baseURL>/chat/completions`. |
| `apiKey` | The key, or `"$NAME"` to read it from env var `NAME`. No default. |
| `model` | Model id as the endpoint names it. |
| `contextWindow` | Tokens. Compaction starts at `contextWindow - 16000`. |
| `maxOutputTokens` | Max tokens per reply. |
| `bashTimeoutS` | Default timeout for each bash call, in seconds. |
| `toolOutputMaxChars` | Output longer than this is cut in the middle; the full output stays on disk. |
| `cacheControl` | Adds prompt-cache marks to the system message and the last message (for Anthropic models on OpenRouter). |

Env vars override the file:

| Env var | Overrides |
|---|---|
| `MIZERO_API_KEY` | `apiKey` |
| `MIZERO_BASE_URL` | `baseURL` |
| `MIZERO_MODEL` | `model` |
| `MIZERO_PROVIDER` | `provider` |

Order: flags beat env vars, env vars beat the file.

Quickest start with OpenRouter:

```sh
export MIZERO_API_KEY=sk-or-...
mizero
```

Another OpenAI-compatible endpoint:

```sh
export MIZERO_BASE_URL=https://example.com/v1
export MIZERO_API_KEY=sk-...
export MIZERO_MODEL=<model-id>
```

Set `"cacheControl": false` if that endpoint rejects the cache marks.

To see the file you have:

```sh run
cat ~/.mizero/config.json
```

Prefer `"apiKey": "$OPENROUTER_API_KEY"` over a literal key in the file. mizero removes `MIZERO_API_KEY` and the named env var from the bash tool's environment, but the model can still `cat` a literal key out of `config.json`.

## Run

Headless, one task, then exit:

```sh run
mizero -p "count the .ts files here"
```

```sh run
mizero -p "fix the failing test" --json
```

```sh run
mizero -p "carry on" --resume
```

```sh
mizero -p "carry on" --resume 20261208-141502-a3f9
```

Interactive, picking up the latest session:

```sh tui
mizero --resume
```

Interactive, a new session:

```sh tui
mizero
```

Ask before each command:

```sh tui
mizero --confirm
```

Pick a model for one run:

```sh
mizero --model anthropic/claude-opus-5.5
```

| Flag | Does |
|---|---|
| `-p "<prompt>"` | Headless. Final reply on stdout, progress on stderr. |
| `--json` | With `-p`: one JSON event per line on stdout. |
| `--resume [id]` | Resume a session. No id: the latest one. |
| `--model <name>` | Model for this run. |
| `--confirm` | Interactive only. Ask before each command. |
| `--version` | Print the version. |

Headless exit codes: `0` done, `1` error, `130` Ctrl+C, `143` SIGTERM. A bad command line prints one `error:` line and exits 1:

```sh run exit=1
mizero -p "count the .ts files here" --nope
```

```sh run exit=1
mizero -p
```

```sh run exit=1
mizero --model
```

`--json` event types: `text`, `reasoning`, `tool_start`, `tool_end`, `status`, `retry`, `notice`, `error`, `done`. The last line is `done {reply}` or `error {kind, message}`.

```sh
mizero -p "list the largest files" --json | jq -r 'select(.type=="done").reply'
```

YOLO by default: the model runs any command as you. Use `--confirm`, or a container or VM for untrusted work.

## Interactive TUI

The bottom of the screen shows the input box and a status line: context used/window, model, tokens in and out, and the cwd (left out when the window is too narrow for it). Replies stream into normal terminal scrollback, shown as markdown (headings, lists, code, tables), and wrap again when you resize the window. While a command runs, one dim line (the tool line) shows it. Press Ctrl+O when the turn ends to see the commands and their output.

Keys:

| Key | Does |
|---|---|
| Enter | Send. Text sent during a turn is queued and runs when the turn ends. |
| Alt+Enter, Shift+Enter, Ctrl+J | New line at the cursor. In Terminal.app Shift+Enter sends like Enter, so use Ctrl+J there (Alt+Enter only with "Use Option as Meta key" on). |
| Left / Right / Up / Down | Move the cursor. Up on the first row and Down on the last walk input history. |
| Delete | Remove the character at the cursor. |
| Shift+Left / Right / Up / Down | Select. Backspace or Delete removes the selection; typing or paste replaces it; a plain arrow clears it. |
| Paste | Arrives as one block, newlines kept. |
| Esc | Stop the running turn and kill its command. |
| Ctrl+C | Clear the input. On empty input, exit. |
| Ctrl+O | When no turn is running: show the full reasoning (collapsed as `thought for N tokens`) and the commands with their output from the last turn. |

With `--confirm`, each command asks `run this command? [y/N]`: `y` runs it, Enter or `n` refuses (the model is told `[refused by user]`), Esc stops the turn.

Slash commands:

| Command | Does |
|---|---|
| `/model <name>` | Switch model for the next request. Example: `/model anthropic/claude-opus-5.5` |
| `/clear` | Start a new session. |
| `/compact` | Summarize older messages now. |
| `/exit` | Quit. |

## Sessions

Each run gets a folder `~/.mizero/sessions/<id>/`, with id `YYYYMMDD-HHMMSS-xxxx`.

| File | Holds |
|---|---|
| `transcript.json` | Exactly what the model sees next call: a JSON array of messages, no system prompt. |
| `transcript.last_good.json` | The last transcript the API accepted. |
| `journal.jsonl` | One JSON line per event: start, request, usage, tool, transcript_edit, error, retry, compact, revert, end. |
| `outputs/tNNN_cK.txt` | Full output of bash call K in turn N. |
| `meta.json` | id, cwd, model, counters, transcript hash, tracked cwd. |

The model is told the `transcript.json` path and may edit it to drop noise. mizero reloads it before the next call. If the edit is not a valid message list, mizero keeps the old transcript and tells the model why.

After every turn a status note is added for the model, like `[mizero] turn 12 · context 48.2k/400k · in 310k out 9k · 4m12s`.

`--resume` restores the transcript and the last cwd. A command cut off by a crash gets the result `[interrupted]`.

```sh
ls ~/.mizero/sessions
mizero --resume 20261208-141502-a3f9
tail -n 5 ~/.mizero/sessions/20261208-141502-a3f9/journal.jsonl
```

## AGENTS.md

mizero appends these files to the system prompt when present:

- `AGENTS.md` in the working directory
- `~/.mizero/AGENTS.md`

```sh run
printf 'Run tests with: npm test\n' > AGENTS.md
mizero -p "make the tests pass"
```

## Compaction

When the context nears `contextWindow - 16000` tokens, or the provider says the request is too long, mizero summarizes older messages and keeps the recent ones. `/compact` does it on demand. You see `compacted the conversation: N messages to M`.

## The bash tool

- Each call runs in a fresh `bash -lc`, stdin closed.
- `cd` carries over to the next call; exported variables do not.
- Default timeout 120s; on timeout the whole process group is killed.
- Long jobs: `nohup CMD > LOG 2>&1 &` returns at once.
- Each result ends with `[exit N, Ts]` or `[killed after Ns timeout]`.

## When it fails

Every error is one line starting with `error:`. Paths under your home folder may print with `~`.

| Error | Fix |
|---|---|
| `no API key: set apiKey in ~/.mizero/config.json or MIZERO_API_KEY` | Set `MIZERO_API_KEY` or `apiKey`. If `apiKey` is `"$NAME"`, the message names `$NAME`: export it. |
| `the provider refused the API key (HTTP 401); ...` | Key wrong, expired or out of credit. Replace it. 403 shows the same line. |
| `HTTP 503 after 5 tries; ...` (also `network error`, `stream error`, `stream interrupted`) | Provider down, rate limited, or `baseURL` wrong. Check `baseURL` / `MIZERO_BASE_URL`, wait, retry. |
| `the provider rejected the request (HTTP 404); ...` | Usually an unknown `model` or a wrong `baseURL`. Check both. |
| `the model returned an empty reply 4 times; ...` | Retry, or pick another model. |
| `the conversation is too long for the model; ...` | Start fresh (`/clear` or a new run), or lower `contextWindow`. |
| `the model returned an empty summary; nothing was compacted` | Retry `/compact`, or `/clear`. |
| `cannot read ~/.mizero/config.json` | Fix the file's permissions. |
| `invalid JSON in ~/.mizero/config.json` | The file must be one JSON object. |
| `unknown provider: <x>` | Use `chat-completions`, or unset `MIZERO_PROVIDER`. |
| `cacheControl must be true or false` | Use a boolean, not a string. |
| `no session to resume in ~/.mizero/sessions` | No sessions yet. Run without `--resume`. |
| `no session named <id> in ~/.mizero/sessions` | Check the id with `ls ~/.mizero/sessions`. |
| `session <id> has no readable meta.json` | The session folder is damaged. Start a new one. |
| `session <id> has no valid transcript.json or transcript.last_good.json` | Both transcripts are broken, or the session never saved a turn (for example you quit before sending anything). Fix `transcript.json` by hand or start a new session. |
| `mizero needs an interactive terminal; ...` | stdin or stdout is not a TTY. Use `mizero -p "..."`. |
| `-p needs a prompt, ...` | Put the prompt right after `-p`. |
| `--confirm needs the interactive terminal` | Drop `--confirm` from `-p` runs. |
| `--model needs a model name` | Give a name after `--model`. |
| `unknown flag: <x>` | `-p` runs only. See the flag table above. |
| `/model needs a model name, ...` | Type `/model <name>`. |

If the terminal is left in a strange state (no echo, odd characters, hidden cursor) after a crash or a kill -9, type `reset` and press Enter (the keys may not echo). `stty sane` also works. mizero itself restores the terminal on Ctrl+C, `/exit`, SIGTERM and when the terminal closes.

The message `transcript.json is invalid; resuming from transcript.last_good.json` on resume is a warning, not an error: the session continues from the last accepted transcript.

For anything else, read the session's `journal.jsonl`. It never holds the API key.
