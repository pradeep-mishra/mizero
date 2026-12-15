import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Row = { c: string[]; soft: boolean };
type Size = { at: number; cols: number; rows: number };

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "t10");
const model = "anthropic/claude-opus-5.5";
const bin = process.env.MIZERO_BIN!;
const text = Array.from({ length: 30 }, (_, i) => `r${String(i + 1).padStart(2, "0")} ${"x".repeat(71)}\n`).join("");
const cuts = [0, ...Array.from({ length: 9 }, (_, i) => (i + 1) * 3 * 76 + 37), text.length];
const parts = cuts.slice(0, -1).map((c, i) => text.slice(c, cuts[i + 1]));
const frames = parts.map((t) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] })}\n\n`));
const split = frames.slice(0, -1).map((_, i) => frames.slice(0, i + 1).reduce((a, b) => a + b, 0));
const reply = { text: parts, split, gapMs: 300, usage: { prompt_tokens: 3000, completion_tokens: 77 } };
const flips = Array.from({ length: 20 }, (_, i) => ({ after: 100, cols: i % 2 ? 140 : 60 }));
const stepsA = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { after: 100, send: "a1" },
  { after: 50, send: "\x1b\r" },
  { after: 50, send: "a2" },
  { after: 50, send: "\x1b\r" },
  { after: 50, send: "a3" },
  ...flips,
  { after: 150, cols: 20 },
  { after: 150, cols: 300 },
  { after: 150, cols: 100, rows: 5 },
  { until: "out 77", after: 1000 },
  { after: 800 },
  { after: 300, send: "\x03" },
  { after: 300, send: "\x03" },
];
const typed = 7;
const endMark = stepsA.length - 3;

let hA: H;
let A: D;
const B: Record<string, { h: H; r: D }> = {};

const sessions = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id)) : [];
};
const keep = (h: H, out: string) => {
  mkdirSync(out, { recursive: true });
  const dir = sessions(h)[0];
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

const sizes = (r: D, upto: number) => {
  const out: Size[] = [{ at: 0, cols: 100, rows: 30 }];
  stepsA.forEach((s: { cols?: number; rows?: number }, i) => {
    if (i < upto && (s.cols || s.rows)) out.push({ at: r.marks[i], cols: s.cols ?? out.at(-1)!.cols, rows: s.rows ?? out.at(-1)!.rows });
  });
  return out;
};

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

const view = (i?: number) => {
  const end = i === undefined ? Buffer.byteLength(A.stdout) : A.marks[i];
  const v = emulate(A.stdout, end, sizes(A, i ?? stepsA.length));
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v;
};
const narrowedAndShortened = (i?: number) => sizes(A, i ?? stepsA.length).some((size, k, all) => k > 0 && size.cols < all[k - 1].cols && size.rows < all[k - 1].rows);
const narrowed = (i?: number) => sizes(A, i ?? stepsA.length).some((size, k, all) => k > 0 && size.cols < all[k - 1].cols);
const inOrder = (n: number[], i?: number) => n.every((k, j) => j === 0 || k > n[j - 1] || (narrowed(i) && k === n[j - 1]));
const counted = (i?: number) => {
  const v = view(i);
  return narrowedAndShortened(i) ? v.lines.slice(v.top) : v.lines;
};
const isRule = (l: string) => /^─+$/.test(l);
const inputRows = (lines: string[]) => {
  const bottom = lines.length - 2;
  return lines.slice(lines.findLastIndex((l, k) => k < bottom && isRule(l)) + 1, bottom);
};
const isStatus = (l: string) => /^(esc to stop · )?[\d.]+k?\/400k(?: · |$)/.test(l);
const replyNums = (lines: string[]) => lines.flatMap((l) => (/^(?:● |  )?r(\d\d)\b/.exec(l) ? [Number(/r(\d\d)/.exec(l)![1])] : []));
const checked = () => Array.from({ length: endMark - typed + 1 }, (_, k) => typed + k);

beforeAll(async () => {
  hA = await createHarness([reply]);
  A = await drive(hA, { bin: "env", args: ["TERM=xterm-256color", bin], cols: 100, rows: 30, steps: stepsA, timeoutMs: 20000 });
  const runs: [string, string[], { until?: string; send?: string; after?: number }[]][] = [
    ["ctrl-c", ["TERM=xterm-256color", bin], [{ until: "❯ ", after: 300, send: "\x03" }]],
    ["exit", ["TERM=xterm-256color", bin], [{ until: "❯ ", after: 300, send: "/exit" }, { after: 300, send: "\r" }]],
    ["ctrl-c-stty", ["TERM=xterm-256color", `MIZERO_BIN=${bin}`, "bash", "--norc", "--noprofile", "-c", '"$MIZERO_BIN"; stty -a'], [{ until: "❯ ", after: 300, send: "\x03" }]],
    ["exit-stty", ["TERM=xterm-256color", `MIZERO_BIN=${bin}`, "bash", "--norc", "--noprofile", "-c", '"$MIZERO_BIN"; stty -a'], [{ until: "❯ ", after: 300, send: "/exit" }, { after: 300, send: "\r" }]],
  ];
  for (const [name, args, steps] of runs) {
    const h = await createHarness([]);
    B[name] = { h, r: await drive(h, { bin: "env", args, cols: 100, rows: 30, steps, timeoutMs: 8000 }) };
  }
}, 120000);

afterAll(async () => {
  if (hA) keep(hA, join(base, "resize"));
  await hA?.cleanup(join(base, "resize"));
  for (const [name, { h }] of Object.entries(B)) {
    keep(h, join(base, name));
    await h.cleanup(join(base, name));
  }
}, 60000);

test("run A: every step fired", () => {
  expect(A.marks.length).toBe(stepsA.length);
});

test("kit: with no resize the reflowing screen equals screen() on the same recording", () => {
  const trim = (lines: string[]) => {
    const out = [...lines];
    while (out.length && out.at(-1) === "") out.pop();
    return out;
  };
  for (const { r } of Object.values(B)) expect(trim(emulate(r.stdout, Buffer.byteLength(r.stdout), [{ at: 0, cols: 100, rows: 30 }]).lines)).toEqual(trim(screen(r.stdout, 100, 30).lines));
  const pre = A.marks[typed];
  expect(trim(emulate(A.stdout, pre, [{ at: 0, cols: 100, rows: 30 }]).lines)).toEqual(trim(screen(Buffer.from(A.stdout).subarray(0, pre).toString(), 100, 30).lines));
});

test("path 11: at every mark the rebuilt screen has no line wider than the window", () => {
  for (const i of [...A.marks.keys(), undefined]) {
    const v = view(i);
    for (const l of v.lines) expect(stringWidth(l), `mark ${i} cols ${v.cols}: ${l}`).toBeLessThanOrEqual(v.cols);
  }
});

test("path 11 / DL 20, 21: at every mark after typing the status line appears exactly once and last, with a rule above it", () => {
  for (const i of checked()) {
    const v = view(i);
    expect(counted(i).filter(isStatus).length, `mark ${i} cols ${v.cols}: ${JSON.stringify(v.lines)}`).toBe(1);
    expect(isStatus(v.lines.at(-1)!), `mark ${i}`).toBe(true);
    expect(isRule(v.lines.at(-2)!), `mark ${i}`).toBe(true);
  }
});

test("path 11 / DL 20: at every mark after typing the input '❯ a1', '  a2', '  a3' appears exactly once between the rules, scrolling inside the strip at 5 rows", () => {
  for (const i of checked()) {
    const v = view(i);
    const rowsNow = v.rows >= 6 ? ["❯ a1", "  a2", "  a3"] : ["  a2", "  a3"];
    expect(inputRows(v.lines), `mark ${i} cols ${v.cols} rows ${v.rows}: ${JSON.stringify(v.lines.slice(-6))}`).toEqual(rowsNow);
    expect(counted(i).filter((l) => l.startsWith("❯ a1")).length, `mark ${i} cols ${v.cols}`).toBe(v.rows >= 6 ? 1 : 0);
    expect(v.lines.filter((l) => l === "❯ go").length, `mark ${i}`).toBe(1);
  }
});

test("path 11 / break-it 20 resizes: reply lines, committed or live, appear once each and in order at every mark", () => {
  for (const i of checked()) {
    const v = view(i);
    const n = replyNums(v.lines);
    expect(inOrder(n, i), `mark ${i} cols ${v.cols}: ${JSON.stringify(n)}`).toBe(true);
  }
});

test("path 11: at the end every reply line r01..r30 is on screen once in order, above the status line", () => {
  const v = view(endMark);
  const nums = replyNums(v.lines);
  expect(inOrder(nums)).toBe(true);
  expect(nums.filter((k, j) => k !== nums[j - 1])).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  const last = v.lines.findLastIndex((l) => l.startsWith("r30"));
  expect(v.lines.findLastIndex(isStatus)).toBeGreaterThan(last);
});

test("break-it 5 rows: at 100x5 the strip is rule, 2 input rows, rule, status, the last 5 rows, once in the window", () => {
  for (const i of [endMark, endMark + 1]) {
    const v = view(i);
    expect(v.rows).toBe(5);
    const strip = v.lines.slice(-5);
    expect(strip.map((l, k) => (k === 0 || k === 3 ? isRule(l) : k === 4 ? isStatus(l) : l)), `mark ${i}: ${JSON.stringify(strip)}`).toEqual([true, "  a2", "  a3", true, true]);
    expect(v.lines.slice(v.top).filter(isStatus).length).toBe(1);
  }
});

test("run A: after resizing, Ctrl+C clears and Ctrl+C exits 0 restored with no live region left", () => {
  const v = view();
  const visible = v.lines.slice(v.top);
  expect({ exit: A.exit, icanon: A.icanon, echo: A.echo, status: visible.some(isStatus), input: visible.some((l) => l === "❯" || l.startsWith("❯ a1")) }).toEqual({
    exit: 0,
    icanon: true,
    echo: true,
    status: false,
    input: false,
  });
});

for (const name of ["ctrl-c", "exit"]) {
  test(`path 10 run B ${name}: exit 0, icanon and echo on, cursor shown, bracketed paste off in the final bytes`, () => {
    const r = B[name].r;
    const v = screen(r.stdout, 100, 30);
    expect({ exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible }).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true });
    expect(r.stdout.lastIndexOf("\x1b[?2004h")).toBeGreaterThanOrEqual(0);
    expect(r.stdout.lastIndexOf("\x1b[?2004l")).toBeGreaterThan(r.stdout.lastIndexOf("\x1b[?2004h"));
    expect(B[name].h.server.requests.length).toBe(0);
  });
}

for (const name of ["ctrl-c-stty", "exit-stty"]) {
  test(`path 10 run B ${name}: stty -a after mizero exits in the same pty shows icanon and echo, not -icanon or -echo`, () => {
    const r = B[name].r;
    const words = r.stdout.replace(/\x1b\[[?>\d;]*[A-Za-z]/g, " ").split(/\s+/);
    expect(r.exit).toBe(0);
    expect(words.includes("icanon") && words.includes("echo")).toBe(true);
    expect(words.includes("-icanon") || words.includes("-echo")).toBe(false);
  });
}
