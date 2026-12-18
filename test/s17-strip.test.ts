import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";
import { emulate } from "./reflow";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S18", process.env.EVIDENCE_VERSION ?? "local", "t6");
const bin = process.env.MIZERO_BIN!;
const status = "0/400k · anthropic/claude-opus-5.5 · in 0 out 0";
const ready = { until: "❯ ", after: 400 };
const exit = [{ after: 200, send: "/exit" }, { after: 300, send: "\r" }];
const typed = Array.from({ length: 12 }, (_, i) => `l${String(i + 1).padStart(2, "0")}`);

const plans = {
  first: { cols: 100, rows: 46, steps: [ready, ...exit] },
  resized: { cols: 100, rows: 20, steps: [ready, { after: 200, rows: 46 }, { after: 600 }, { after: 200, rows: 14 }, { after: 600 }, ...exit] },
  twelveLines: { cols: 100, rows: 46, steps: [ready, ...typed.flatMap((text, i) => [{ send: text }, ...(i < 11 ? [{ after: 80, send: "\x1b\r" }] : [])]), { after: 600 }, { send: "\x03" }, ...exit] },
  narrow: { cols: 40, rows: 12, steps: [ready, ...exit] },
  fiveRows: { cols: 40, rows: 5, steps: [ready, ...exit] },
  splitChar: { cols: 40, rows: 12, steps: [ready, { sendHex: "e4b8" }, { after: 500, sendHex: "ad" }, { after: 600, send: "\x03" }, ...exit] },
  escSplitChar: { cols: 40, rows: 12, steps: [ready, { sendHex: "1be4b8" }, { after: 150, sendHex: "ad" }, { after: 600, send: "\x03" }, ...exit] },
  bengali: { cols: 100, rows: 30, steps: [ready, { send: "র\u200d্যাব" }, { after: 500, send: "\x03" }, ...exit] },
  khmer: { cols: 100, rows: 30, steps: [ready, { send: "ខ្មែរ" }, { after: 500, send: "\x03" }, ...exit] },
  escSplitLate: { cols: 40, rows: 12, steps: [ready, { sendHex: "1be4b8" }, { after: 400, sendHex: "ad" }, { after: 600, send: "\x03" }, ...exit] },
};
type Name = keyof typeof plans;
const names = Object.keys(plans) as Name[];

const hs: [Name, H][] = [];
const runs = {} as Record<Name, D>;

