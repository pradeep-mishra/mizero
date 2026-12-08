Trusted: yes (5b15373e26e53c556fc58fbcbc1e02d7cf89ac00)
# verify: mizero proof kit

Feature maps: `.ril/docs/verification/feature-map/S1.md` to `S8.md`. Spec: `.ril/docs/spec.md`. Design: `.ril/docs/design.md`. Look rules: `.ril/docs/design-language.md`. Screens: `.ril/docs/screens.md`, references in `.ril/docs/mockups/chosen/`.

Tools: only those in `.ril/tools.json` (node 22+, npm, git, bash, python3, pgrep) plus the project's dev dependencies. Nothing else is installed for the kit.

## Starting state (recreated every run)
- A fresh folder from `mktemp -d` is the run root `$R`. Inside: `home/` (throwaway `HOME`), `work/` (throwaway working folder), `prefix/` (npm prefix for the packed install).
- Every mizero process gets `HOME=$R/home`, `cwd` inside `$R/work`, `MIZERO_API_KEY` set to a canary `sk-or-v1-canary-<random>`, and `home/.mizero/config.json` with `baseURL` pointing at the fake server. Nothing reads the person's real `~/.mizero`.
- Pinned: dates are not asserted except by shape; the model is a scripted fake server, so replies are fixed; sleeps use a unique marker `sleep 60.<random>`; every run has a wall-clock limit (a hang is a fail); each test gets its own port from the OS.
- The canary applies to every fake-server run. S7 real runs are the only exception: `home/.mizero/config.json` is a symlink to the person's config, and the child env drops `MIZERO_API_KEY`, `MIZERO_BASE_URL` and `MIZERO_MODEL` so the config file decides; nobody opens, prints or copies it.

## Launch as a person gets it
1. `npm ci` in the project.
2. `npm run verify` builds with tsup, runs `npm pack`, installs the tarball into `$R/prefix` outside the project, and every proof runs `$R/prefix/bin/mizero`, never `dist/` or `src/`.

## Doctor (after any stop)
Run, in order, and stop on the first failure:
1. `node --version` prints v22 or higher; `npm --version`, `python3 --version`, `bash --version` print a version.
2. `node_modules/.bin/tsc --version` works (dependencies installed).
3. Free port check: the fake server binds port 0 and prints its port.
4. `$R/prefix/bin/mizero --version` prints a version and exits 0 (the packed install is alive).
5. No stale process: `pgrep -f mizero-proof` finds nothing.
A Doctor failure is kit drift or a missing tool, never a product pass or fail.

## The verify command: `npm run verify`
Reruns, from scratch, in this order:
1. tsup build.
2. `npm pack` and install into a throwaway prefix.
3. `vitest run`, which holds every check below.
4. Prints vitest's summary line and a final line `checks: <n>` with the total number of passed checks. It exits non-zero on any failure, on any skipped check, or on zero checks.
`npm run verify -- --real` adds the S7 real-model tasks.

### Static checks (run as vitest tests)
- `types`: `tsc --noEmit` exits 0 (strict).
- `comments`: a script using `ts.createScanner` with `skipTrivia: false` counts `SingleLineCommentTrivia` and `MultiLineCommentTrivia` in every `.ts`, `.mts`, `.mjs` file in the repo outside `node_modules`, `dist` and `coverage` (root configs such as `vitest.config.ts` included), and in `bin/mizero`. It must print `comment tokens: 0`. The `#!` line is not a comment. A grep does not count. `test/pty_drive.py` has no shebang and runs via `python3 test/pty_drive.py`; the same check fails on any line of it that starts with `#` after spaces or holds ` #`.
- `deps`: `package.json` `dependencies` keys equal `{picocolors, string-width}`; `devDependencies` keys are a subset of `{typescript, tsup, vitest, @types/node}`.

### Cross-cutting checks (every cli proof)
- Key canary: stdout, stderr, `--json` output and every file under `$R/home` contain zero hits for the canary.
- Pairing: the fake server answers an unscripted 400 `invariant` for any request with an orphan or missing tool result; any `invariant` in its log fails the test.
- Leftovers: after each test `pgrep -f <marker>` finds nothing.
- Count floor: the verifier's self-run writes the printed check count to `.ril/evidence/check-baseline.txt`. Any later run whose count is below the stored number fails, unless the verifier rewrites the baseline after a map shrank.

