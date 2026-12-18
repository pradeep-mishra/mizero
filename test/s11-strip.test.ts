import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createRenderer } from "../src-ts/tui/renderer";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Size = { at: number; cols: number; rows: number };
type Row = { cells: string[]; soft: boolean };

const base = join(".ril", "evidence", "S11", process.env.EVIDENCE_VERSION ?? "local", "t3-strip");
const bin = process.env.MIZERO_BIN!;
const term = ["TERM=xterm-256color", bin];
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

const view = (r: D, mark: number, cols: number, rows: number) => {
  const bytes = Buffer.from(r.stdout).subarray(0, r.marks[mark]).toString();
  const v = screen(bytes, cols, rows);
  while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
  return v;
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
  const v = view(A, 4, 100, 46);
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
  const v = view(A, 8, 60, 20);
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

function emulate(raw: string, end: number, sizes: Size[]) {
  let cols = sizes[0]!.cols;
  let rows = sizes[0]!.rows;
  let buffer: Row[] = [{ cells: [], soft: false }];
  let top = 0;
  let y = 0;
  let x = 0;
  let next = 1;
  let offset = 0;
  const lineDown = (soft: boolean) => {
    y++;
    buffer[y] ??= { cells: [], soft: false };
    if (soft) buffer[y]!.soft = true;
    if (y - top >= rows) top++;
  };
  const reflow = (newCols: number, newRows: number) => {
    const logical: { cells: (string | undefined)[]; parts: number; cursor?: number }[] = [];
    buffer.forEach((row, i) => {
      if (!row.soft || !logical.length) logical.push({ cells: [], parts: 0 });
      const line = logical.at(-1)!;
      line.cells.length = line.parts * cols;
      if (i === y) line.cursor = line.parts * cols + x;
      line.cells.push(...Array.from({ length: row.cells.length }, (_, j) => row.cells[j]));
      line.parts++;
    });
    const rebuilt: Row[] = [];
    let newY = 0;
    let newX = 0;
    for (const line of logical) {
      while (line.cells.length > (line.cursor ?? 0) && [undefined, " "].includes(line.cells.at(-1))) line.cells.pop();
      while (line.cursor !== undefined && line.cells.length < line.cursor) line.cells.push(" ");
      rebuilt.push({ cells: [], soft: false });
      line.cells.forEach((cell, j) => {
        if (cell === "") return;
        const width = stringWidth(cell ?? " ") || 1;
        if (rebuilt.at(-1)!.cells.length + width > newCols) rebuilt.push({ cells: [], soft: true });
        if (j === line.cursor) [newY, newX] = [rebuilt.length - 1, rebuilt.at(-1)!.cells.length];
        rebuilt.at(-1)!.cells.push(cell ?? " ");
        if (width === 2) rebuilt.at(-1)!.cells.push("");
      });
      if (line.cursor !== undefined && line.cursor >= line.cells.length) [newY, newX] = [rebuilt.length - 1, rebuilt.at(-1)!.cells.length];
    }
    buffer = rebuilt;
    y = newY;
    x = Math.min(newX, newCols);
    cols = newCols;
    rows = newRows;
    top = Math.max(0, Math.min(y, buffer.length - rows));
  };
  for (const [piece, params = "", command] of raw.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])|[\s\S]/gu)) {
    while (next < sizes.length && sizes[next]!.at <= offset) {
      reflow(sizes[next]!.cols, sizes[next]!.rows);
      next++;
    }
    if (offset >= end) break;
    offset += Buffer.byteLength(piece);
    const count = Number(params) || 1;
    if (command && !["m", "h", "l"].includes(command)) x = Math.min(x, cols - 1);
    if (command === "A") y = Math.max(top, y - count);
    else if (command === "B") for (let i = 0; i < count && y < top + rows - 1; i++) lineDown(false);
    else if (command === "C") x = Math.min(cols - 1, x + count);
    else if (command === "D") x = Math.max(0, x - count);
    else if (command === "G") x = Math.min(cols - 1, count - 1);
    else if (command === "K") buffer[y]!.cells.length = params === "2" ? 0 : Math.min(x, buffer[y]!.cells.length);
    else if (command === "J") {
      buffer[y]!.cells.length = Math.min(x, buffer[y]!.cells.length);
      buffer.length = y + 1;
    } else if (command === "L") {
      for (let i = 0; i < count; i++) buffer.splice(y, 0, { cells: [], soft: false });
      if (buffer.length > top + rows) buffer.length = top + rows;
    } else if (command === "M") {
      buffer.splice(y, count);
      buffer[y] ??= { cells: [], soft: false };
    } else if (command) continue;
    else if (piece === "\r") x = 0;
    else if (piece === "\n") lineDown(false);
    else if (piece === "\b") x = Math.max(0, x - 1);
    else {
      const width = stringWidth(piece);
      if (!width) continue;
      if (x + width > cols) {
        x = 0;
        lineDown(true);
      }
      buffer[y]!.cells[x] = piece;
      if (width === 2) buffer[y]!.cells[x + 1] = "";
      x += width;
    }
  }
  for (; next < sizes.length; next++) reflow(sizes[next]!.cols, sizes[next]!.rows);
  const lines = buffer.map((row) => Array.from(row.cells, (c) => c ?? " ").join("").trimEnd());
  while (lines.length && lines.at(-1) === "") lines.pop();
  return { lines, cols, rows, top };
}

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

