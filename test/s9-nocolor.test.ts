import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Spec = { until?: string; after?: number; send?: string };
type Run = { h: H; r: D; steps: Spec[] };

const base = join(".ril", "evidence", "S9", process.env.EVIDENCE_VERSION ?? "local", "t6", "nocolor");
const cols = 100;
const rows = 46;
const start: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }];
const finish: Spec[] = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const call = (id: string, command: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Step" }) });

const hs: H[] = [];
const go = async (script: Step[], steps: Spec[], args: string[] = []): Promise<Run> => {
  const h = await createHarness(script);
  hs.push(h);
  writeFileSync(join(h.work, "a.txt"), "body\n");
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", "NO_COLOR=1", process.env.MIZERO_BIN!, ...args], cols, rows, timeoutMs: 30000, steps });
  return { h, r, steps };
};

let expanded: Run;
let asking: Run;

beforeAll(async () => {
  [expanded, asking] = await Promise.all([
    go([{ toolCalls: [call("c1", "cat a.txt"), call("c2", "false")] }, { text: "zzdone" }], [...start, { until: "zzdone", after: 600 }, { send: "\x0f" }, { after: 700 }, ...finish]),
    go([{ toolCalls: [call("c1", "echo hi")] }, { text: "zzdone" }], [...start, { until: "run this command?", after: 900 }, { send: "n" }, { until: "zzdone", after: 300 }, ...finish], ["--confirm"]),
  ]);
}, 90000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) {
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    if (dir) {
      mkdirSync(join(base, String(i)), { recursive: true });
      for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, String(i), f));
    }
    await h.cleanup(join(base, String(i)));
  }
}, 60000);

const lines = (c: Run, mark?: number) => screen(Buffer.from(c.r.stdout).subarray(0, mark === undefined ? undefined : c.r.marks[mark]).toString(), cols, rows).lines;

test("every run finished its steps and exited 0", () => {
  for (const c of [expanded, asking]) expect([c.r.marks.length, c.r.exit]).toEqual([c.steps.length, 0]);
});

test("path 9: under NO_COLOR=1 the summary digits are in place and no SGR is written", () => {
  expect(lines(expanded).filter((l) => /^  (Read|Ran|Searched) /.test(l))).toEqual(["  Read 1 file, ran 1 shell command"]);
  expect(expanded.r.stdout).not.toMatch(/\x1b\[[\d;]*m/);
});

test("path 9: under NO_COLOR=1 Ctrl+O still shows '[exit 0' and '[exit 1' rows", () => {
  const ls = lines(expanded);
  expect(ls.some((l) => /^  └ \[exit 0, \d+(\.\d+)?s\]$/.test(l))).toBe(true);
  expect(ls.some((l) => /^  └ \[exit 1, \d+(\.\d+)?s\]$/.test(l))).toBe(true);
});

test("path 9: under NO_COLOR=1 the confirm prompt 'run this command?' is in place and no SGR is written", () => {
  const ls = lines(asking, 3).filter((l) => l !== "");
  expect(ls.some((l) => l === "  run this command? [y/N] enter or n refuses, esc stops the turn"), JSON.stringify(ls.slice(-8))).toBe(true);
  expect(ls.includes("  $ echo hi")).toBe(true);
  expect(asking.r.stdout).not.toMatch(/\x1b\[[\d;]*m/);
});
