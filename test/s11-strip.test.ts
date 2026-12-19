import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";
import { emulate, type Size } from "./reflow";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S11", process.env.EVIDENCE_VERSION ?? "local", "t3-strip");
const bin = process.env.MIZERO_BIN!;
const term = ["TERM=xterm-256color", bin];
const frameEnd = "\x1b[?2026l";
const rule60 = `\x1b[2m${"─".repeat(60)}\x1b[22m`;
const resizedStrip = `${rule60}\r\r\n❯ \r\r\n${rule60}`;
const call = (id: string, args: object): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify(args) }] });

let hA: H;
let hB: H;
let hC: H;
let hE: H;
let A: D;
let B: D;
let C: D;
let E: D;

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
      { until: "running sleep", after: 300 },
      { until: "first part", after: 0 },
      { until: "third part", after: 300 },
      { after: 600 },
      { after: 300, cols: 60, rows: 20 },
      { until: resizedStrip, after: 0 },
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
  hC = await createHarness([]);
  const typed = Array.from({ length: 12 }, (_, i) => `l${String(i + 1).padStart(2, "0")}`);
  C = await drive(hC, {
    bin: "env",
    args: term,
    cols: 100,
    rows: 46,
    timeoutMs: 15000,
    steps: [{ until: "❯ ", after: 400 }, ...typed.flatMap((t, i) => [{ send: t }, ...(i < 11 ? [{ after: 80, send: "\x1b\r" }] : [])]), { after: 600 }],
  });
  hE = await createHarness([{ text: "short reply", usage: { prompt_tokens: 100, completion_tokens: 5 } }]);
  E = await drive(hE, {
    bin: "env",
    args: term,
    cols: 100,
    rows: 20,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }, { until: "short reply", after: 600 }, { after: 300 }, { after: 100, rows: 46 }, { after: 800 }, { after: 100, rows: 14 }, { after: 800 }],
  });
}, 90000);

afterAll(async () => {
  if (hA) keep(hA, base);
  await hA?.cleanup(base);
  await hB?.cleanup(join(base, "full"));
  await hC?.cleanup(join(base, "input"));
  await hE?.cleanup(join(base, "resize"));
}, 30000);

const viewTo = (r: D, end: number, cols: number, rows: number) => {
  const bytes = Buffer.from(r.stdout).subarray(0, end).toString();
  const v = screen(bytes, cols, rows);
  while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
  return v;
};
const view = (r: D, mark: number, cols: number, rows: number) => viewTo(r, r.marks[mark]!, cols, rows);
const throughFrameWith = (r: D, text: string, from = 0) => {
  const bytes = Buffer.from(r.stdout);
  const at = bytes.indexOf(text, from);
  expect(at).toBeGreaterThanOrEqual(0);
  const end = bytes.indexOf(frameEnd, at);
  expect(end).toBeGreaterThanOrEqual(0);
  return end + frameEnd.length;
};

const expectStrip = (v: ReturnType<typeof view>, cols: number, rows: number) => {
  const n = v.lines.length;
  expect(n - v.scrollback).toBe(rows);
  expect(v.lines[n - 4]).toBe("─".repeat(cols));
  expect(v.lines[n - 3]!.startsWith("❯")).toBe(true);
  expect(v.lines[n - 2]).toBe("─".repeat(cols));
  expect(v.lines[n - 1]!.trim().length).toBeGreaterThan(0);
  expect(v.lines[n - 1]).not.toMatch(/[─❯]/);
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
  expect(v.cursor.col).toBe(2);
};

test("the first screen has rule, ❯, rule, status as the last 4 rows of the window and blank rows above", () => {
  const v = view(A, 0, 100, 46);
  expect(v.lines).toHaveLength(46);
  expect(v.lines.slice(0, 42).every((l) => l === "")).toBe(true);
  expect(v.lines[42]).toBe("─".repeat(100));
  expect(v.lines[43]).toBe("❯");
  expect(v.lines[44]).toBe("─".repeat(100));
  expect(v.lines[45]!.trim().length).toBeGreaterThan(0);
  expect(v.scrollback).toBe(0);
  expect(v.cursor).toEqual({ row: 43, col: 2 });
  expect(v.lines.join("\n")).not.toMatch(/help|type|\?|placeholder/i);
});

test("the strip is the last four rows while a tool runs", () => {
  const v = view(A, 3, 100, 46);
  expect(v.lines.join("\n")).toContain("running sleep");
  expect(v.lines[0]).toMatch(/^❯ go/);
  expectStrip(v, 100, 46);
});

