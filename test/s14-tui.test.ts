import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Message = { role: string; content: string; toolCalls?: { arguments: string }[] };

const base = join(".ril", "evidence", "S18", process.env.EVIDENCE_VERSION ?? "local", "t4");
const cols = 100;
const rows = 46;
const bin = process.env.MIZERO_BIN!;
const rule = "─".repeat(cols);
const ready = { until: "❯ ", after: 400 };
const exitSteps = [ready, { send: "/exit" }, { after: 300, send: "\r" }];

const hs: [string, H][] = [];
let start: D;
let resumed: D;
let clean: D;
let resumeId = "";
let resumeWork = "";
let storedContext = 0;

const harness = async (name: string, script: object[] = []) => {
  const h = await createHarness(script as never);
  hs.push([name, h]);
  return h;
};
const sessionDirs = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id)) : [];
};
const at = (r: D, mark: number) => screen(Buffer.from(r.stdout).subarray(0, r.marks[mark]).toString(), cols, rows);
const cut = (text: string, width: number) => (text.length <= width ? text : text.slice(0, width - 1) + "…");

beforeAll(async () => {
  const hStart = await harness("start");
  const hResume = await harness("resume", [{ text: "hi there" }]);
  const hClean = await harness("clean-exit");
  const printed = await hResume.run(["-p", "hello"], { timeoutMs: 10000 });
  expect(printed.status).toBe(0);
  const dir = sessionDirs(hResume)[0]!;
  resumeId = dir.split("/").pop()!;
  resumeWork = realpathSync(hResume.work);
  const system = (JSON.parse(hResume.server.requests[0]!.body).messages as Message[]).find((m) => m.role === "system")!.content;
  const stored = (JSON.parse(readFileSync(join(dir, "transcript.json"), "utf8")) as Message[]).filter((m) => m.role !== "system");
  storedContext = Math.round((system.length + stored.reduce((sum, m) => sum + m.content.length + (m.role === "assistant" ? (m.toolCalls ?? []).reduce((s, c) => s + c.arguments.length, 0) : 0), 0)) / 4);
  [start, resumed, clean] = await Promise.all([
    drive(hStart, { bin: "sh", args: ["-c", 'cd "$HOME" && HOME="$(pwd -P)" exec env TERM=xterm-256color "$0"', bin], cols, rows, timeoutMs: 15000, steps: exitSteps }),
    drive(hResume, { bin: "env", args: ["TERM=xterm-256color", bin, "--resume"], cols, rows, timeoutMs: 15000, steps: exitSteps }),
    drive(hClean, {
      bin: "env",
      args: ["TERM=xterm-256color", "bash", "--norc", "--noprofile", "-c", '"$0"; printf "EXIT=%s PROMPT> " $?', bin],
      cols,
      rows,
      timeoutMs: 15000,
      steps: exitSteps,
    }),
  ]);
}, 60000);

afterAll(async () => {
  const errors: string[] = [];
  for (const [name, h] of hs) {
    const out = join(base, name);
    mkdirSync(out, { recursive: true });
    const dir = sessionDirs(h)[0];
    if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out).catch((e) => errors.push(`${name}: ${e}`));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

test("every step fired in each run", () => {
  expect([start.marks.length, resumed.marks.length, clean.marks.length]).toEqual([3, 3, 3]);
});

test("mizero with no arguments shows the strip as the last four rows: rule, the prompt, rule, the status line with ~ for home", () => {
  const v = at(start, 1);
  expect(v.lines).toHaveLength(rows);
  expect(v.lines.slice(-4)).toEqual([rule, "❯", rule, "0/400k · anthropic/claude-opus-5.5 · in 0 out 0 · ~"]);
  expect(v.lines.slice(0, -4).every((line) => line === "")).toBe(true);
  expect(v.cursor).toEqual({ row: rows - 3, col: 2 });
  expect(start.exit).toBe(0);
});

test("mizero --resume after a -p run shows the resumed line as the first content row and the stored context figure in the status", () => {
  const v = at(resumed, 1);
  const content = v.lines.filter((line) => line !== "");
  expect(content[0]).toBe(cut(`resumed session ${resumeId} · 1 turns · ${resumeWork}`, cols));
  expect(storedContext).toBeLessThan(1000);
  expect(v.lines.slice(-4)).toEqual([rule, "❯", rule, `${storedContext}/400k · anthropic/claude-opus-5.5 · in 0 out 0`]);
  expect(resumed.exit).toBe(0);
});

test("typing /exit and Enter exits 0 and leaves the shell prompt clean with the cursor on it", () => {
  const v = screen(clean.stdout, cols, rows);
  const content = v.lines.map((line, row) => [row, line] as const).filter(([, line]) => line !== "");
  expect(content.map(([, line]) => line)).toEqual(["EXIT=0 PROMPT>"]);
  expect(v.cursor).toEqual({ row: content[0]![0], col: "EXIT=0 PROMPT> ".length });
  expect(v.cursorVisible).toBe(true);
  expect([clean.icanon, clean.echo]).toEqual([true, true]);
});
