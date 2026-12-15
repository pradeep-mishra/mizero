import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, frames, reverseCells, screen } from "./pty";
import { tokens } from "./sgr";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Key = { until?: string; after?: number; send?: string; as?: string };
type Plan = { steps: Omit<Key, "as">[]; at: Record<string, number> };

const base = join(".ril", "evidence", "S13", process.env.EVIDENCE_VERSION ?? "local", "t3-select");
const cols = 40;
const rows = 24;
const term = ["TERM=xterm-256color", process.env.MIZERO_BIN!];
const left = "\x1b[D";
const right = "\x1b[C";
const up = "\x1b[A";
const down = "\x1b[B";
const shiftLeft = "\x1b[1;2D";
const shiftRight = "\x1b[1;2C";
const shiftUp = "\x1b[1;2A";
const shiftDown = "\x1b[1;2B";
const del = "\x1b[3~";
const alt = "\x1b\r";
const paste = (s: string) => `\x1b[200~${s}\x1b[201~`;

const plan = (list: Key[]): Plan => ({
  steps: list.map((s) => ({ until: s.until, after: s.after, send: s.send })),
  at: Object.fromEntries(list.flatMap((s, i) => (s.as ? [[s.as, i]] : []))),
});
const press = (key: string, as?: string): Key => ({ send: key, after: 150, as });
const presses = (key: string, count: number, as?: string): Key[] => Array.from({ length: count }, (_, i) => press(key, i === count - 1 ? as : undefined));
const exit: Key[] = [{ send: "\x03", after: 200 }, { send: "/exit", after: 200 }, { send: "\r", after: 200 }];
const start: Key = { until: "❯ ", after: 400 };

const pBasic = plan([
  start,
  { send: "abcdef", after: 200, as: "typed" },
  ...presses(shiftLeft, 2, "sel2"),
  press("\x7f", "backspace"),
  ...presses(shiftLeft, 2, "selCd"),
  press(del, "delete"),
  { send: "cdef", after: 200 },
  ...presses(shiftLeft, 2, "selEf"),
  press("Z", "typedOver"),
  press(shiftLeft, "selZ"),
  { send: paste("QQ"), after: 200, as: "pastedOver" },
  ...presses(shiftLeft, 3, "selDQQ"),
  press(alt, "altOver"),
  press("\x7f", "backspaceBreak"),
  ...presses(left, 3, "atStart"),
  ...presses(shiftRight, 2, "selAb"),
  press(left, "leftClears"),
  ...presses(shiftRight, 2, "selAbAgain"),
  press(right, "rightClears"),
  ...exit,
]);
const digits = "0123456789".repeat(4);
const pWrap = plan([
  start,
  { send: digits, after: 200, as: "typed" },
  ...presses(shiftLeft, 4, "wrapSel"),
  press("\x7f", "wrapDelete"),
  ...exit,
]);
const pRows = plan([
  start,
  { send: "ab", after: 150 },
  press(alt),
  { send: "cd", after: 150 },
  press(alt),
  { send: "ef", after: 200, as: "typed" },
  ...presses(left, 8, "atStart"),
  press(shiftDown, "selDown"),
  press(down, "plainDown"),
  press(shiftUp, "selUp"),
  press(up, "plainUp"),
  press(right),
  press(right, "beforeBreak"),
  press(shiftRight, "selBreak"),
  press("\x7f", "breakDeleted"),
  ...exit,
]);
const pHistory = plan([
  start,
  { send: "old", after: 150 },
  { send: "\r", after: 300 },
  { until: "r1 done", after: 300 },
  { send: "ab", after: 200 },
  press(shiftUp, "shiftUp"),
  press(right, "rightClears"),
  ...presses(left, 2, "atStart"),
  press(shiftDown, "shiftDown"),
  ...exit,
]);
const pSend = plan([
  start,
  { send: "hello", after: 200 },
  ...presses(shiftLeft, 2, "selected"),
  { send: "\r", after: 300 },
  { until: "r1 done", after: 300, as: "sent" },
  press("x"),
  ...exit,
]);
const pCtrlC = plan([
  start,
  { send: "abc", after: 200 },
  press(shiftLeft, "selected"),
  { send: "\x03", after: 200, as: "ctrlC" },
  press("Q", "typed"),
  ...exit,
]);

