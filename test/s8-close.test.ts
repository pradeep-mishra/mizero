import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "close");
const cols = 200;
const rows = 30;
const bin = process.env.MIZERO_BIN!;
const term = (args: string[]) => ({ bin: "env", args: ["TERM=xterm-256color", ...args], cols, rows });
const needTty = 'error: mizero needs an interactive terminal; for a one-shot run use mizero -p "your prompt"';
const call = (command: string, description: string) => ({ toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command, description }) }] });
const pipeSteps: object[] = [];
const cwdSteps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "okdone" },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];
const exitSteps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "running sleep" },
  { after: 500, send: "/exit" },
  { after: 300, send: "\r" },
];

let hP: H, hC: H, hE: H;
let P: D, C: D, E: D;
let alive: number | null = null;

const dirs = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id)) : [];
};
const keep = (h: H, out: string) => {
  const dir = dirs(h)[0];
  mkdirSync(out, { recursive: true });
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};
const journal = (h: H) => {
  const dir = dirs(h)[0];
  const p = dir ? join(dir, "journal.jsonl") : "";
  return p && existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};
const lines = (r: D) => screen(r.stdout, cols, rows).lines.filter((l) => l !== "");
const restored = (r: D) => ({ exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: screen(r.stdout, cols, rows).cursorVisible });
const ok = { exit: 0, icanon: true, echo: true, cursorVisible: true };

beforeAll(async () => {
  hP = await createHarness([]);
  hC = await createHarness([call(`mkdir -p "$(printf 'd\\033[7mX')" && cd "$(printf 'd\\033[7mX')"`, "Enter folder"), { text: "okdone" }] as Step[]);
  const slow: Step = {};
  hE = await createHarness([slow]);
  Object.assign(slow, call(hE.marker, "Wait a while"));
  [P, C, E] = await Promise.all([
    drive(hP, { ...term(["bash", "--norc", "--noprofile", "-c", `"${bin}" | cat; echo EXIT=\${PIPESTATUS[0]}`]), steps: pipeSteps, timeoutMs: 8000 }),
    drive(hC, { ...term([bin]), steps: cwdSteps, timeoutMs: 20000 }),
    drive(hE, { ...term([bin]), steps: exitSteps, timeoutMs: 20000 }),
  ]);
  alive = spawnSync("pgrep", ["-f", hE.marker]).status;
}, 60000);

afterAll(async () => {
  const runs: [H | undefined, string][] = [[hP, "pipe"], [hC, "cwd-esc"], [hE, "exit-mid-bash"]];
  for (const [h, n] of runs) if (h) keep(h, join(base, n));
  const errors: unknown[] = [];
  for (const [h, n] of runs) await h?.cleanup(join(base, n)).catch((e) => errors.push(`${n}: ${e}`));
  if (errors.length) throw new Error(errors.join("; "));
}, 30000);

test("every step fired in each run", () => {
  expect([P.marks.length, C.marks.length, E.marks.length]).toEqual([pipeSteps.length, cwdSteps.length, exitSteps.length]);
});

test("1: 'mizero | cat' prints exactly one plain 'needs an interactive terminal' error line, no stack frame, exit 1", () => {
  expect(lines(P)).toEqual([needTty, "EXIT=1"]);
  expect(/^\s+at /m.test(P.stdout)).toBe(false);
});

test("1: 'mizero | cat' never leaves bracketed paste on", () => {
  const on = P.stdout.lastIndexOf("\x1b[?2004h");
  expect(on === -1 || P.stdout.lastIndexOf("\x1b[?2004l") > on).toBe(true);
  expect([P.icanon, P.echo]).toEqual([true, true]);
});

test("2: a cwd holding ESC bytes shows as caret text on the status line and is never written raw", () => {
  const before = screen(Buffer.from(C.stdout).subarray(0, C.marks[3]).toString(), cols, rows).lines;
  expect(before.findLast((l) => l.includes("/400k"))).toMatch(/work\/d\^\[\[7mX$/);
  expect(C.stdout.includes("\x1b[7m")).toBe(false);
  expect(restored(C)).toEqual(ok);
});

test("3: /exit while a bash call runs ends the journal with end aborted, kills the command, exits 0 restored", () => {
  const j = journal(hE);
  expect([j.at(-1)?.type, j.at(-1)?.reason]).toEqual(["end", "aborted"]);
  expect(alive).toBe(1);
  expect(restored(E)).toEqual(ok);
});
