import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S12", process.env.EVIDENCE_VERSION ?? "local", "t2", "bytes");
const limit = 1024;
const lineCount = 300;
const reply = Array.from({ length: lineCount }, (_, i) => `row ${String(i + 1).padStart(3, "0")}\n`).join("");
const eventBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const script = (pieceSize: number): Step => {
  const pieces = reply.match(new RegExp(`[\\s\\S]{1,${pieceSize}}`, "g"))!;
  let sum = 0;
  return { text: pieces, split: pieces.slice(0, -1).map((p) => (sum += eventBytes(p))), gapMs: 2 };
};
const steps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "row 001" },
  { until: `row ${lineCount}`, after: 500 },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];

const cases = [
  { name: "100 columns, 4-character pieces", cols: 100, pieceSize: 4 },
  { name: "300 columns, 4-character pieces", cols: 300, pieceSize: 4 },
  { name: "100 columns, 1-character pieces", cols: 100, pieceSize: 1 },
];
const hs: H[] = [];
const runs: D[] = [];
const stats: { median: number; max: number; count: number }[] = [];
const sizesOf: number[][] = [];

const syncFrames = (r: D) => {
  const latin = Buffer.from(r.stdout).toString("latin1");
  return [...latin.matchAll(/\x1b\[\?2026h[\s\S]*?\x1b\[\?2026l/g)].map((m) => ({ start: m.index!, end: m.index! + m[0].length }));
};

beforeAll(async () => {
  for (const c of cases) {
    const h = await createHarness([script(c.pieceSize)]);
    hs.push(h);
    const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: c.cols, rows: 46, timeoutMs: 40000, steps });
    runs.push(r);
    const sizes = syncFrames(r).filter((f, i) => i > 0 && f.start >= r.marks[1] && f.end <= r.marks[3]).map((f) => f.end - f.start);
    sizesOf.push(sizes);
    const sorted = [...sizes].sort((a, b) => a - b);
    stats.push({ median: sorted[Math.floor(sorted.length / 2)] ?? 0, max: sorted.at(-1) ?? 0, count: sorted.length });
  }
}, 150000);

afterAll(async () => {
  const errors: unknown[] = [];
  for (const [i, h] of hs.entries()) {
    const out = join(base, String(i));
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    mkdirSync(out, { recursive: true });
    if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    writeFileSync(join(out, "frames.json"), JSON.stringify({ case: cases[i].name, ...stats[i], limit, sizes: sizesOf[i] }));
    await h.cleanup(out).catch((e) => errors.push(e));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

test("every run finished its steps and exited 0", () => {
  expect(runs.map((r) => [r.marks.length, r.exit])).toEqual(cases.map(() => [steps.length, 0]));
});

for (const [i, c] of cases.entries()) {
  test(`${c.name}: every frame caused by a token or a line commit is under ${limit} bytes`, () => {
    console.log(`${c.name}: frames ${stats[i].count}, median ${stats[i].median}, max ${stats[i].max}, limit ${limit}`);
    expect(stats[i].count).toBeGreaterThan(lineCount);
    expect(stats[i].max).toBeLessThan(limit);
  });

  test(`${c.name}: every frame after the first is inside sync markers, with no clear-screen`, () => {
    const r = runs[i];
    const frames = syncFrames(r).filter((f) => f.end <= r.marks[5]);
    expect(frames.length).toBeGreaterThan(lineCount);
    const latin = Buffer.from(r.stdout).toString("latin1");
    for (let j = 1; j < frames.length; j++) expect(latin.slice(frames[j - 1].end, frames[j].start), `between frames ${j - 1} and ${j}`).toBe("");
    expect(r.stdout.includes("\x1b[2J")).toBe(false);
    expect(r.stdout.includes("\x1b[3J")).toBe(false);
  });

  test(`${c.name}: all ${lineCount} lines reach the screen, once and in order`, () => {
    const r = runs[i];
    const v = screen(Buffer.from(r.stdout).subarray(0, r.marks[3]).toString(), c.cols, 46);
    const rows = v.lines.join("\n").match(/row \d{3}/g) ?? [];
    expect(rows).toEqual(Array.from({ length: lineCount }, (_, n) => `row ${String(n + 1).padStart(3, "0")}`));
  });
}