const before = (name: Name, mark: number) => {
  const { cols, rows } = plans[name];
  const v = screen(Buffer.from(runs[name].stdout).subarray(0, runs[name].marks[mark]).toString(), cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v;
};
const strip = (cols: number, line = status) => ["─".repeat(cols), "❯", "─".repeat(cols), line];

beforeAll(async () => {
  await Promise.all(
    names.map(async (name) => {
      const h = await createHarness([]);
      hs.push([name, h]);
      const { cols, rows, steps } = plans[name];
      runs[name] = await drive(h, { bin: "env", args: ["TERM=xterm-256color", bin], cols, rows, timeoutMs: 20000, steps });
    }),
  );
}, 60000);

afterAll(async () => {
  const errors: string[] = [];
  for (const [name, h] of hs) {
    const out = join(base, name);
    mkdirSync(out, { recursive: true });
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out).catch((e) => errors.push(`${name}: ${e}`));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

test("every step fired in each run and each run exits 0", () => {
  expect(Object.fromEntries(names.map((name) => [name, [runs[name].marks.length, runs[name].exit]]))).toEqual(Object.fromEntries(names.map((name) => [name, [plans[name].steps.length, 0]])));
});

test("the first screen at 100x46 has rule, ❯, rule, status as the last four rows, blank rows above and the cursor after ❯", () => {
  const v = before("first", 1);
  expect(v.lines).toHaveLength(46);
  expect(v.lines.slice(-4)).toEqual(strip(100));
  expect(v.lines.slice(0, -4).every((line) => line === "")).toBe(true);
  expect(v.scrollback).toBe(0);
  expect(v.cursor).toEqual({ row: 43, col: 2 });
});

test("after an idle resize taller (20 to 46 rows) and shorter (46 to 14 rows) the strip is the last four rows of the window with nothing else on screen", () => {
  const r = runs.resized;
  const sizes = [
    { at: 0, cols: 100, rows: 20 },
    { at: r.marks[1]!, cols: 100, rows: 46 },
    { at: r.marks[3]!, cols: 100, rows: 14 },
  ];
  for (const [mark, rows] of [[1, 20], [3, 46], [5, 14]] as const) {
    const e = emulate(r.stdout, r.marks[mark]!, sizes.filter((size) => size.at < r.marks[mark]!));
    const n = e.lines.length;
    expect([mark, e.rows, n - e.top]).toEqual([mark, rows, rows]);
    expect(e.lines.slice(-4)).toEqual(strip(100));
    expect(e.lines.slice(0, -4).every((line) => line === "")).toBe(true);
  }
});

test("with 12 input lines the strip is rule, the last 8 input rows, rule, status, with the cursor after the last line", () => {
  const v = before("twelveLines", plans.twelveLines.steps.length - 3);
  const n = v.lines.length;
  expect(n - v.scrollback).toBe(46);
  expect(v.lines.slice(-11)).toEqual(["─".repeat(100), ...typed.slice(-8).map((text) => "  " + text), "─".repeat(100), status]);
  expect(v.lines.slice(0, -11).every((line) => line === "")).toBe(true);
  expect(v.scrollback + v.cursor.row).toBe(n - 3);
  expect(v.cursor.col).toBe(5);
});

test("at 40x12 the strip is the last four rows, 40 wide, with the status trimmed from the right to fit", () => {
  const v = before("narrow", 1);
  expect(v.lines).toHaveLength(12);
  expect(v.lines.slice(-4)).toEqual(strip(40, "0/400k · anthropic/claude-opus-5.5"));
  expect(v.lines.slice(0, -4).every((line) => line === "")).toBe(true);
});

test("in a 5-row window the strip still takes the last four rows", () => {
  const v = before("fiveRows", 1);
  expect(v.lines).toEqual(["", ...strip(40, "0/400k · anthropic/claude-opus-5.5")]);
  expect(v.cursor).toEqual({ row: 2, col: 2 });
});

test("no recording uses the alternate screen or a mouse mode, and each sets modifyOtherKeys once before the prompt and resets it at exit", () => {
  for (const name of names) {
    const out = runs[name].stdout;
    for (const mode of ["?1049h", "?1000h", "?1002h", "?1003h", "?1006h"]) expect([name, out.includes(`\x1b[${mode}`)]).toEqual([name, false]);
    expect([name, out.split("\x1b[>4;1m").length - 1, out.indexOf("\x1b[>4;1m") < out.indexOf("❯"), out.split("\x1b[>4;0m").length - 1]).toEqual([name, 1, true, 1]);
  }
});

test("a character whose UTF-8 bytes arrive 500 ms apart (e4 b8, then ad) is typed whole: ❯ 中 with the cursor at column 4", () => {
  const v = before("splitChar", 3);
  expect(v.lines.slice(-4)).toEqual(strip(40, "0/400k · anthropic/claude-opus-5.5").map((line) => (line === "❯" ? "❯ 中" : line)));
  expect(v.cursor).toEqual({ row: 9, col: 4 });
});

test("a lone Esc followed by the first two bytes of a character, then the last byte 150 ms later, types the character whole: ❯ 中 with the cursor at column 4", () => {
  const v = before("escSplitChar", 3);
  expect(v.lines.slice(-4)).toEqual(strip(40, "0/400k · anthropic/claude-opus-5.5").map((line) => (line === "❯" ? "❯ 中" : line)));
  expect(v.cursor).toEqual({ row: 9, col: 4 });
});

test("when the Esc timer fires while the first two bytes of a character are held, those bytes are kept: the last byte 400 ms later types ❯ 中 with the cursor at column 4", () => {
  const v = before("escSplitLate", 3);
  expect(v.lines.slice(-4)).toEqual(strip(40, "0/400k · anthropic/claude-opus-5.5").map((line) => (line === "❯" ? "❯ 中" : line)));
  expect(v.cursor).toEqual({ row: 9, col: 4 });
});

test("typing the Bengali ra-ZWJ-ya-phala word র‍্যাব at 100x30 puts the cursor at column 4, and the Khmer word ខ្មែរ at column 6, as in TS", () => {
  for (const [name, word, col] of [["bengali", "র\u200d্যাব", 4], ["khmer", "ខ្មែរ", 6]] as const) {
    const v = before(name, 2);
    expect([name, v.lines.slice(-4).map((line, i) => (i === 1 ? line.startsWith("❯ ") : line))]).toEqual([name, strip(100).map((line, i) => (i === 1 ? true : line))]);
    expect(runs[name].stdout).toContain(word);
    expect([name, v.cursor]).toEqual([name, { row: 27, col }]);
  }
});