### Scripted look rules (S8, from `design-language.md`, on recorded pty runs and the source)
Each is one check, numbered as in the file.
- 1 committed lines never change after commit; 2 live region order partial line, status, input; 3 no box-drawing characters except the `│` fence gutter; 4 no line wider than the terminal and live region never taller.
- 5 no SGR escape literal in `src/`; cursor and clear escapes only in `src/tui/terminal.ts` and `src/tui/renderer.ts`.
- 6 SGR codes in a recorded run are a subset of 1, 2, 22, 31, 33, 36, 39; no background, no inverse (SGR 7).
- 7 no file in `src/` except `src/tools/bash.ts` names `NO_COLOR`, `FORCE_COLOR` or `TERM` as a whole word (`SIGTERM` does not count); `createColors` never called; a run with `NO_COLOR=1` has no SGR codes.
- 8 under `NO_COLOR=1`, `error:`, `[exit N`, `run this command?`, `> ` still appear in the same places.
- 9 to 14 text roles: user message bold with `> `; fence lines dim with `│ `; `code` cyan; tool block `● `, dim `  $ command`, last 6 output lines, dim `  [exit N, Xs]`; `thought for N tokens (ctrl+o to expand)`; status line shape; input line `> ` with the cursor after the last typed character.
- 15 first byte after Enter: time measured and reported; not a pass condition.
- 16 error line shape `error: ...`, no stack frame, no key.
- 17 confirm prompt text and keys; default is refuse.
- 18 resume line `resumed session <id> · N turns · <cwd>`.
- 19 terminal restored after `/exit` and after Ctrl+C on empty input.
- 20 none of `retryable`, `overflow`, `rejected_input`, `fatal`, `ERR`, `WARN`, `INFO`, `DEBUG` and no emoji.
- 21 non-ASCII limited to `●` `│` `·` `…` and U+2800 to U+28FF.

## Visual floor (S8, kit rule 13)
Per screen in `screens.md` (idle, streaming, tool, reasoning collapsed and expanded, confirm, resume, error, mid-turn), a check on the pty text and screenshots: no clipped or overlapping text, no empty scroll area, no undersized control, no low contrast, no block repeated across screens, no unused window space, no custom control where the system has one. Then an independent critic answers yes or no per screenshot, citing a region, and lists the screens and states seen; it compares each screenshot with `.ril/docs/mockups/chosen/<screen>.png`. A script or critic fail blocks done; a critic pass alone is advisory. At most 3 fix rounds, every screen rechecked.

## Evidence
- Saved under `.ril/evidence/<id>/<saved version>/`, verbatim, non-empty: raw stdout, stderr, exit codes, fake-server request logs, journals, session listings, pty recordings, screenshots, vitest output, `pgrep` output. Never retyped or tidied.
- Zero checks, an empty file, or a gap is never a pass.
- S7 real-run evidence holds usage figures and results only; the key never appears.

## Real-app runs
- Only S8 opens a real window: Terminal.app or iTerm2, one window of its own, one launch per verifier, running all the S8 screenshot checks, back to back, then closing that window. Keys go only to that window. If the window or app cannot be opened, the verdict is `blocked`.
- Red once in the self-run; then one batch per plan for proofs, one after each implementer if the plan says so.
- Everything else runs headless in the pty or spawn harness with no window.

## Break-it pass
Each map names its own. Each run saved as evidence. A pass that skips the break-it runs is not proven.

## Cleanup
Remove `$R` entirely after copying the evidence out; kill leftover processes by marker; close the S8 window. Leave nothing in the person's `~/.mizero`, project folder or home.

## Not covered
- Linux: macOS only.
- A literal key in `config.json` is readable by the model through `cat` under YOLO; only the env route is stripped.
- The fake server stands in for real providers in S1 to S6 and S8.
- S7 real tasks are four fixed tasks; quality on the person's own work is theirs to judge.
- Feel (speed, flicker) beyond screenshots and the pty recording; startup time is reported only.
- Whether the code reads well: the final full code review.
