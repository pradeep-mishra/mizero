import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S11", process.env.EVIDENCE_VERSION ?? "local", "t3-strip");
const bin = process.env.MIZERO_BIN!;
const term = ["TERM=xterm-256color", bin];
const call = (id: string, args: object): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify(args) }] });

let hA: H;
let hB: H;
let A: D;
let B: D;

const sessionDir = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
};
const keep = (h: H, out: string) => {
  const dir = sessionDir(h);
  if (!dir) return;
  mkdirSync(out, { recursive: true });
  for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

beforeAll(async () => {
  const slow: Step = {};
  hA = await createHarness([
    slow,
    { text: ["first part\n", "second part\n", "third part\n"], gapMs: 700, usage: { prompt_tokens: 100, completion_tokens: 5 } },
  ]);
  Object.assign(slow, call("call_1", { command: hA.marker, description: "Wait a while", timeout_s: 2 }));
  A = await drive(hA, {
    bin: "env",
    args: term,
    cols: 100,
    rows: 46,
    timeoutMs: 25000,
    steps: [
      { until: "❯ ", after: 400 },
      { send: "go" },
      { after: 300, send: "\r" },
      { until: "$ sleep", after: 300 },
      { until: "first part", after: 100 },
      { until: "third part", after: 300 },
      { after: 600 },
      { after: 300, cols: 60, rows: 20 },
      { after: 800 },
    ],
  });
  hB = await createHarness([{ text: Array.from({ length: 100 }, (_, i) => `row ${String(i + 1).padStart(3, "0")}\n`), usage: { prompt_tokens: 100, completion_tokens: 5 } }]);
  B = await drive(hB, {
    bin: "env",
    args: term,
    cols: 100,
    rows: 46,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }, { until: "row 100", after: 600 }],
  });
}, 90000);

afterAll(async () => {
  if (hA) keep(hA, base);
  await hA?.cleanup(base);
  await hB?.cleanup(join(base, "full"));
}, 30000);

const view = (r: D, mark: number, cols: number, rows: number) => {
  const bytes = Buffer.from(r.stdout).subarray(0, r.marks[mark]).toString();
  const v = screen(bytes, cols, rows);
  while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
  return v;
};

const expectStrip = (v: ReturnType<typeof view>, cols: number) => {
  const n = v.lines.length;
  expect(v.lines[n - 4]).toBe("─".repeat(cols));
  expect(v.lines[n - 3]!.startsWith("❯")).toBe(true);
  expect(v.lines[n - 2]).toBe("─".repeat(cols));
  expect(v.lines[n - 1]!.trim().length).toBeGreaterThan(0);
  expect(v.lines[n - 1]).not.toMatch(/[─❯]/);
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
  expect(v.cursor.col).toBe(2);
};

test("the first screen is exactly rule, ❯, rule, status from row 0 with nothing above or below", () => {
  const v = view(A, 0, 100, 46);
  expect(v.lines).toHaveLength(4);
  expect(v.lines[0]).toBe("─".repeat(100));
  expect(v.lines[1]).toBe("❯");
  expect(v.lines[2]).toBe("─".repeat(100));
  expect(v.lines[3]!.trim().length).toBeGreaterThan(0);
  expect(v.scrollback).toBe(0);
  expect(v.cursor).toEqual({ row: 1, col: 2 });
  expect(v.lines.join("\n")).not.toMatch(/help|type|\?|placeholder/i);
});

test("the strip is the last four rows while a tool runs", () => {
  const v = view(A, 3, 100, 46);
  expect(v.lines.join("\n")).toContain("$ sleep");
  expectStrip(v, 100);
});

test("the strip is the last four rows while a reply streams", () => {
  const v = view(A, 4, 100, 46);
  expect(v.lines.join("\n")).toContain("first part");
  expect(v.lines.join("\n")).not.toContain("third part");
  expectStrip(v, 100);
});

test("the strip is the last four rows when the turn is done", () => {
  const v = view(A, 6, 100, 46);
  expect(v.lines.join("\n")).toContain("third part");
  expectStrip(v, 100);
});

test("the strip is the last four rows after a resize", () => {
  const v = view(A, 8, 60, 20);
  expectStrip(v, 60);
});

test("with a full screen the strip is the bottom rows of the window", () => {
  const v = view(B, 3, 100, 46);
  expect(v.lines.join("\n")).toContain("row 100");
  expect(v.scrollback).toBeGreaterThan(0);
  expect(v.lines.length - v.scrollback).toBeLessThanOrEqual(46);
  expect(v.cursor.row).toBeGreaterThanOrEqual(41);
  expect(v.cursor.row).toBeLessThanOrEqual(43);
  expectStrip(v, 100);
});
