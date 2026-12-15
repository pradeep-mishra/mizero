import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Key = { until?: string; after?: number; send?: string; as?: string };
type Plan = { steps: Omit<Key, "as">[]; at: Record<string, number>; cols: number; rows: number };

const base = join(".ril", "evidence", "S13", process.env.EVIDENCE_VERSION ?? "local", "t2-rows");
const term = ["TERM=xterm-256color", process.env.MIZERO_BIN!];
const up = "\x1b[A";
const down = "\x1b[B";
const left = "\x1b[D";
const right = "\x1b[C";
const alt = "\x1b\r";

const plan = (cols: number, rows: number, list: Key[]): Plan => ({
  steps: list.map((s) => ({ until: s.until, after: s.after, send: s.send })),
  at: Object.fromEntries(list.flatMap((s, i) => (s.as ? [[s.as, i]] : []))),
  cols,
  rows,
});
const press = (key: string, as?: string): Key => ({ send: key, after: 150, as });
const presses = (key: string, count: number, as?: string): Key[] => Array.from({ length: count }, (_, i) => press(key, i === count - 1 ? as : undefined));
const exit: Key[] = [{ send: "\x03", after: 200 }, { send: "/exit", after: 200 }, { send: "\r", after: 200 }];
const start: Key = { until: "❯ ", after: 400 };

const pColumn = plan(100, 30, [
  start,
  { send: "a".repeat(20), after: 150 },
  { send: alt, after: 150 },
  { send: "bb", after: 150 },
  { send: alt, after: 150 },
  { send: "c".repeat(20), after: 200, as: "typed" },
  press(up, "u1"),
  press(up, "u2"),
  press(down, "d1"),
  press(down, "d2"),
  press(up),
  press(up),
  press(left, "left"),
  press(down, "d3"),
  press(down, "d4"),
  press(up),
  press(right, "right"),
  press(up, "afterRight"),
  press(down),
  ...presses(right, 5, "col7"),
  press(up, "shortRow"),
  press("X", "edited"),
  press(up, "afterEdit"),
  ...exit,
]);
const pWide = plan(100, 30, [
  start,
  { send: "abc", after: 150 },
  { send: alt, after: 150 },
  { send: "字字字字", after: 150 },
  { send: alt, after: 150 },
  { send: "xyz", after: 200, as: "typed" },
  press(up, "intoWide"),
  press(up, "firstRow"),
  press(down, "backIntoWide"),
  press(down, "lastRow"),
  ...exit,
]);
const spaced = "first row of text here that wraps the end of line";
const pWrap = plan(40, 24, [
  start,
  { send: spaced, after: 200, as: "spaced" },
  press(up, "spacedUp"),
  press(down, "spacedDown"),
  { send: "\x03", after: 200, as: "cleared" },
  { send: "first row of text here that wraps", after: 150 },
  { send: alt, after: 150 },
  { send: "second row", after: 150 },
  { send: alt, after: 150 },
  { send: "third row of the wrapped input", after: 200, as: "three" },
  press(up, "middle"),
  press(up, "top"),
  ...exit,
]);
const pHistory = plan(100, 30, [
  start,
  { send: "old", after: 150 },
  { send: "\r", after: 300 },
  { until: "r1 done", after: 300 },
  { send: "ab", after: 150 },
  { send: alt, after: 150 },
  { send: "cd", after: 150 },
  { send: "\r", after: 300 },
  { until: "r2 done", after: 300 },
  press(up, "recalled"),
  press(up, "movedUp"),
  press(down, "movedDown"),
  press(up),
  press(up, "older"),
  press(down, "newer"),
  press(down, "empty"),
  press("x"),
  ...exit,
]);
const lineNames = Array.from({ length: 12 }, (_, i) => `l${String(i + 1).padStart(2, "0")}`);
const pWindow = plan(100, 46, [
  start,
  ...lineNames.flatMap((t, i): Key[] => [{ send: t, after: 80 }, ...(i < 11 ? [{ send: alt, after: 80 }] : [])]),
  { after: 400, as: "end" },
  ...presses(up, 3, "up3"),
  ...presses(up, 5, "up8"),
  ...presses(up, 3, "up11"),
  ...presses(down, 11, "down11"),
  ...exit,
]);

const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const records = Array.from({ length: 5 }, (_, i) => `2026-12-0${i + 1}\tcheckout-service\teu-west-1\tok`).join("\r");
const pTab = plan(42, 24, [start, { send: paste(records), after: 300, as: "pasted" }, ...exit]);
const a37 = "a".repeat(37);
const a36 = "a".repeat(36);
const pTabEdge = plan(40, 24, [
  start,
  { send: paste(`${a37}\tbcdef`), after: 300, as: "tab" },
  { send: "\x03", after: 200 },
  { send: paste(`${a37}\x01bc`), after: 300, as: "control" },
  { send: "\x03", after: 200 },
  { send: paste(`${a36}\x01bc`), after: 300, as: "fits" },
  ...exit,
]);

