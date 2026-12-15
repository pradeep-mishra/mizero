import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Size = { at: number; cols: number; rows: number };
type Row = { c: string[]; soft: boolean };
type Spec = { until?: string; after?: number; send?: string; cols?: number; rows?: number };

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "table");
const bin = process.env.MIZERO_BIN!;
const term = ["TERM=xterm-256color", bin];
const frameBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const split = (parts: string[]) => parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).reduce((sum, c) => sum + frameBytes(c), 0));
const reply = (parts: string[]): Step => ({ text: parts, split: split(parts), gapMs: 100, usage: { prompt_tokens: 100, completion_tokens: 5 } });

const longCell = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
const scripted = `Intro line.\n\n| Name | Role | Notes |\n|---|---|---|\n| ada | dev | ${longCell} |\n| bob | ops | short |\n\nAfter ZZEND\n`;
const only = "| h1 | h2 |\n|---|---|\n| a | b |\n";
const cuts = (text: string) => [0, 9, 25, 41, 60, 83, 110, 140, 170].map((n, i, all) => text.slice(n, all[i + 1] ?? text.length)).filter(Boolean);

const hs: H[] = [];
const start: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }];
const finish: Spec[] = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];

const go = async (parts: string[], cols: number, rows: number, steps: Spec[]) => {
  const h = await createHarness([reply(parts)]);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: term, cols, rows, timeoutMs: 40000, steps });
  const sz: Size[] = [{ at: 0, cols, rows }];
  steps.forEach((s, i) => {
    if (s.cols || s.rows) sz.push({ at: r.marks[i]!, cols: s.cols ?? sz.at(-1)!.cols, rows: s.rows ?? sz.at(-1)!.rows });
  });
  return { r, h, sz };
};

let whole: Awaited<ReturnType<typeof go>>;
let tableOnly: Awaited<ReturnType<typeof go>>;
let narrow: Awaited<ReturnType<typeof go>>;
let resized: Awaited<ReturnType<typeof go>>;

beforeAll(async () => {
  const steps: Spec[] = [...start, { until: "ZZEND", after: 300 }, ...finish];
  whole = await go([scripted], 100, 46, steps);
  tableOnly = await go([only], 100, 46, [...start, { after: 1500 }, ...finish]);
  narrow = await go(cuts(scripted), 40, 12, [...start, { until: "ZZEND", after: 600 }, { after: 300 }, ...finish]);
  resized = await go(cuts(scripted), 100, 46, [...start, { until: "Name", after: 50 }, { after: 100, cols: 60 }, { until: "ZZEND", after: 600 }, { after: 300 }, ...finish]);
}, 240000);

afterAll(async () => {
  for (const [i, c] of [whole, tableOnly, narrow, resized].entries()) {
    if (!c) continue;
    const root = join(c.h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    if (dir) {
      mkdirSync(join(base, String(i)), { recursive: true });
      for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, String(i), f));
    }
    await c.h.cleanup(join(base, String(i)));
  }
}, 60000);

