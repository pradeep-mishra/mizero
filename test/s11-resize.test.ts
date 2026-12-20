import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Size = { at: number; cols: number; rows: number };
type Row = { cells: string[]; soft: boolean };
type Spec = { until?: string; after?: number; send?: string; cols?: number; rows?: number };

const base = join(".ril", "evidence", "S11", process.env.EVIDENCE_VERSION ?? "local", "t6-resize");
const term = ["TERM=xterm-256color", process.env.MIZERO_BIN!];
const message = "fix the failing parse test";
const replyLines = Array.from({ length: 30 }, (_, i) => `r${String(i + 1).padStart(2, "0")} ${"x".repeat(14)}\n`);
const frameBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const chunks = Array.from({ length: 15 }, (_, i) => replyLines.slice(i * 2, i * 2 + 2).join(""));
const split = chunks.slice(0, -1).map((_, i) => chunks.slice(0, i + 1).reduce((sum, c) => sum + frameBytes(c), 0));
const streaming: Step = { text: chunks, split, gapMs: 300, usage: { prompt_tokens: 100, completion_tokens: 5 } };
const fastLines = Array.from({ length: 120 }, (_, i) => `r${String(i + 1).padStart(3, "0")} ${"x".repeat(14)}\n`);
const fastSplit = fastLines.slice(0, -1).map((_, i) => fastLines.slice(0, i + 1).reduce((sum, c) => sum + frameBytes(c), 0));
const fast: Step = { text: fastLines, split: fastSplit, gapMs: 15, usage: { prompt_tokens: 100, completion_tokens: 5 } };
const call = (id: string, args: object): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify(args) }] });

const hs: H[] = [];
const specs = new Map<D, Spec[]>();
const start = [{ until: "❯ ", after: 400 }, { send: message }, { after: 300, send: "\r" }];
const flips = Array.from({ length: 20 }, (_, i) => ({ after: 100, cols: i % 2 ? 140 : 60 }));
const stepsA: Spec[] = [...start, { until: "r03", after: 100 }, { after: 100, cols: 60 }, { after: 400 }, ...flips, { after: 150, cols: 20 }, { after: 150, cols: 300 }, { after: 150, cols: 100, rows: 5 }, { until: "r30", after: 600 }, { after: 300 }];
const stepsB: Spec[] = [...start, { until: "r03", after: 100 }, { after: 100, cols: 40, rows: 12 }, { until: "r30", after: 600 }, { after: 300 }];
const stepsF: Spec[] = [...start, { until: "r060" }, { cols: 50 }, { until: "r120" }, { until: "\x1b[2m100/400k", after: 800 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const stepsC: Spec[] = [...start, { until: "r30", after: 600 }, { after: 300 }, { after: 100, rows: 12 }, { after: 600 }];

let A: D;
let B: D;
let C: D;
let F: D;

const run = async (script: Step[], cols: number, rows: number, steps: Spec[], args: string[] = []) => {
  const h = await createHarness(script);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: [...term, ...args], cols, rows, timeoutMs: 40000, steps });
  specs.set(r, steps);
  return { r, h };
};

beforeAll(async () => {
  A = (await run([streaming], 100, 30, stepsA)).r;
  B = (await run([streaming], 100, 30, stepsB)).r;
  C = (await run([streaming], 100, 46, stepsC)).r;
  F = (await run([fast], 160, 30, stepsF)).r;
}, 240000);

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

const sizesOf = (r: D, initial: Size, upto = Infinity): Size[] => {
  const out = [initial];
  specs.get(r)!.forEach((spec, i) => {
    if (i < upto && (spec.cols || spec.rows)) out.push({ at: r.marks[i]!, cols: spec.cols ?? out.at(-1)!.cols, rows: spec.rows ?? out.at(-1)!.rows });
  });
  return out;
};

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

const view = (r: D, initial: Size, mark?: number) => emulate(r.stdout, mark === undefined ? Buffer.byteLength(r.stdout) : r.marks[mark]!, sizesOf(r, initial, mark ?? Infinity));
const ruleRows = (lines: string[]) => lines.filter((l) => /^─+$/.test(l));
const inputRows = (lines: string[]) => lines.filter((l) => l === "❯");
const statusRows = (lines: string[]) => lines.filter((l) => l.includes("/400k") || l.includes("48.2k"));
const replyNumbers = (lines: string[]) => lines.flatMap((l) => (/^(?:● |  )?r(\d\d) /.test(l) ? [Number(/r(\d\d) /.exec(l)![1])] : []));

const replyInOrder = (numbers: number[], leftover: boolean) =>
  numbers.every((n, i) => i === 0 || n === numbers[i - 1]! + 1 || (leftover && n === numbers[i - 1]));
