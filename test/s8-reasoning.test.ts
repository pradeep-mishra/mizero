import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import stringWidth from "string-width";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "t4");
const model = "anthropic/claude-opus-5.5";
const cols = 100;
const rows = 30;
const line = (tag: string, n: number) => (tag + "abcdefghij".repeat(n)).slice(0, n);
const thoughts = [line("R1:", 1599), line("R2:", 1599), line("R3:", 1600)];
const reasoning = thoughts.join("\n");
const split = [Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning } }] })}\n\n`)];
const thought = "  thought for 1.2k tokens (ctrl+o to expand)";
const stepsA = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { after: 500 },
  { until: "answer" },
  { after: 400, send: "\x0f" },
  { after: 500, send: "\x0f" },
  { after: 500, send: "/exit" },
  { after: 300, send: "\r" },
];
const stepsB = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "plain" },
  { after: 400, send: "\x0f" },
  { after: 500, send: "/exit" },
  { after: 300, send: "\r" },
];
const long = Array.from({ length: 36 }, (_, i) => `word${String(i).padStart(2, "0")}`).join(" ");
const stepsC = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "answer" },
  { after: 400, send: "\x0f" },
  { after: 500, send: "/exit" },
  { after: 300, send: "\r" },
];
const stepsNarrow = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "answer", after: 500 },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];
const term = { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, timeoutMs: 15000 };

let hA: H;
let hB: H;
let A: D;
let B: D;
let hC: H;
let C: D;
let hN40: H;
let hN30: H;
let N40: D;
let N30: D;

const keep = (h: H, out: string) => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  mkdirSync(out, { recursive: true });
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

beforeAll(async () => {
  hA = await createHarness([{ reasoning, text: "answer", split, gapMs: 800 }]);
  A = await drive(hA, { ...term, steps: stepsA });
  hB = await createHarness([{ text: "plain" }]);
  B = await drive(hB, { ...term, steps: stepsB });
  hC = await createHarness([{ reasoning: long, text: "answer" }]);
  C = await drive(hC, { ...term, steps: stepsC });
  hN40 = await createHarness([{ reasoning: "think about it for a while", text: "answer" }]);
  hN30 = await createHarness([{ reasoning: "think about it for a while", text: "answer" }]);
  [N40, N30] = await Promise.all([
    drive(hN40, { ...term, cols: 40, rows: 12, steps: stepsNarrow }),
    drive(hN30, { ...term, cols: 30, rows: 12, steps: stepsNarrow }),
  ]);
}, 90000);

afterAll(async () => {
  if (hA) keep(hA, join(base, "a"));
  if (hB) keep(hB, join(base, "b"));
  if (hC) keep(hC, join(base, "c"));
  await hA?.cleanup(join(base, "a"));
  await hB?.cleanup(join(base, "b"));
  await hC?.cleanup(join(base, "c"));
  await hN40?.cleanup(join(base, "n40"));
  await hN30?.cleanup(join(base, "n30"));
}, 30000);

const bytes = (r: D, from = 0, to?: number) => Buffer.from(r.stdout).subarray(from, to).toString();
const view = (r: D, i?: number) => {
  const lines = screen(bytes(r, 0, i === undefined ? undefined : r.marks[i]), cols, rows).lines;
  while (lines.length && lines.at(-1) === "") lines.pop();
  return lines;
};
const starts = (ls: string[], tag: string) => ls.findIndex((l) => l.startsWith("  " + tag));

test("every step fired in both runs", () => {
  expect([A.marks.length, B.marks.length]).toEqual([stepsA.length, stepsB.length]);
});

test("path 4 / DL 16, 21: while reasoning streams the activity row reads '<frame> thinking… 1.2k tokens' and the status starts 'esc to stop · ' with no spinner", () => {
  const work = realpathSync(hA.work);
  const ls = view(A, 2);
  const n = ls.length;
  expect(ls[n - 5], JSON.stringify(ls)).toMatch(/^ {2}[⠀-⣿] thinking… 1\.2k tokens$/u);
  expect(ls[n - 6]).toBe("");
  const fields = ["0/400k", model, "in 0 out 0", work];
  while (fields.length > 1 && ("esc to stop · " + fields.join(" · ")).length > cols) fields.pop();
  expect(ls[n - 1]).toBe("esc to stop · " + fields.join(" · "));
  expect(ls[n - 1]).not.toMatch(/[⠀-⣿]/u);
});

test("path 4 / rule 12: after the turn one dim 'thought for 1.2k tokens (ctrl+o to expand)' sits before 'answer'", () => {
  const ls = view(A, 4);
  const go = ls.indexOf("❯ go");
  const t = ls.indexOf(thought);
  const a = ls.indexOf("● answer");
  expect([go >= 0, t > go, a > t]).toEqual([true, true, true]);
  expect(ls.filter((l) => l === thought).length).toBe(1);
  expect(bytes(A, 0, A.marks[4]).includes(`\x1b[2m${thought}`)).toBe(true);
  expect(bytes(A, 0, A.marks[4]).includes("R1:")).toBe(false);
});

test("path 4: the first Ctrl+O commits the 3 reasoning lines dim, indented 2, below 'answer', and nothing above changes", () => {
  const before = view(A, 4);
  const after = view(A, 5);
  const a = before.indexOf("● answer");
  expect(a).toBeGreaterThanOrEqual(0);
  expect(after.slice(0, a + 1)).toEqual(before.slice(0, a + 1));
  const at = ["R1:", "R2:", "R3:"].map((tag) => starts(after, tag));
  expect(at.every((i) => i > a)).toBe(true);
  expect(after[a + 1]).toBe("");
  expect(at[0]).toBe(a + 2);
  expect([...at].sort((x, y) => x - y)).toEqual(at);
  const added = bytes(A, A.marks[4], A.marks[5]);
  for (const tag of ["R1:", "R2:", "R3:"]) expect(new RegExp(`\\x1b\\[2m {2}${tag}`).test(added), tag).toBe(true);
  expect(added.replace(/\x1b\[[?>\d;]*[A-Za-z]/g, "").replace(/\s/g, "")).toContain(thoughts.join(""));
});

test("break-it: the second Ctrl+O commits nothing", () => {
  expect(view(A, 6)).toEqual(view(A, 5));
  expect(bytes(A, A.marks[5], A.marks[6]).includes("R1:")).toBe(false);
  expect(view(A).filter((l) => l.startsWith("  R1:")).length).toBe(1);
});

test("path 4: a reasoning line wider than the window expands to rows that are all dim, indented 2, at most 100 wide", () => {
  expect(C.marks.length).toBe(stepsC.length);
  const ls = view(C, 4);
  const a = ls.indexOf("● answer");
  expect(a).toBeGreaterThanOrEqual(0);
  expect(ls[a + 1]).toBe("");
  expect(ls[a + 2]).not.toBe("");
  const want = long.replace(/ /g, "");
  const block: string[] = [];
  for (let i = a + 2, got = ""; got.length < want.length && i < ls.length; i++) {
    block.push(ls[i]);
    got += ls[i].replace(/ /g, "");
  }
  expect(block.join("").replace(/ /g, "")).toBe(want);
  expect(block.length).toBeGreaterThan(1);
  for (const r of block) expect([r.startsWith("  "), r.length <= cols], JSON.stringify(r)).toEqual([true, true]);
  let dim = false;
  const plain: string[] = [];
  for (const [, p, ch] of bytes(C, C.marks[3], C.marks[4]).matchAll(/\x1b\[([\d;]*)m|\x1b\[[?>\d;]*[A-Za-z]|([\s\S])/gu)) {
    if (p !== undefined) for (const c of p.split(";")) dim = c === "2" ? true : c === "" || c === "0" || c === "22" ? false : dim;
    else if (ch && ch.trim() && !dim) plain.push(ch);
  }
  expect(plain.join("")).not.toContain("word");
});

test("path 4: with no reasoning, no 'thought for' line and Ctrl+O commits nothing", () => {
  expect(B.stdout.includes("thought for")).toBe(false);
  expect(view(B, 4)).toEqual(view(B, 3));
});

test("exit 0 with the terminal restored in both runs", () => {
  for (const r of [A, B, C]) {
    const v = screen(bytes(r), cols, rows);
    expect({ exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible }).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true });
  }
});

test.each([
  ["40x12", () => N40, 40, 12],
  ["30 columns", () => N30, 30, 12],
])("DL 22: at %s the thought line stays on one row, cut to the width, and the next row is blank", (_, run, width, height) => {
  const r = run();
  expect([r.marks.length, r.exit]).toEqual([stepsNarrow.length, 0]);
  const ls = screen(bytes(r), width, height).lines;
  const rowsWith = ls.filter((l) => l.includes("thought"));
  expect(rowsWith, JSON.stringify(ls)).toHaveLength(1);
  const at = ls.indexOf(rowsWith[0]!);
  expect(rowsWith[0]!.startsWith("  thought for 7 tokens"), rowsWith[0]).toBe(true);
  expect(stringWidth(rowsWith[0]!)).toBeLessThanOrEqual(width);
  expect(ls[at + 1], JSON.stringify(ls.slice(at, at + 3))).toBe("");
  expect(ls[at + 2]).toBe("● answer");
});
