import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive } from "./pty";
import { emulate, type Size } from "./reflow";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S19", process.env.EVIDENCE_VERSION ?? "local", "t2", "resize");
const lineCount = 300;
const label = (i: number) => `row ${String(i).padStart(3, "0")}`;
const lines = Array.from({ length: lineCount }, (_, i) => `${label(i + 1)}\n`);
const eventBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
let sum = 0;
const streaming: Step = { text: lines, split: lines.slice(0, -1).map((p) => (sum += eventBytes(p))), gapMs: 25, usage: { prompt_tokens: 100, completion_tokens: 5 } };
const sizes = [
  { cols: 100, rows: 46 },
  { cols: 40, rows: 12 },
  { cols: 60, rows: 30 },
  { cols: 300, rows: 46 },
];
const resizes = Array.from({ length: 20 }, (_, i) => ({ after: 120, ...sizes[i % 4] }));
const steps: { until?: string; after?: number; send?: string; cols?: number; rows?: number }[] = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "row 010", after: 100 },
  ...resizes,
  { until: label(lineCount), after: 800 },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];
const initial = { at: 0, cols: 100, rows: 46 };
const firstResize = 3;
const lastResize = firstResize + resizes.length - 1;
const settled = lastResize + 1;

let h: H;
let run: D;

beforeAll(async () => {
  h = await createHarness([streaming]);
  run = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: 100, rows: 46, timeoutMs: 60000, steps });
}, 90000);

const numbers = () => {
  const latin = Buffer.from(run.stdout).toString("latin1");
  const frames = [...latin.matchAll(/\x1b\[\?2026h[\s\S]*?\x1b\[\?2026l/g)].map((m) => ({ at: m.index!, size: m[0].length }));
  const sorted = frames.map((f) => f.size).sort((a, b) => a - b);
  const marks = run.marks.slice(firstResize, lastResize + 2);
  const settle = marks.slice(0, -1).map((mark, i) => {
    const before = run.chunks.findLast((c) => c[0] <= mark);
    const after = run.chunks.find((c) => c[0] > mark);
    return { resize: i + 1, size: sizesAt(firstResize + i + 1).at(-1), bytesUntilNextResize: marks[i + 1]! - mark, msToFirstOutput: before && after ? Math.round((after[1] - before[1]) * 1000) : null };
  });
  return { frames: { count: frames.length, medianBytes: sorted[Math.floor(sorted.length / 2)] ?? 0, maxBytes: sorted.at(-1) ?? 0 }, settle };
};

afterAll(async () => {
  const out = join(base, "0");
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  mkdirSync(out, { recursive: true });
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
  writeFileSync(join(out, "numbers.json"), JSON.stringify(numbers()));
  await h.cleanup(out);
}, 60000);

const sizesAt = (upto: number): Size[] => {
  const out: Size[] = [initial];
  steps.forEach((s, i) => {
    if (i < upto && (s.cols || s.rows)) out.push({ at: run.marks[i]!, cols: s.cols ?? out.at(-1)!.cols, rows: s.rows ?? out.at(-1)!.rows });
  });
  return out;
};

const view = (mark?: number) => emulate(run.stdout, mark === undefined ? Buffer.byteLength(run.stdout) : run.marks[mark]!, sizesAt(mark ?? Infinity));
const labelsIn = (rows: string[]) => rows.filter((l) => /row \d{3}/.test(l));
const numberOf = (l: string) => Number(/row (\d{3})/.exec(l)![1]);
const wholeLabel = /^(?:● |  )?row \d{3}$/;

test("the run finished its steps and exited 0", () => {
  expect([run.marks.length, run.exit]).toEqual([steps.length, 0]);
});

test("after each of 20 resizes the rows already in scrollback are a prefix of the final rows", () => {
  const final = view(settled);
  const finalLabels = labelsIn(final.lines);
  for (let mark = firstResize; mark <= lastResize; mark++) {
    const v = view(mark);
    const scrolled = labelsIn(v.lines.slice(0, v.top));
    expect(scrolled, `mark ${mark} at ${v.cols}x${v.rows}`).toEqual(finalLabels.slice(0, scrolled.length));
  }
});

test("the final screen holds every row once and in order, none torn; only a narrowing may leave the live row behind once", () => {
  const numbers = labelsIn(view(settled).lines).map(numberOf);
  const distinct = numbers.filter((n, i) => n !== numbers[i - 1]);
  const narrowings = sizesAt(settled).filter((s, i, all) => i > 0 && s.cols < all[i - 1]!.cols).length;
  expect(distinct).toEqual(Array.from({ length: lineCount }, (_, i) => i + 1));
  expect(numbers.length - distinct.length).toBeLessThanOrEqual(narrowings);
  for (const l of labelsIn(view(settled).lines)) expect(l).toMatch(wholeLabel);
});

test("the strip is the last four rows at the final size, once", () => {
  const v = view(settled);
  const n = v.lines.length;
  expect([v.cols, v.rows]).toEqual([300, 46]);
  expect(v.lines[n - 4]).toBe("─".repeat(300));
  expect(v.lines[n - 3]).toBe("❯");
  expect(v.lines[n - 2]).toBe("─".repeat(300));
  expect(v.lines[n - 1]).toContain("/400k");
  expect(v.lines.filter((l) => /^─+$/.test(l))).toHaveLength(2);
});