const distinct = (numbers: number[]) => numbers.filter((n, i) => n !== numbers[i - 1]);

const expectStripOnceAndLast = (lines: string[], cols: number, where: string, countFrom = 0) => {
  const n = lines.length;
  expect(lines[n - 4], where).toBe("─".repeat(cols));
  expect(lines[n - 3], where).toBe("❯");
  expect(lines[n - 2], where).toBe("─".repeat(cols));
  expect(lines[n - 1], where).toContain("/400k");
  const counted = lines.slice(countFrom);
  expect(ruleRows(counted), where).toHaveLength(2);
  expect(inputRows(counted), where).toHaveLength(1);
  expect(statusRows(counted), where).toHaveLength(1);
};

const narrowed = (sizes: Size[]) => sizes.some((size, i) => i > 0 && size.cols < sizes[i - 1]!.cols);
const narrowedAndShortened = (sizes: Size[]) => sizes.some((size, i) => i > 0 && size.cols < sizes[i - 1]!.cols && size.rows < sizes[i - 1]!.rows);

const widthsOfFrames = (r: D, initial: Size) => {
  const text = r.stdout;
  const sizes = sizesOf(r, initial).map((s) => ({ ...s, at: Buffer.from(text).subarray(0, s.at).toString().length }));
  const seen = new Map<number, number>();
  const wide: string[] = [];
  for (const m of text.matchAll(/\x1b\[\?2026h([^]*?)\x1b\[\?2026l/g)) {
    const index = sizes.findLastIndex((s) => s.at <= m.index!);
    const ordinal = seen.get(index) ?? 0;
    seen.set(index, ordinal + 1);
    if (index === 0 || ordinal === 0) continue;
    for (const piece of m[1]!.replace(/\x1b\[[\d;?]*[A-Za-z]/g, "").split(/\r\n|\r|\n/)) if (stringWidth(piece) > sizes[index]!.cols) wide.push(`${sizes[index]!.cols}: ${piece}`);
  }
  return wide;
};

const initialA = { at: 0, cols: 100, rows: 30 };

test("a bar committed at 100 columns is not rewritten after a resize to 60", () => {
  const resizeMark = A.marks[stepsA.findIndex((s) => s.cols === 60)]!;
  const before = Buffer.from(A.stdout).subarray(0, resizeMark).toString();
  const after = Buffer.from(A.stdout).subarray(resizeMark).toString();
  expect(before.split("\x1b[100m").length - 1).toBe(1);
  expect(after).not.toContain("\x1b[100m");
  expect(after).not.toContain(message);
});

test("after the resize to 60 the strip redraws once and last at 60 with no leftover or duplicated rows", () => {
  const settled = stepsA.findIndex((s) => s.cols === 60) + 1;
  const v = view(A, initialA, settled);
  expect(v.cols).toBe(60);
  expectStripOnceAndLast(v.lines, 60, "60 columns");
  expect(v.lines.filter((l) => l === "❯ " + message)).toHaveLength(1);
});

test("through 20 resizes in one streaming turn, then 20 columns, 300 columns and 100x5, the strip is once and last at every mark", () => {
  const first = stepsA.findIndex((s) => s.cols === 60) + 1;
  const last = stepsA.length - 1;
  for (let mark = first; mark <= last; mark++) {
    const v = view(A, initialA, mark);
    const relaxed = narrowedAndShortened(sizesOf(A, initialA, mark));
    expectStripOnceAndLast(v.lines, v.cols, `mark ${mark} at ${v.cols}x${v.rows}`, relaxed ? v.top : 0);
  }
});

test("reply lines are written once and in order at every mark, so earlier scrollback never changes", () => {
  const first = stepsA.findIndex((s) => s.cols === 60) + 1;
  for (let mark = first; mark < stepsA.length; mark++) {
    const numbers = replyNumbers(view(A, initialA, mark).lines);
    expect(replyInOrder(numbers, narrowed(sizesOf(A, initialA, mark))), `mark ${mark}: ${numbers}`).toBe(true);
  }
  const final = replyNumbers(view(A, initialA).lines);
  expect(replyInOrder(final, narrowed(sizesOf(A, initialA)))).toBe(true);
  expect(distinct(final)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
});

test("no live row written after a resize is wider than the window, through 20 resizes", () => {
  expect(widthsOfFrames(A, initialA)).toEqual([]);
});

test("resize to 40x12 mid-stream: every row written is at most 40 wide and the strip is once and last", () => {
  const initial = { at: 0, cols: 100, rows: 30 };
  expect(widthsOfFrames(B, initial)).toEqual([]);
  const v = view(B, initial);
  expect(v.cols).toBe(40);
  expectStripOnceAndLast(v.lines, 40, "40x12", narrowedAndShortened(sizesOf(B, initial)) ? v.top : 0);
  const numbers = replyNumbers(v.lines);
  expect(replyInOrder(numbers, narrowed(sizesOf(B, initial))), `${numbers}`).toBe(true);
  expect(distinct(numbers)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
});

test("a height-only shrink from 100x46 to 100x12 keeps the strip once and last with no duplicated rows", () => {
  const initial = { at: 0, cols: 100, rows: 46 };
  const v = view(C, initial);
  expect(v.rows).toBe(12);
  expectStripOnceAndLast(v.lines, 100, "100x12");
  expect(v.lines.filter((l) => l === "❯ " + message)).toHaveLength(1);
  expect(replyNumbers(v.lines)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
});

test("an input row exactly as wide as the window moves the cursor to the next row, not past the edge", { timeout: 40000 }, async () => {
  const h = await createHarness([]);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: term, cols: 100, rows: 30, timeoutMs: 15000, steps: [{ until: "❯ ", after: 400 }, { send: "x".repeat(98) }, { after: 600 }] });
  const v = screen(Buffer.from(r.stdout).toString(), 100, 30);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  const n = v.lines.length;
  expect(v.lines[n - 4]).toBe("❯ " + "x".repeat(98));
  expect(v.lines[n - 3]).toBe("");
  expect(v.lines[n - 2]).toBe("─".repeat(100));
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
  expect(v.cursor.col).toBe(2);
});

test("in a window of 5 rows the confirm prompt is never dropped while a command waits", { timeout: 40000 }, async () => {
  const slow: Step = {};
  const h = await createHarness([slow, { text: "end" }]);
  hs.push(h);
  Object.assign(slow, call("call_1", { command: "echo hi", description: "Say hi" }));
  const r = await drive(h, {
    bin: "env",
    args: [...term, "--confirm"],
    cols: 100,
    rows: 5,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }, { until: "run this command?", after: 800 }, { send: "n" }, { until: "end", after: 300 }],
  });
  const bytes = Buffer.from(r.stdout).subarray(0, r.marks[4]).toString();
  const v = screen(bytes, 100, 5);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  const visible = v.lines.slice(-5);
  expect(visible.some((l) => l.startsWith("  run this command? [y/N]"))).toBe(true);
  expect(visible.at(-1)).toContain("/400k");
  expect(visible.at(-2)).toBe("─".repeat(100));
});

const confirmWhileWaiting = async (cols: number, typing: Spec[], rows = 5) => {
  const slow: Step = {};
  const h = await createHarness([slow, { text: "end" }]);
  hs.push(h);
  Object.assign(slow, { delayMs: 1500, ...call("call_1", { command: "echo hi", description: "Say hi" }) });
  const steps: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }, ...typing, { until: "run this command?", after: 800 }, { send: "n" }, { until: "end", after: 300 }];
  const r = await drive(h, { bin: "env", args: [...term, "--confirm"], cols, rows, timeoutMs: 20000, steps });
  const mark = steps.findIndex((step) => step.until === "run this command?");
  const bytes = Buffer.from(r.stdout).subarray(0, r.marks[mark] ?? undefined).toString();
  const v = screen(bytes, cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v.lines;
};

const expectPromptAboveStrip = (lines: string[], cols: number) => {
  const n = lines.length;
  expect(lines[n - 5]!.startsWith("  run this command? [y/N]")).toBe(true);
  expect(stringWidth(lines[n - 5]!)).toBeLessThanOrEqual(cols);
  expect(lines[n - 4]).toBe("─".repeat(cols));
  expect(lines[n - 2]).toBe("─".repeat(cols));
  expect(lines[n - 1]).toContain("/400k");
};

test("at 100x5 with two input rows typed while waiting the confirm prompt shows as one row above the strip", { timeout: 40000 }, async () => {
  const lines = await confirmWhileWaiting(100, [{ send: "a" }, { after: 100, send: "\x1b\r" }, { after: 100, send: "b" }]);
  expectPromptAboveStrip(lines, 100);
  expect(lines[lines.length - 3]!.startsWith("❯") || lines[lines.length - 3]!.startsWith("  ")).toBe(true);
  expect(lines[lines.length - 3]!.slice(2)).toBe("b");
});

test("at 30x5 with empty input the confirm prompt shows as one row above the strip, cut to fit", { timeout: 40000 }, async () => {
  const lines = await confirmWhileWaiting(30, []);
  expectPromptAboveStrip(lines, 30);
  expect(lines[lines.length - 3]).toBe("❯");
});

const lead = "run this command? [y/N]";
const hint = "enter or n refuses, esc stops the turn";
const promptRow = (lines: string[]) => lines.findIndex((l) => l.startsWith("  run this command?"));
const expectStrip = (lines: string[], cols: number, firstInputRow = true) => {
  const n = lines.length;
  expect(lines[n - 4]).toBe("─".repeat(cols));
  if (firstInputRow) expect(lines[n - 3]!.startsWith("❯")).toBe(true);
  expect(lines[n - 2]).toBe("─".repeat(cols));
  expect(lines[n - 1]).toContain("/400k");
};

test("at 100 columns the confirm prompt is one row holding the lead and the whole hint", { timeout: 40000 }, async () => {
  const lines = await confirmWhileWaiting(100, [], 12);
  const i = promptRow(lines);
  expect(i).toBeGreaterThanOrEqual(0);
  expect(lines[i]).toBe(`  ${lead} ${hint}`);
  expect(lines.slice(i + 1).some((l) => l.startsWith("  enter or n"))).toBe(false);
  expectStrip(lines, 100);
});

test("at 40x12 the confirm prompt takes two rows above the strip: the lead holding [y/N], then the whole hint", { timeout: 40000 }, async () => {
  const lines = await confirmWhileWaiting(40, [], 12);
  const i = promptRow(lines);
  expect(i).toBeGreaterThanOrEqual(0);
  expect(lines[i]).toBe(`  ${lead}`);
  expect(lines[i + 1]).toBe(`  ${hint}`);
  expect(i + 1).toBe(lines.length - 5);
  expect(lines.join("")).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
  expectStrip(lines, 40);
});

test("at 20 columns the confirm lead is cut with an ellipsis, the hint row is cut, and the strip is intact", { timeout: 40000 }, async () => {
  const lines = await confirmWhileWaiting(20, [], 12);
  const i = promptRow(lines);
  expect(i).toBeGreaterThanOrEqual(0);
  expect(stringWidth(lines[i]!)).toBeLessThanOrEqual(20);
  expect(lines[i]!.endsWith("…")).toBe(true);
  expect(lines[i + 1]!.startsWith("  enter or n")).toBe(true);
  expect(stringWidth(lines[i + 1]!)).toBeLessThanOrEqual(20);
  expect(lines[i + 1]!.endsWith("…")).toBe(true);
  expectStrip(lines, 20);
});

test("at 100x5 only the one-row prompt shows above the strip and the input row is visible", { timeout: 40000 }, async () => {
  const lines = await confirmWhileWaiting(100, [{ send: "a" }, { after: 100, send: "\x1b\r" }, { after: 100, send: "b" }]);
  const n = lines.length;
  expect(lines[n - 5]).toBe(`  ${lead} ${hint}`);
  expect(lines[n - 3]!.slice(2)).toBe("b");
  expectStrip(lines, 100, false);
});

test("at 40x5 the hint row gives way and only the lead shows above the strip with the input visible", { timeout: 40000 }, async () => {
  const lines = await confirmWhileWaiting(40, []);
  const n = lines.length;
  expect(lines[n - 5]).toBe(`  ${lead}`);
  expect(lines.some((l) => l.startsWith("  enter or n"))).toBe(false);
  expect(lines[n - 3]).toBe("❯");
  expectStrip(lines, 40);
});

test("at 40x7 with empty input the lead and the hint sit directly above the top rule with no spinner row", { timeout: 40000 }, async () => {
  const lines = await confirmWhileWaiting(40, [], 7);
  const n = lines.length;
  expect(lines[n - 6]).toBe(`  ${lead}`);
  expect(lines[n - 5]).toBe(`  ${hint}`);
  expect(lines.join("")).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
  expectStrip(lines, 40);
});

test("at 100x46 the prompt row sits directly above the top rule with no blank or spinner row between", { timeout: 40000 }, async () => {
  const lines = await confirmWhileWaiting(100, [], 46);
  const n = lines.length;
  expect(lines[n - 5]).toBe(`  ${lead} ${hint}`);
  expect(lines.join("")).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
  expectStrip(lines, 100);
});

const initialF = { at: 0, cols: 160, rows: 30 };

test("a narrowing from 160 to 50 columns right after r060 of a 15 ms stream leaves no activity row, one strip and no gap in the reply", () => {
  expect([F.marks.length, F.exit]).toEqual([stepsF.length, 0]);
  const v = view(F, initialF, stepsF.length - 2);
  expect(v.cols).toBe(50);
  expect(v.lines.filter((l) => /[⠀-⣿]/u.test(l)), JSON.stringify(v.lines.slice(-14))).toEqual([]);
  expectStripOnceAndLast(v.lines, 50, "160 to 50");
});

test("a narrowing from 160 to 50 columns right after r060 of a 15 ms stream loses no reply line", () => {
  const numbers = view(F, initialF).lines.flatMap((l) => (/^(?:● |  )?r(\d\d\d) /.test(l) ? [Number(/r(\d\d\d) /.exec(l)![1])] : []));
  expect(distinct(numbers)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
});
