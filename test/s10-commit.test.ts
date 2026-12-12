import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, frames, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Spec = { until?: string; after?: number; send?: string };

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "commit");
const cols = 40;
const rows = 12;
const frameBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const reply = (parts: string[], gapMs: number): Step => ({
  text: parts,
  split: parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).reduce((sum, c) => sum + frameBytes(c), 0)),
  gapMs,
  usage: { prompt_tokens: 100, completion_tokens: 5 },
});

const word = (i: number) => `aa${String(i).padStart(2, "0")}xxxxxx`;
const line = Array.from({ length: 24 }, (_, i) => word(i + 1)).join(" ");
const paragraph = ["" + line + "\n", "bbb", " tail words\n"];
const label = (i: number) => `r${String(i).padStart(2, "0")}`;
const body = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `| ${label(from + i)} | x |\n`).join("");
const table = ["intro\n\n| Name | Notes |\n|---|---|\n", body(1, 8), body(9, 16), body(17, 24), body(25, 28) + "| r29 | widest-cell-here |\n", "af", "ter\n"];
const finalTop = "┌──────┬──────────────────┐";
const finalBottom = "└──────┴──────────────────┘";

const start: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }];
const finish: Spec[] = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];

const hs: H[] = [];
const run = async (parts: string[], gapMs: number, steps: Spec[], width = cols, height = rows) => {
  const h = await createHarness([reply(parts, gapMs)]);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: width, rows: height, timeoutMs: 40000, steps });
  return r;
};
const upto = (r: D, m?: number) => Buffer.from(r.stdout).subarray(0, m ?? Buffer.byteLength(r.stdout)).toString();
const view = (r: D, m?: number, width = cols, height = rows) => screen(upto(r, m), width, height);
const plain = (s: string) => s.replace(/\x1b\[[\d;]*m/g, "");

let P: D;
let T: D;
let G: D;
const heading = ["## What changed\n\n", "| # | T |\n|---|---|\n", "| 1 | one |\n", "| 2 | two |\n| 3 | thr", "ee |\n", "| 4 | four |\n", "\nafter ZZEND\n"];

beforeAll(async () => {
  P = await run(paragraph, 700, [...start, { until: word(24) }, { after: 250 }, { until: "bbb" }, { after: 300 }, { until: "tail words", after: 300 }, ...finish]);
  G = await run(heading, 400, [...start, { until: "ZZEND", after: 600 }, ...finish], 100, 46);
  T = await run(table, 250, [...start, { until: label(16) }, { after: 100 }, { until: "after", after: 800 }, ...finish]);
}, 120000);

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

test("all runs finished all their steps and exited 0", () => {
  expect([P.marks.length, P.exit, T.marks.length, T.exit, G.marks.length, G.exit]).toEqual([3 + 5 + 2, 0, 3 + 3 + 2, 0, 3 + 1 + 2, 0]);
});

test("DL 8: while a table streams under a committed heading, exactly one blank row separates them in every live frame", () => {
  const bounds = [...G.stdout.matchAll(/\x1b\[\?2026l/g)].map((m) => Buffer.byteLength(G.stdout.slice(0, m.index! + m[0].length)));
  let seen = 0;
  for (const b of bounds) {
    const lines = view(G, b, 100, 46).lines;
    const h = lines.indexOf("● What changed");
    if (h < 0 || !/^ {2}(┌|\|)/.test(lines[h + 1] ?? "") && !/^ {2}(┌|\|)/.test(lines[h + 2] ?? "")) continue;
    seen++;
    expect([lines[h + 1], /^ {2}(┌|\|)/.test(lines[h + 2] ?? "")], `at byte ${b}: ${JSON.stringify(lines.slice(h, h + 4))}`).toEqual(["", true]);
  }
  expect(seen).toBeGreaterThan(5);
});

test("path 4: a source line taller than the window is live until the next line has begun, its head rows not yet in scrollback", () => {
  const v = view(P, P.marks[4]);
  const text = v.lines.join("\n");
  expect(text).toContain(word(24));
  expect(text).not.toContain(word(1));
  expect(v.lines.slice(0, v.scrollback).join("\n")).not.toContain("aa0");
});

test("path 4: once the next line has begun the whole first line is committed, each word once and in order", () => {
  const v = view(P, P.marks[6]);
  const words = v.lines.join(" ").match(/aa\d\dxxxxxx/g) ?? [];
  expect(words).toEqual(Array.from({ length: 24 }, (_, i) => word(i + 1)));
  expect(v.lines.some((l) => l.includes("bbb"))).toBe(true);
  for (const l of v.lines) expect(stringWidth(l)).toBeLessThanOrEqual(cols);
});

test("path 4: table rows stay live while the table grows, with no row of it in scrollback", () => {
  const v = view(T, T.marks[3]);
  const visible = v.lines.slice(v.scrollback);
  expect(visible.some((l) => l.includes(label(16)))).toBe(true);
  expect(visible.join("\n")).not.toContain("Name");
  expect(v.lines.slice(0, v.scrollback).join("\n")).not.toMatch(/r\d\d/);
  for (const l of v.lines) expect(stringWidth(l)).toBeLessThanOrEqual(cols);
});

test("path 4: the whole table enters scrollback in one frame, at its final widths", () => {
  const fs = frames(T.stdout).map(plain);
  const at = fs.findIndex((f) => f.includes(finalTop));
  expect(at).toBeGreaterThanOrEqual(0);
  expect(fs[at]).toContain(finalBottom);
  const labels = [...fs[at]!.matchAll(/│ (r\d\d) /g)].map((m) => m[1]);
  expect(labels).toEqual(Array.from({ length: 29 }, (_, i) => label(i + 1)));
});

test("path 4: a 60-row block at 40x12 ends with every row once, in order, none missing or duplicated", () => {
  const v = view(T);
  const t = v.lines.join("\n");
  expect([...t.matchAll(/│ (r\d\d) /g)].map((m) => m[1])).toEqual(Array.from({ length: 29 }, (_, i) => label(i + 1)));
  expect(v.lines.filter((l) => /┌/.test(l)).length).toBe(1);
  expect(v.lines.filter((l) => /└/.test(l)).length).toBe(1);
  expect(v.lines.filter((l) => l.includes("intro")).length).toBe(1);
  expect(v.lines.filter((l) => l.includes("after")).length).toBe(1);
  for (const l of v.lines) expect(stringWidth(l)).toBeLessThanOrEqual(cols);
});

for (const [name, run] of [["paragraph", () => P], ["table", () => T]] as const) {
  test(`${name} run: scrollback at every frame boundary is a prefix of the final scrollback`, () => {
    const r = run();
    const final = view(r);
    const keep = final.lines.slice(0, final.scrollback);
    const bounds = [...r.stdout.matchAll(/\x1b\[\?2026l/g)].map((m) => Buffer.byteLength(r.stdout.slice(0, m.index! + m[0].length)));
    const picked = bounds.filter((_, i) => i % 4 === 0 || i === bounds.length - 1);
    expect(picked.length).toBeGreaterThan(5);
    for (const b of picked) {
      const v = view(r, b);
      const now = v.lines.slice(0, v.scrollback);
      expect(now.length, `at byte ${b}`).toBeLessThanOrEqual(keep.length);
      expect(now, `at byte ${b}`).toEqual(keep.slice(0, now.length));
    }
  });

  test(`${name} run: no frame clears the screen and every frame sits inside sync markers`, () => {
    const r = run();
    expect(r.stdout.includes("\x1b[2J")).toBe(false);
    expect(r.stdout.includes("\x1b[3J")).toBe(false);
    expect((r.stdout.match(/\x1b\[\?2026h/g) ?? []).length).toBe((r.stdout.match(/\x1b\[\?2026l/g) ?? []).length);
  });
}