test("the strip is the last four rows while a reply streams", () => {
  const v = viewTo(A, throughFrameWith(A, "first part"), 100, 46);
  expect(v.lines.join("\n")).toContain("first part");
  expect(v.lines.join("\n")).not.toContain("third part");
  expect(v.lines[0]).toMatch(/^❯ go/);
  expectStrip(v, 100, 46);
});

test("the strip is the last four rows when the turn is done", () => {
  const v = view(A, 6, 100, 46);
  expect(v.lines.join("\n")).toContain("third part");
  expect(v.lines[0]).toMatch(/^❯ go/);
  expect(v.lines.join("\n")).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
  expectStrip(v, 100, 46);
});

test("the strip is the last four rows after a resize", () => {
  const v = viewTo(A, throughFrameWith(A, resizedStrip, A.marks[7]), 60, 20);
  expectStrip(v, 60, 20);
});

test("with a full screen the strip is the bottom rows of the window", () => {
  const v = view(B, 3, 100, 46);
  expect(v.lines.join("\n")).toContain("row 100");
  expect(v.scrollback).toBeGreaterThan(0);
  expect(v.lines.length - v.scrollback).toBeLessThanOrEqual(46);
  expect(v.cursor.row).toBeGreaterThanOrEqual(41);
  expect(v.cursor.row).toBeLessThanOrEqual(43);
  expectStrip(v, 100, 46);
  const kept = v.lines.slice(0, v.scrollback);
  expect(v.lines[0]).toMatch(/^❯ go/);
  expect(kept.filter((l) => l === "")).toHaveLength(1);
  expect(kept.slice(0, 3).map((l) => l.slice(0, 3))).toEqual(["❯ g", "", "● r"]);
});

test("with 12 input lines the strip is rule, 8 input rows, rule, status as the last rows and nothing blank sits inside it", () => {
  const v = view(C, C.marks.length - 1, 100, 46);
  const n = v.lines.length;
  expect(n - v.scrollback).toBe(46);
  expect(v.lines[n - 11]).toBe("─".repeat(100));
  expect(v.lines.slice(n - 10, n - 2).map((l) => l.slice(2))).toEqual(["l05", "l06", "l07", "l08", "l09", "l10", "l11", "l12"]);
  expect(v.lines[n - 2]).toBe("─".repeat(100));
  expect(v.lines[n - 1]!.trim().length).toBeGreaterThan(0);
  expect(v.lines.slice(0, n - 11).every((l) => l === "")).toBe(true);
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
  expect(v.cursor.col).toBe(5);
});

const sized = (r: D, upto: number): Size[] => {
  const list: Size[] = [{ at: 0, cols: 100, rows: 20 }];
  const changes: [number, number][] = [[5, 46], [7, 14]];
  for (const [i, rows] of changes) if (i <= upto) list.push({ at: r.marks[i]!, cols: 100, rows });
  return list;
};
const resized = (mark: number) => emulate(E.stdout, E.marks[mark]!, sized(E, mark));

const expectPinned = (e: ReturnType<typeof emulate>) => {
  const n = e.lines.length;
  expect(n - e.top).toBe(e.rows);
  expect(e.lines[n - 4]).toBe("─".repeat(100));
  expect(e.lines[n - 3]).toBe("❯");
  expect(e.lines[n - 2]).toBe("─".repeat(100));
  expect(e.lines[n - 1]).toContain("/400k");
};

test("after the turn at 100x20 the strip is the last 4 rows and the reply sits at the top", () => {
  const e = resized(4);
  expect(e.rows).toBe(20);
  expect(e.lines[0]).toMatch(/^❯ go/);
  expect(e.lines).toContain("● short reply");
  expectPinned(e);
});

test("after a resize taller (20 to 46 rows) the strip is the last 4 rows of the taller window and the reply stays at the top", () => {
  const e = resized(6);
  expect(e.rows).toBe(46);
  expect(e.lines[0]).toMatch(/^❯ go/);
  expect(e.lines).toContain("● short reply");
  expect(e.lines.filter((l) => l === "─".repeat(100))).toHaveLength(2);
  expectPinned(e);
});

test("after a resize shorter (46 to 14 rows) the strip is the last 4 rows and the reply is still shown once", () => {
  const e = resized(8);
  expect(e.rows).toBe(14);
  expect(e.lines.filter((l) => l === "● short reply")).toHaveLength(1);
  expect(e.lines.filter((l) => l.startsWith("❯ go"))).toHaveLength(1);
  expect(e.lines.filter((l) => l === "─".repeat(100))).toHaveLength(2);
  expectPinned(e);
});