function emulate(raw: string, end: number, sz: Size[]) {
  let cols = sz[0].cols;
  let rows = sz[0].rows;
  let buf: Row[] = [{ c: [], soft: false }];
  let top = 0;
  let y = 0;
  let x = 0;
  let next = 1;
  let off = 0;
  const down = (soft: boolean) => {
    y++;
    buf[y] ??= { c: [], soft: false };
    if (soft) buf[y].soft = true;
    if (y - top >= rows) top++;
  };
  const reflow = (nc: number, nr: number) => {
    const lines: { cells: (string | undefined)[]; n: number; cur?: number }[] = [];
    buf.forEach((r, i) => {
      if (!r.soft || !lines.length) lines.push({ cells: [], n: 0 });
      const L = lines.at(-1)!;
      L.cells.length = L.n * cols;
      if (i === y) L.cur = L.n * cols + x;
      L.cells.push(...Array.from({ length: r.c.length }, (_, j) => r.c[j]));
      L.n++;
    });
    const nb: Row[] = [];
    let ny = 0;
    let nx = 0;
    for (const L of lines) {
      while (L.cells.length > (L.cur ?? 0) && [undefined, " "].includes(L.cells.at(-1))) L.cells.pop();
      while (L.cur !== undefined && L.cells.length < L.cur) L.cells.push(" ");
      nb.push({ c: [], soft: false });
      L.cells.forEach((c, j) => {
        if (c === "") return;
        const w = stringWidth(c ?? " ") || 1;
        if (nb.at(-1)!.c.length + w > nc) nb.push({ c: [], soft: true });
        if (j === L.cur) [ny, nx] = [nb.length - 1, nb.at(-1)!.c.length];
        nb.at(-1)!.c.push(c ?? " ");
        if (w === 2) nb.at(-1)!.c.push("");
      });
      if (L.cur !== undefined && L.cur >= L.cells.length) [ny, nx] = [nb.length - 1, nb.at(-1)!.c.length];
    }
    buf = nb;
    y = ny;
    x = Math.min(nx, nc);
    cols = nc;
    rows = nr;
    top = Math.max(0, Math.min(y, buf.length - rows));
  };
  for (const [t, params = "", cmd] of raw.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])|[\s\S]/gu)) {
    while (next < sz.length && sz[next].at <= off) {
      reflow(sz[next].cols, sz[next].rows);
      next++;
    }
    if (off >= end) break;
    off += Buffer.byteLength(t);
    const n = Number(params) || 1;
    if (cmd && !["m", "h", "l"].includes(cmd)) x = Math.min(x, cols - 1);
    if (cmd === "A") y = Math.max(top, y - n);
    else if (cmd === "B") for (let i = 0; i < n && y < top + rows - 1; i++) down(false);
    else if (cmd === "C") x = Math.min(cols - 1, x + n);
    else if (cmd === "D") x = Math.max(0, x - n);
    else if (cmd === "G") x = Math.min(cols - 1, n - 1);
    else if (cmd === "K") buf[y].c.length = params === "2" ? 0 : Math.min(x, buf[y].c.length);
    else if (cmd === "J") {
      buf[y].c.length = Math.min(x, buf[y].c.length);
      buf.length = y + 1;
    } else if (cmd === "L") {
      for (let i = 0; i < n; i++) buf.splice(y, 0, { c: [], soft: false });
      if (buf.length > top + rows) buf.length = top + rows;
    } else if (cmd === "M") {
      buf.splice(y, n);
      buf[y] ??= { c: [], soft: false };
    } else if (cmd) continue;
    else if (t === "\r") x = 0;
    else if (t === "\n") down(false);
    else if (t === "\b") x = Math.max(0, x - 1);
    else {
      const w = stringWidth(t);
      if (!w) continue;
      if (x + w > cols) {
        x = 0;
        down(true);
      }
      buf[y].c[x] = t;
      if (w === 2) buf[y].c[x + 1] = "";
      x += w;
    }
  }
  for (; next < sz.length; next++) reflow(sz[next].cols, sz[next].rows);
  return { lines: buf.map((r) => Array.from(r.c, (c) => c ?? " ").join("").trimEnd()), cols, rows, top };
}


const linesOf = (c: typeof whole) => emulate(c.r.stdout, Buffer.byteLength(c.r.stdout), c.sz).lines.filter((l) => l !== "");
const tableOf = (lines: string[]) => {
  const a = lines.findIndex((l) => /^(● |  )┌/.test(l));
  const b = lines.findIndex((l, i) => i >= a && /^ {2}└/.test(l));
  return a >= 0 && b >= a ? lines.slice(a, b + 1) : [];
};
const cellsIn = (row: string) => row.split("│").slice(1, -1);

test("every run finished all its steps and exited 0 restored", () => {
  for (const c of [whole, tableOnly, narrow, resized]) expect({ exit: c.r.exit, icanon: c.r.icanon, echo: c.r.echo }).toEqual({ exit: 0, icanon: true, echo: true });
  expect(whole.r.marks.length).toBe(6);
});

