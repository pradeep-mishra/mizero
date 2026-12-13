import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S11", process.env.EVIDENCE_VERSION ?? "local", "t3-input");
const term = ["TERM=xterm-256color", process.env.MIZERO_BIN!];
const call = (id: string, args: object): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify(args) }] });
const twelve = Array.from({ length: 12 }, (_, i) => `line${String(i + 1).padStart(2, "0")}`).join("\x1b\r");

const hs: H[] = [];
let lines: D;
let long: D;
let wide: D;
let narrow: D;
let short: D;

const idle = async (steps: object[], cols: number, rows: number) => {
  const h = await createHarness([]);
  hs.push(h);
  return drive(h, { bin: "env", args: term, cols, rows, timeoutMs: 15000, steps: [{ until: "❯ ", after: 400 }, ...steps] });
};

const midTurn = async (steps: object[], cols: number, rows: number) => {
  const slow: Step = {};
  const h = await createHarness([slow, { text: "done" }]);
  hs.push(h);
  Object.assign(slow, call("call_1", { command: h.marker, description: "Wait a while", timeout_s: 3 }));
  return drive(h, {
    bin: "env",
    args: term,
    cols,
    rows,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }, rows > 5 ? { until: "running", after: 300 } : { after: 800 }, ...steps],
  });
};

beforeAll(async () => {
  lines = await idle(
    [{ send: "a" }, { after: 100, send: "\x1b\r" }, { send: "b" }, { after: 100, send: "\n" }, { send: "c" }, { after: 400 }, { after: 100, send: "\x1b\r" }, { send: twelve }, { after: 600 }],
    100,
    30,
  );
  long = await idle([{ send: `\x1b[200~${"x".repeat(5000)}\x1b[201~` }, { after: 800 }], 100, 30);
  wide = await idle([{ send: "a字é" }, { after: 400 }], 100, 30);
  narrow = await midTurn([{ send: twelve }, { after: 600 }], 40, 12);
  short = await midTurn([{ send: twelve }, { after: 600 }], 40, 5);
}, 120000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) await h.cleanup(join(base, String(i)));
}, 60000);

const view = (r: D, mark: number, cols: number, rows: number) => {
  const bytes = Buffer.from(r.stdout).subarray(0, r.marks[mark]).toString();
  const v = screen(bytes, cols, rows);
  while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
  return v;
};

const final = (r: D, cols: number, rows: number) => view(r, r.marks.length - 1, cols, rows);

test("Alt+Enter and Ctrl+J each add an input row that starts at column 2", () => {
  const v = view(lines, 6, 100, 30);
  const n = v.lines.length;
  expect(v.lines.slice(n - 6, n - 1)).toEqual(["─".repeat(100), "❯ a", "  b", "  c", "─".repeat(100)]);
  expect(v.cursor).toEqual({ row: v.cursor.row, col: 3 });
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
});

test("12 lines show 8 input rows and the input scrolls inside the strip", () => {
  const v = final(lines, 100, 30);
  const n = v.lines.length;
  expect(v.lines[n - 11]).toBe("─".repeat(100));
  expect(v.lines[n - 2]).toBe("─".repeat(100));
  expect(v.lines.slice(n - 10, n - 2).map((l) => l.slice(2))).toEqual(["line05", "line06", "line07", "line08", "line09", "line10", "line11", "line12"]);
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
  expect(v.cursor.col).toBe(2 + "line12".length);
});

test("a 5,000-character paste shows 8 input rows with the cursor at the end", () => {
  const v = final(long, 100, 30);
  const n = v.lines.length;
  expect(v.lines[n - 11]).toBe("─".repeat(100));
  expect(v.lines[n - 2]).toBe("─".repeat(100));
  const input = v.lines.slice(n - 10, n - 2);
  expect(input).toHaveLength(8);
  expect(input.every((l) => /x$/.test(l))).toBe(true);
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
  expect(v.cursor.col).toBe(4);
});

test("at 40x12 mid-turn with 12 input lines the bottom 11 rows are rule, 8 input rows, rule, status", () => {
  const v = final(narrow, 40, 12);
  const n = v.lines.length;
  expect(v.lines[n - 11]).toBe("─".repeat(40));
  expect(v.lines.slice(n - 10, n - 2).map((l) => l.slice(2))).toEqual(["line05", "line06", "line07", "line08", "line09", "line10", "line11", "line12"]);
  expect(v.lines[n - 2]).toBe("─".repeat(40));
  expect(v.lines[n - 1]!.trim().length).toBeGreaterThan(0);
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
});

test("at 5 rows the strip is rule, 2 input rows, rule, status", () => {
  const v = final(short, 40, 5);
  const n = v.lines.length;
  expect(v.lines[n - 5]).toBe("─".repeat(40));
  expect(v.lines.slice(n - 4, n - 2).map((l) => l.slice(2))).toEqual(["line11", "line12"]);
  expect(v.lines[n - 2]).toBe("─".repeat(40));
  expect(v.lines[n - 1]!.trim().length).toBeGreaterThan(0);
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
});

test("wide and combining input puts the cursor at its string-width after the prompt", () => {
  const v = final(wide, 100, 30);
  const n = v.lines.length;
  expect(v.lines[n - 3]).toContain("a字");
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
  expect(v.cursor.col).toBe(2 + stringWidth("a字é"));
});