const norm = (t: string) => t.replace(/\r?\n/g, "\r\n");
const stripAt = (cols: number) => ["─".repeat(cols), "❯ ", "─".repeat(cols), "0/400k · model · in 0 out 0 · cwd"];
const pinned = (rows: number, onScreen: number, cols: number) => [...Array.from({ length: Math.max(0, rows - onScreen - 4) }, () => ""), ...stripAt(cols)];
const fakeOut = (columns: number, rows: number) => {
  const out = { bytes: "", columns, rows, write: (t: string) => void (out.bytes += t) };
  return out;
};

test("renderer repro A: 40x46, 10 committed lines, resize to 40 rows: the strip is the last 4 rows with nothing below, and all 10 lines appear once in order", () => {
  const out = fakeOut(40, 46);
  const r = createRenderer(out);
  r.setLive(pinned(46, 0, 40));
  const committed = Array.from({ length: 10 }, (_, i) => `c${i}`);
  r.commit(committed, pinned(46, 10, 40));
  const at = Buffer.byteLength(norm(out.bytes));
  out.rows = 40;
  r.setLive(pinned(40, r.shown(), 40));
  const e = emulate(norm(out.bytes), Infinity, [{ at: 0, cols: 40, rows: 46 }, { at, cols: 40, rows: 40 }]);
  const n = e.lines.length;
  expect(n - e.top).toBe(40);
  expect(e.lines.slice(n - 4)).toEqual(stripAt(40).map((l) => l.trimEnd()));
  expect(e.lines.filter((l) => /^c\d$/.test(l))).toEqual(committed);
});

test("renderer repro B: 100x12, two committed 100-column lines, narrow to 50: the strip is the last rows of the window", () => {
  const out = fakeOut(100, 12);
  const r = createRenderer(out);
  r.setLive(pinned(12, 0, 100));
  r.commit(["a".repeat(100), "b".repeat(100)], pinned(12, 2, 100));
  const at = Buffer.byteLength(norm(out.bytes));
  out.columns = 50;
  r.setLive(pinned(12, r.shown(), 50));
  const e = emulate(norm(out.bytes), Infinity, [{ at: 0, cols: 100, rows: 12 }, { at, cols: 50, rows: 12 }]);
  const n = e.lines.length;
  expect(n - e.top).toBe(12);
  expect(e.lines.slice(n - 4)).toEqual(stripAt(50).map((l) => l.trimEnd()));
  expect(e.lines.join("").replace(/[^ab]/g, "")).toBe("a".repeat(100) + "b".repeat(100));
});