test("path 3: the scripted table has box borders, a rule between rows, a centred bold header, a wrapped long cell, every row at most 100", () => {
  const lines = linesOf(whole);
  const t = tableOf(lines);
  expect(t.length, lines.join("\n")).toBeGreaterThan(8);
  for (const row of t) expect(stringWidth(row), row).toBeLessThanOrEqual(100);
  expect(new Set(t.map((r) => stringWidth(r))).size).toBe(1);
  expect(t.filter((r) => /^ {2}├/.test(r)).length).toBe(2);
  expect(t.every((r) => /[┐│┤┘]$/.test(r))).toBe(true);
  const header = cellsIn(t[1]!);
  expect(header.map((c) => c.trim())).toEqual(["Name", "Role", "Notes"]);
  for (const c of header) {
    const left = c.length - c.trimStart().length - 1;
    const right = c.length - c.trimEnd().length - 1;
    expect(Math.abs(left - right), JSON.stringify(c)).toBeLessThanOrEqual(1);
    const slack = c.length - 2 - c.trim().length;
    if (slack >= 2) expect(left, JSON.stringify(c)).toBeGreaterThan(0);
  }
  const body = t.filter((r) => r.startsWith("  │")).slice(1);
  const ada = body.findIndex((r) => r.includes("ada"));
  expect(body.slice(ada, ada + 4).filter((r) => /word\d+/.test(r)).length).toBeGreaterThan(2);
  const words = body.join(" ").match(/word\d+/g) ?? [];
  expect(words).toEqual(Array.from({ length: 30 }, (_, i) => `word${i}`));
});

test("path 3: the header is bold, the borders dim and the body plain in the raw bytes", () => {
  const raw = whole.r.stdout;
  expect(/\x1b\[1m[^\x1b]*Name/.test(raw)).toBe(true);
  expect(/\x1b\[2m[^\x1b]*┌/.test(raw)).toBe(true);
  expect(/\x1b\[1m[^\x1b]*ada/.test(raw)).toBe(false);
});

test("the block after the table is one blank row below the table and the intro one blank row above", () => {
  const all = emulate(whole.r.stdout, Buffer.byteLength(whole.r.stdout), whole.sz).lines;
  const a = all.findIndex((l) => /┌/.test(l));
  const b = all.findIndex((l) => /^ {2}└/.test(l));
  expect(all[a - 1]).toBe("");
  expect(all[a - 2]).toContain("Intro line.");
  expect(all[b + 1]).toBe("");
  expect(all[b + 2]).toContain("After ZZEND");
});

test("break-it: a reply that is only a table commits the whole table and nothing else, with no crash", () => {
  const lines = linesOf(tableOnly);
  const at = lines.findIndex((l) => /^(● |  )┌/.test(l));
  expect(at).toBeGreaterThan(0);
  const after = lines.slice(at);
  const stop = after.findIndex((l) => /^─+$/.test(l));
  const block = after.slice(0, stop < 0 ? after.length : stop);
  expect(block.map((l) => l.slice(2))).toEqual(["┌────┬────┐", "│ h1 │ h2 │", "├────┼────┤", "│ a  │ b  │", "└────┴────┘"]);
  expect(lines[at - 1]).toBe("❯ go");
  expect(tableOnly.h.server.requests.length).toBe(1);
});

test("path 3: at 40x12 the same table fits 40 columns and every row keeps its borders", () => {
  const lines = linesOf(narrow);
  const t = tableOf(lines);
  expect(t.length, lines.join("\n")).toBeGreaterThan(8);
  expect(Math.max(...t.map((r) => stringWidth(r)))).toBe(40);
  expect(new Set(t.map((r) => stringWidth(r))).size).toBe(1);
  expect(t.every((r) => /[┐│┤┘]$/.test(r))).toBe(true);
  const words = t.filter((r) => r.startsWith("  │")).join(" ").match(/word\d+/g) ?? [];
  expect(words).toEqual(Array.from({ length: 30 }, (_, i) => `word${i}`));
  expect(lines.some((l) => l.includes("After ZZEND"))).toBe(true);
});

test("path 11: resizing 100 to 60 during the table block, the table and the next block fit 60", () => {
  const lines = linesOf(resized);
  const t = tableOf(lines);
  expect(t.length, lines.join("\n")).toBeGreaterThan(8);
  expect(Math.max(...t.map((r) => stringWidth(r)))).toBe(60);
  expect(new Set(t.map((r) => stringWidth(r))).size).toBe(1);
  expect(t.every((r) => /[┐│┤┘]$/.test(r))).toBe(true);
  const at = lines.findIndex((l) => l.includes("After ZZEND"));
  expect(at).toBeGreaterThan(0);
  for (const l of lines.slice(at)) expect(stringWidth(l), l).toBeLessThanOrEqual(60);
  expect(lines.filter((l) => /┌/.test(l)).length).toBe(1);
  expect(lines.filter((l) => l.includes("Intro line.")).length).toBe(1);
});