const x38 = "x".repeat(38);
const pFull = plan([
  start,
  { send: x38, after: 200 },
  press(alt),
  { send: "ab", after: 200, as: "typed" },
  ...presses(shiftLeft, 3, "selBreak"),
  press(left, "cleared"),
  ...exit,
]);

let hFull: H;
let full: D;
let hBasic: H;
let hWrap: H;
let hRows: H;
let hHistory: H;
let hSend: H;
let hCtrlC: H;
let basic: D;
let wrap: D;
let rowsRun: D;
let history: D;
let send: D;
let ctrlC: D;

const run = (h: H, p: Plan, timeoutMs: number) => drive(h, { bin: "env", args: term, cols, rows, steps: p.steps, timeoutMs });

beforeAll(async () => {
  hBasic = await createHarness([]);
  hWrap = await createHarness([]);
  hRows = await createHarness([]);
  hHistory = await createHarness([{ text: "r1 done" }]);
  hSend = await createHarness([{ text: "r1 done" }]);
  hCtrlC = await createHarness([]);
  hFull = await createHarness([]);
  [basic, wrap, rowsRun, history, send, ctrlC, full] = await Promise.all([
    run(hBasic, pBasic, 40000),
    run(hWrap, pWrap, 20000),
    run(hRows, pRows, 30000),
    run(hHistory, pHistory, 25000),
    run(hSend, pSend, 20000),
    run(hCtrlC, pCtrlC, 20000),
    run(hFull, pFull, 20000),
  ]);
}, 150000);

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
  const all: [H | undefined, string][] = [[hBasic, "basic"], [hWrap, "wrap"], [hRows, "rows"], [hHistory, "history"], [hSend, "send"], [hCtrlC, "ctrlc"], [hFull, "full"]];
  const errors: unknown[] = [];
  for (const [h, n] of all) {
    keep(h, join(base, n));
    await h?.cleanup(join(base, n)).catch((e) => errors.push(`${n}: ${e}`));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

const prefixOf = (r: D, p: Plan, name: string) => Buffer.from(r.stdout).subarray(0, r.marks[p.at[name]! + 1]).toString();

const state = (r: D, p: Plan, name: string) => {
  const bytes = prefixOf(r, p, name);
  const v = screen(bytes, cols, rows);
  const reverse = reverseCells(bytes, cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  const rule = "─".repeat(cols);
  const bottom = v.lines.length - 2;
  expect(v.lines[bottom]).toBe(rule);
  const top = v.lines.findLastIndex((l, i) => i < bottom && l === rule);
  const columnsOf = (row: boolean[]) => row.flatMap((on, c) => (on ? [c] : []));
  const selected = reverse.slice(top + 1, bottom).map(columnsOf);
  const outside = reverse.flatMap((row, i) => (i > top && i < bottom ? row.slice(0, 2) : row)).some(Boolean);
  return { rows: v.lines.slice(top + 1, bottom), row: v.scrollback + v.cursor.row - (top + 1), col: v.cursor.col, selected, outside };
};

const plain = (rowsText: string[], row: number, col: number) => ({ rows: rowsText, row, col, selected: rowsText.map(() => []), outside: false });

const lastFrameHasReverse = (r: D, p: Plan, name: string) => {
  const last = frames(prefixOf(r, p, name)).at(-1) ?? "";
  return [...last.matchAll(/\x1b\[([\d;]*)m/g)].some((m) => tokens(m[1]!).includes(7));
};

test("every step fired in each run", () => {
  expect([basic, wrap, rowsRun, history, send, ctrlC, full].map((r) => r.marks.length)).toEqual([pBasic, pWrap, pRows, pHistory, pSend, pCtrlC, pFull].map((p) => p.steps.length));
});

test("Shift+Left twice selects exactly the two characters and the cursor is at the far end", () => {
  expect(state(basic, pBasic, "typed")).toEqual(plain(["❯ abcdef"], 0, 8));
  expect(state(basic, pBasic, "sel2")).toEqual({ rows: ["❯ abcdef"], row: 0, col: 6, selected: [[6, 7]], outside: false });
});

test("Backspace and CSI 3~ each remove exactly the selection with the cursor at its start", () => {
  expect(state(basic, pBasic, "backspace")).toEqual(plain(["❯ abcd"], 0, 6));
  expect(state(basic, pBasic, "selCd")).toEqual({ rows: ["❯ abcd"], row: 0, col: 4, selected: [[4, 5]], outside: false });
  expect(state(basic, pBasic, "delete")).toEqual(plain(["❯ ab"], 0, 4));
});

test("typing and a paste replace the selection", () => {
  expect(state(basic, pBasic, "selEf")).toEqual({ rows: ["❯ abcdef"], row: 0, col: 6, selected: [[6, 7]], outside: false });
  expect(state(basic, pBasic, "typedOver")).toEqual(plain(["❯ abcdZ"], 0, 7));
  expect(state(basic, pBasic, "selZ")).toEqual({ rows: ["❯ abcdZ"], row: 0, col: 6, selected: [[6]], outside: false });
  expect(state(basic, pBasic, "pastedOver")).toEqual(plain(["❯ abcdQQ"], 0, 8));
});

test("Alt+Enter replaces the selection with a line break", () => {
  expect(state(basic, pBasic, "selDQQ")).toEqual({ rows: ["❯ abcdQQ"], row: 0, col: 5, selected: [[5, 6, 7]], outside: false });
  expect(state(basic, pBasic, "altOver")).toEqual(plain(["❯ abc", ""], 1, 2));
  expect(state(basic, pBasic, "backspaceBreak")).toEqual(plain(["❯ abc"], 0, 5));
});

test("Left clears the selection and moves to its start, Right to its end, and no SGR 7 is left", () => {
  expect(state(basic, pBasic, "atStart")).toEqual(plain(["❯ abc"], 0, 2));
  expect(state(basic, pBasic, "selAb")).toEqual({ rows: ["❯ abc"], row: 0, col: 4, selected: [[2, 3]], outside: false });
  expect(state(basic, pBasic, "leftClears")).toEqual(plain(["❯ abc"], 0, 2));
  expect(lastFrameHasReverse(basic, pBasic, "leftClears")).toBe(false);
  expect(state(basic, pBasic, "selAbAgain")).toEqual({ rows: ["❯ abc"], row: 0, col: 4, selected: [[2, 3]], outside: false });
  expect(state(basic, pBasic, "rightClears")).toEqual(plain(["❯ abc"], 0, 4));
  expect(lastFrameHasReverse(basic, pBasic, "rightClears")).toBe(false);
});

test("a selection across a wrap boundary reverses the end of row 1 and the start of row 2 and nothing else", () => {
  const wrapped = ["❯ " + digits.slice(0, 38), "  " + digits.slice(38)];
  expect(state(wrap, pWrap, "typed")).toEqual(plain(wrapped, 1, 4));
  expect(state(wrap, pWrap, "wrapSel")).toEqual({ rows: wrapped, row: 0, col: 38, selected: [[38, 39], [2, 3]], outside: false });
  expect(state(wrap, pWrap, "wrapDelete")).toEqual(plain(["❯ " + digits.slice(0, 36)], 0, 38));
});

test("a selected line break shows as one reversed space at the end of its row", () => {
  const three = ["❯ ab", "  cd", "  ef"];
  expect(state(rowsRun, pRows, "typed")).toEqual(plain(three, 2, 4));
  expect(state(rowsRun, pRows, "selBreak")).toEqual({ rows: three, row: 1, col: 2, selected: [[4], [], []], outside: false });
  expect(state(rowsRun, pRows, "breakDeleted")).toEqual(plain(["❯ abcd", "  ef"], 0, 4));
});

test("Shift+Down and Shift+Up select across rows, and plain Up and Down move from the cursor and clear", () => {
  const three = ["❯ ab", "  cd", "  ef"];
  expect(state(rowsRun, pRows, "atStart")).toEqual(plain(three, 0, 2));
  expect(state(rowsRun, pRows, "selDown")).toEqual({ rows: three, row: 1, col: 2, selected: [[2, 3, 4], [], []], outside: false });
  expect(state(rowsRun, pRows, "plainDown")).toEqual(plain(three, 2, 2));
  expect(state(rowsRun, pRows, "selUp")).toEqual({ rows: three, row: 1, col: 2, selected: [[], [2, 3, 4], []], outside: false });
  expect(state(rowsRun, pRows, "plainUp")).toEqual(plain(three, 0, 2));
});

test("Shift+Up on the first row selects to the start and Shift+Down on the last row to the end without touching history", () => {
  expect(state(history, pHistory, "shiftUp")).toEqual({ rows: ["❯ ab"], row: 0, col: 2, selected: [[2, 3]], outside: false });
  expect(state(history, pHistory, "rightClears")).toEqual(plain(["❯ ab"], 0, 4));
  expect(state(history, pHistory, "atStart")).toEqual(plain(["❯ ab"], 0, 2));
  expect(state(history, pHistory, "shiftDown")).toEqual({ rows: ["❯ ab"], row: 0, col: 4, selected: [[2, 3]], outside: false });
  expect(hHistory.server.requests.length).toBe(1);
});

test("Enter sends the whole text, selected or not, and the strip then shows an empty input", () => {
  expect(state(send, pSend, "selected")).toEqual({ rows: ["❯ hello"], row: 0, col: 5, selected: [[5, 6]], outside: false });
  const m = JSON.parse(hSend.server.requests[0].body).messages.at(-1);
  expect(typeof m.content === "string" ? m.content : m.content.map((x: { text: string }) => x.text).join("")).toBe("hello");
  expect(state(send, pSend, "sent")).toEqual(plain(["❯"], 0, 2));
});

test("Ctrl+C clears the input and the selection", () => {
  expect(state(ctrlC, pCtrlC, "selected")).toEqual({ rows: ["❯ abc"], row: 0, col: 4, selected: [[4]], outside: false });
  expect(state(ctrlC, pCtrlC, "ctrlC")).toEqual(plain(["❯"], 0, 2));
  expect(lastFrameHasReverse(ctrlC, pCtrlC, "ctrlC")).toBe(false);
  expect(state(ctrlC, pCtrlC, "typed")).toEqual(plain(["❯ Q"], 0, 3));
});

test("the raw recorded SGR set stays inside DL rule 24, with 7 closed by 27 and never SGR 0", () => {
  const allowed = new Set([1, 2, 3, 4, 7, 22, 23, 24, 27, 31, 33, 38063, 38111, 39, 49, 97, 100]);
  const seen = new Set<number>();
  for (const r of [basic, wrap, rowsRun, history, send, ctrlC, full])
    for (const m of Buffer.from(r.stdout).toString().matchAll(/\x1b\[([\d;]*)m/g)) for (const t of tokens(m[1]!)) seen.add(t);
  expect([...seen].filter((t) => !allowed.has(t))).toEqual([]);
  expect(seen.has(7)).toBe(true);
  expect(seen.has(27)).toBe(true);
});

test("selecting the line break after an exactly full row adds no row and reverses nothing outside the input columns", () => {
  const rowsText = ["❯ " + x38, "  ab"];
  expect(state(full, pFull, "typed")).toEqual(plain(rowsText, 1, 4));
  const picked = state(full, pFull, "selBreak");
  expect(picked.rows).toEqual(rowsText);
  expect(picked.selected).toEqual([[], [2, 3]]);
  expect(picked.outside).toBe(false);
  expect(state(full, pFull, "cleared").rows).toEqual(rowsText);
  expect(state(full, pFull, "cleared").selected).toEqual([[], []]);
});