let hTab: H;
let hTabEdge: H;
let tabRun: D;
let tabEdgeRun: D;
let hColumn: H;
let hWide: H;
let hWrap: H;
let hHistory: H;
let hWindow: H;
let column: D;
let wide: D;
let wrap: D;
let history: D;
let window: D;

const run = (h: H, p: Plan, timeoutMs: number) => drive(h, { bin: "env", args: term, cols: p.cols, rows: p.rows, steps: p.steps, timeoutMs });

beforeAll(async () => {
  hColumn = await createHarness([]);
  hWide = await createHarness([]);
  hWrap = await createHarness([]);
  hHistory = await createHarness([{ text: "r1 done" }, { text: "r2 done" }]);
  hWindow = await createHarness([]);
  hTab = await createHarness([]);
  hTabEdge = await createHarness([]);
  [column, wide, wrap, history, window, tabRun, tabEdgeRun] = await Promise.all([
    run(hColumn, pColumn, 30000),
    run(hWide, pWide, 20000),
    run(hWrap, pWrap, 25000),
    run(hHistory, pHistory, 30000),
    run(hWindow, pWindow, 40000),
    run(hTab, pTab, 25000),
    run(hTabEdge, pTabEdge, 25000),
  ]);
}, 120000);

const sessionDir = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
};
const keep = (h: H | undefined, out: string) => {
  const dir = h && sessionDir(h);
  mkdirSync(out, { recursive: true });
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

afterAll(async () => {
  const all: [H | undefined, string][] = [[hColumn, "column"], [hWide, "wide"], [hWrap, "wrap"], [hHistory, "history"], [hWindow, "window"], [hTab, "tab"], [hTabEdge, "tab-edge"]];
  const errors: unknown[] = [];
  for (const [h, n] of all) {
    keep(h, join(base, n));
    await h?.cleanup(join(base, n)).catch((e) => errors.push(`${n}: ${e}`));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

const stateAt = (r: D, p: Plan, name: string) => {
  const end = r.marks[p.at[name]! + 1];
  const v = screen(Buffer.from(r.stdout).subarray(0, end).toString(), p.cols, p.rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v;
};
const input = (r: D, p: Plan, name: string) => {
  const v = stateAt(r, p, name);
  const rule = "─".repeat(p.cols);
  const bottom = v.lines.length - 2;
  expect(v.lines[bottom]).toBe(rule);
  const top = v.lines.findLastIndex((l, i) => i < bottom && l === rule);
  return { rows: v.lines.slice(top + 1, bottom), row: v.scrollback + v.cursor.row - (top + 1), col: v.cursor.col };
};
const where = (r: D, p: Plan, name: string) => {
  const s = input(r, p, name);
  return { row: s.row, col: s.col };
};

test("every step fired in each run", () => {
  expect([column.marks.length, wide.marks.length, wrap.marks.length, history.marks.length, window.marks.length, tabRun.marks.length, tabEdgeRun.marks.length]).toEqual([
    pColumn.steps.length,
    pWide.steps.length,
    pWrap.steps.length,
    pHistory.steps.length,
    pWindow.steps.length,
    pTab.steps.length,
    pTabEdge.steps.length,
  ]);
});

test("a long row, a short row, a long row: Up and Down return to the first column", () => {
  const rows = ["❯ " + "a".repeat(20), "  bb", "  " + "c".repeat(20)];
  expect(input(column, pColumn, "typed")).toEqual({ rows, row: 2, col: 22 });
  expect(where(column, pColumn, "u1")).toEqual({ row: 1, col: 4 });
  expect(where(column, pColumn, "u2")).toEqual({ row: 0, col: 22 });
  expect(where(column, pColumn, "d1")).toEqual({ row: 1, col: 4 });
  expect(where(column, pColumn, "d2")).toEqual({ row: 2, col: 22 });
});

test("the wanted column survives consecutive Up and Down and resets after Left", () => {
  expect(where(column, pColumn, "left")).toEqual({ row: 0, col: 21 });
  expect(where(column, pColumn, "d3")).toEqual({ row: 1, col: 4 });
  expect(where(column, pColumn, "d4")).toEqual({ row: 2, col: 21 });
});

test("the wanted column resets after Right", () => {
  expect(where(column, pColumn, "right")).toEqual({ row: 2, col: 2 });
  expect(where(column, pColumn, "afterRight")).toEqual({ row: 1, col: 2 });
});

test("the wanted column resets after an edit", () => {
  expect(where(column, pColumn, "col7")).toEqual({ row: 2, col: 7 });
  expect(where(column, pColumn, "shortRow")).toEqual({ row: 1, col: 4 });
  expect(input(column, pColumn, "edited").rows[1]).toBe("  bbX");
  expect(where(column, pColumn, "edited")).toEqual({ row: 1, col: 5 });
  expect(where(column, pColumn, "afterEdit")).toEqual({ row: 0, col: 5 });
});

test("the cursor never lands inside a wide character, it lands before it", () => {
  expect(input(wide, pWide, "typed")).toEqual({ rows: ["❯ abc", "  字字字字", "  xyz"], row: 2, col: 5 });
  expect(where(wide, pWide, "intoWide")).toEqual({ row: 1, col: 4 });
  expect(where(wide, pWide, "firstRow")).toEqual({ row: 0, col: 5 });
  expect(where(wide, pWide, "backIntoWide")).toEqual({ row: 1, col: 4 });
  expect(where(wide, pWide, "lastRow")).toEqual({ row: 2, col: 5 });
});

test("Up and Down move between the rows of a line wrapped at a space", () => {
  expect(input(wrap, pWrap, "spaced")).toEqual({ rows: ["❯ first row of text here that wraps the", "  end of line"], row: 1, col: 13 });
  expect(where(wrap, pWrap, "spacedUp")).toEqual({ row: 0, col: 13 });
  expect(where(wrap, pWrap, "spacedDown")).toEqual({ row: 1, col: 13 });
});

test("a 3-row input puts the cursor on the middle row after Up and on the first after another Up", () => {
  const rows = ["❯ first row of text here that wraps", "  second row", "  third row of the wrapped input"];
  expect(input(wrap, pWrap, "three")).toEqual({ rows, row: 2, col: 32 });
  expect(input(wrap, pWrap, "middle")).toEqual({ rows, row: 1, col: 12 });
  expect(input(wrap, pWrap, "top")).toEqual({ rows, row: 0, col: 32 });
});

test("Up in a multi-line input moves the cursor and does not touch history", () => {
  const rows = ["❯ ab", "  cd"];
  expect(input(history, pHistory, "recalled")).toEqual({ rows, row: 1, col: 4 });
  expect(input(history, pHistory, "movedUp")).toEqual({ rows, row: 0, col: 4 });
  expect(input(history, pHistory, "movedDown")).toEqual({ rows, row: 1, col: 4 });
});

test("Up on the first row and Down on the last row walk history with the cursor at the end of the entry", () => {
  expect(input(history, pHistory, "older")).toEqual({ rows: ["❯ old"], row: 0, col: 5 });
  expect(input(history, pHistory, "newer")).toEqual({ rows: ["❯ ab", "  cd"], row: 1, col: 4 });
  expect(input(history, pHistory, "empty")).toEqual({ rows: ["❯"], row: 0, col: 2 });
});

const expectWindow = (name: string, line: string) => {
  const s = input(window, pWindow, name);
  expect(s.rows).toHaveLength(8);
  expect(s.rows[s.row], name).toBe(`${line === "l01" ? "❯" : " "} ${line}`);
  expect(s.col, name).toBe(5);
  const v = stateAt(window, pWindow, name);
  const n = v.lines.length;
  expect(n - v.scrollback, name).toBe(46);
  expect(v.lines[n - 2], name).toBe("─".repeat(100));
  expect(v.lines[n - 1]!.trim().length, name).toBeGreaterThan(0);
};

test("a 12-row input shows 8 rows ending at the last row while the cursor is there", () => {
  const s = input(window, pWindow, "end");
  expect(s.rows.map((l) => l.slice(2))).toEqual(lineNames.slice(4));
  expect(s.row).toBe(7);
  expectWindow("end", "l12");
});

test("moving Up from the end keeps the cursor row in the 8-row window and the strip on the last rows", () => {
  expectWindow("up3", "l09");
  expectWindow("up8", "l04");
  expectWindow("up11", "l01");
});

test("moving Down back keeps the cursor row in the window and ends on the last line", () => {
  expectWindow("down11", "l12");
});

const fits = (r: D, p: Plan, name: string) => {
  const v = stateAt(r, p, name);
  for (const line of v.lines) expect(stringWidth(line), line).toBeLessThanOrEqual(p.cols);
  return input(r, p, name);
};

test("a pasted tab that does not fit moves whole to the next row and no row is wider than the window", () => {
  const s = fits(tabRun, pTab, "pasted");
  const visible = [2, 3, 4, 5].flatMap((n) => [`  2026-12-0${n}  checkout-service  eu-west-1`, "    ok"]);
  expect(s.rows).toEqual(visible);
  expect(s.rows.length).toBeLessThanOrEqual(8);
  expect(s.rows.every((l) => l.trim().length > 0)).toBe(true);
  expect({ row: s.row, col: s.col }).toEqual({ row: 7, col: 6 });
});

test("37 letters, a tab and 5 letters at 40 columns put the tab whole on the second row", () => {
  expect(fits(tabEdgeRun, pTabEdge, "tab")).toEqual({ rows: ["❯ " + a37, "    bcdef"], row: 1, col: 9 });
});

test("a control character at the wrap boundary draws as ^A whole on the next row, and fits when it can", () => {
  expect(fits(tabEdgeRun, pTabEdge, "control")).toEqual({ rows: ["❯ " + a37, "  ^Abc"], row: 1, col: 6 });
  expect(fits(tabEdgeRun, pTabEdge, "fits")).toEqual({ rows: ["❯ " + a36 + "^A", "  bc"], row: 1, col: 4 });
});
