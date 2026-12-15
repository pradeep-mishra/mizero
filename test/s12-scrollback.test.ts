import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S12", process.env.EVIDENCE_VERSION ?? "local", "t2", "scrollback");
const cols = 100;
const rows = 46;
const lineCount = 300;
const stopAt = 150;
const label = (i: number) => `row ${String(i).padStart(3, "0")}`;
const reply = Array.from({ length: lineCount }, (_, i) => `${label(i + 1)}\n`).join("");
const eventBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const script = (): Step => {
  const pieces = reply.match(/[\s\S]{1,4}/g)!;
  let sum = 0;
  return { text: pieces, split: pieces.slice(0, -1).map((p) => (sum += eventBytes(p))), gapMs: 2 };
};
const start = [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }];
const finish = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const stepsFull = [...start, { until: label(lineCount), after: 500 }, ...finish];
const stepsStopped = [...start, { until: label(stopAt) }, { send: "\x1b" }, { until: "stopped by esc", after: 500 }, ...finish];

const hs: H[] = [];
const run = async (steps: object[]) => {
  const h = await createHarness([script()]);
  hs.push(h);
  return drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, timeoutMs: 40000, steps });
};
let full: D;
let stopped: D;

beforeAll(async () => {
  full = await run(stepsFull);
  stopped = await run(stepsStopped);
}, 120000);

afterAll(async () => {
  const errors: unknown[] = [];
  for (const [i, h] of hs.entries()) {
    const out = join(base, String(i));
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    mkdirSync(out, { recursive: true });
    if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out).catch((e) => errors.push(e));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

const synced = (r: D, offset: number) => {
  const bytes = Buffer.from(r.stdout);
  const end = bytes.toString("latin1").lastIndexOf("\x1b[?2026l", offset - 8);
  return bytes.subarray(0, end < 0 ? 0 : end + 8).toString();
};
const view = (r: D, offset: number) => screen(synced(r, offset), cols, rows);
const labelsIn = (lines: string[]) => lines.join("\n").match(/row \d{3}/g) ?? [];
const upTo = (n: number) => Array.from({ length: n }, (_, i) => label(i + 1));

test("both runs finished their steps and exited 0", () => {
  expect([full.marks.length, full.exit, stopped.marks.length, stopped.exit]).toEqual([stepsFull.length, 0, stepsStopped.length, 0]);
});

test("scrollback one third and two thirds in is a prefix of the final scrollback", () => {
  const end = full.marks[2];
  const final = view(full, end);
  const keep = final.lines.slice(0, final.scrollback);
  expect(keep.length).toBeGreaterThan(200);
  for (const at of [Math.floor(end / 3), Math.floor((2 * end) / 3)]) {
    const now = view(full, at);
    const above = now.lines.slice(0, now.scrollback);
    expect(above.length, `at byte ${at}`).toBeGreaterThan(0);
    expect(above, `at byte ${at}`).toEqual(keep.slice(0, above.length));
  }
});

test("the final screen holds every rendered row once, in order", () => {
  expect(labelsIn(view(full, full.marks[2]).lines)).toEqual(upTo(lineCount));
});

test("no rule row loses its last cell, at one third, two thirds and the end", () => {
  const end = full.marks[2];
  for (const at of [Math.floor(end / 3), Math.floor((2 * end) / 3), end]) {
    const rules = view(full, at).lines.filter((l) => /^─+$/.test(l));
    expect(rules.length, `at byte ${at}`).toBeGreaterThanOrEqual(2);
    for (const l of rules) expect(l.length, `at byte ${at}`).toBe(cols);
  }
});

test("Esc at the 150th line: the rows above the stopped line are the reply's first rows in order, the stopped line after", () => {
  const lines = view(stopped, stopped.marks[4]).lines;
  const stop = lines.findIndex((l) => l.includes("stopped by esc"));
  expect(stop).toBeGreaterThan(0);
  const above = labelsIn(lines.slice(0, stop));
  console.log(`Esc sent when ${label(stopAt)} appeared; rows above the stopped line: ${above.length}`);
  expect(above.length).toBeGreaterThanOrEqual(stopAt);
  expect(above.length).toBeLessThan(lineCount);
  expect(above).toEqual(upTo(above.length));
  expect(labelsIn(lines.slice(stop))).toEqual([]);
});
