import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Case = { text: string; graphemes: string[]; typedAt: number };
type Batch = { h: H; r?: D; cases: Case[]; steps: { until?: string; after?: number; send?: string; echo?: number }[] };

const base = join(".ril", "evidence", "S13", process.env.EVIDENCE_VERSION ?? "local", "t1-cursor");
const cols = 40;
const rows = 24;
const available = cols - 2;
const batchSize = 5;
const batchCount = 20;
const wave = 10;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
const wide = "字漢語日本文你好世界";
const bases = "aeiounx";
const marks = ["́", "̈", "̣"];
const emoji = ["😀", "🎉", "🚀", "🌍"];
const controls = ["\u0001", "\u0002"];

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const random = seeded(13);
const pick = <T>(list: ArrayLike<T>) => list[Math.floor(random() * list.length)]!;

const generate = () => {
  const length = 12 + Math.floor(random() * 39);
  let text = "";
  for (let i = 0; i < length; i++) {
    const roll = random();
    if (roll < 0.45) text += pick(letters);
    else if (roll < 0.6) text += pick(wide);
    else if (roll < 0.72) text += pick(bases) + pick(marks) + (random() < 0.2 ? pick(marks) : "");
    else if (roll < 0.84) text += pick(emoji);
    else if (roll < 0.9) text += "\t";
    else text += pick(controls);
  }
  return text;
};

const graphemesOf = (text: string) => Array.from(segmenter.segment(text), (s) => s.segment);

const widthOf = (g: string) => (g === "\t" || /^[\u0000-\u001f]$/.test(g) ? 2 : stringWidth(g));
const shown = (g: string) => (g === "\t" ? "  " : /^[\u0000-\u001f]$/.test(g) ? "^" + String.fromCharCode(g.charCodeAt(0) + 64) : g);

const layout = (graphemes: string[]) => {
  const laid: string[][] = [[]];
  const positions: { row: number; col: number }[] = [];
  let used = 0;
  for (const g of graphemes) {
    const width = widthOf(g);
    if (used + width > available) {
      laid.push([]);
      used = 0;
    }
    positions.push({ row: laid.length - 1, col: 2 + used });
    laid.at(-1)!.push(g);
    used += width;
  }
  if (used >= available) {
    laid.push([]);
    positions.push({ row: laid.length - 1, col: 2 });
  } else positions.push({ row: laid.length - 1, col: 2 + used });
  return { laid, positions };
};

const left = "\x1b[D";
const right = "\x1b[C";
const batches: Batch[] = [];

beforeAll(async () => {
  for (let b = 0; b < batchCount; b++) {
    const h = await createHarness([]);
    const cases: Case[] = [];
    const steps: Batch["steps"] = [{ until: "❯ ", after: 400 }];
    for (let c = 0; c < batchSize; c++) {
      const text = generate();
      const graphemes = graphemesOf(text);
      cases.push({ text, graphemes, typedAt: steps.length });
      steps.push({ send: `\x1b[200~${text}\x1b[201~`, after: 150, echo: 60 });
      for (let i = 0; i < graphemes.length; i++) steps.push({ send: left, echo: 30 });
      for (let i = 0; i < graphemes.length; i++) steps.push({ send: right, echo: 30 });
      steps.push({ send: "\x03", after: 100 });
    }
    steps.push({ send: "/exit", after: 200 }, { send: "\r", after: 200 });
    batches.push({ h, cases, steps });
  }
  for (let i = 0; i < batches.length; i += wave) {
    await Promise.all(
      batches.slice(i, i + wave).map(async (batch) => {
        batch.r = await drive(batch.h, {
          bin: "env",
          args: ["TERM=xterm-256color", process.env.MIZERO_BIN!],
          cols,
          rows,
          steps: batch.steps,
          timeoutMs: 120000,
        });
      }),
    );
  }
}, 600000);

afterAll(async () => {
  const errors: unknown[] = [];
  for (const [i, batch] of batches.entries()) await batch.h.cleanup(join(base, `batch-${i}`)).catch((e) => errors.push(`${i}: ${e}`));
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

const inputAt = (r: D, mark: number) => {
  const end = r.marks[mark];
  const v = screen(Buffer.from(r.stdout).subarray(0, end).toString(), cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  const rule = "─".repeat(cols);
  const bottom = v.lines.length - 2;
  expect(v.lines[bottom]).toBe(rule);
  const top = v.lines.findLastIndex((l, i) => i < bottom && l === rule);
  return { rows: v.lines.slice(top + 1, bottom), row: v.scrollback + v.cursor.row - (top + 1), col: v.cursor.col };
};

const visible = (graphemes: string[]) => graphemes.map(shown).join("").replace(/\p{M}/gu, "");

test("every step fired in every batch", () => {
  for (const batch of batches) expect(batch.r!.marks.length).toBe(batch.steps.length);
});

const indexes = Array.from({ length: batchCount * batchSize }, (_, i) => i);

test.each(indexes)("gen-cursor case %i: one Left press per grapheme walks to the start and Right walks back, cursor row and column match the layout", (n) => {
  const batch = batches[Math.floor(n / batchSize)]!;
  const { graphemes, typedAt } = batch.cases[n % batchSize]!;
  const { laid, positions } = layout(graphemes);
  const count = graphemes.length;
  const typed = inputAt(batch.r!, typedAt + 1);
  const expectedRows = laid.map((row, i) => (i === 0 ? "❯ " : "  ") + visible(row));
  expect(typed.rows.map((l) => l.trimEnd())).toEqual(expectedRows.map((l) => l.trimEnd()));
  for (let k = count; k >= 0; k--) {
    const afterLefts = typedAt + 1 + (count - k);
    const got = inputAt(batch.r!, afterLefts);
    expect({ k, row: got.row, col: got.col }, `left to ${k}`).toEqual({ k, ...positions[k]! });
  }
  for (let k = 0; k <= count; k++) {
    const afterRights = typedAt + 1 + count + k;
    const got = inputAt(batch.r!, afterRights);
    expect({ k, row: got.row, col: got.col }, `right to ${k}`).toEqual({ k, ...positions[k]! });
  }
});
