import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Cell = { t: string; s: string };

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "error");
const auth401: Step = { status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}' };
const steps = [{ until: "❯ ", send: "hi" }, { after: 300, send: "\r" }, { until: "error:", after: 600 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }];

const hs: H[] = [];
const go = async (cols: number, rows: number, pre: string[] = []) => {
  const h = await createHarness([auth401]);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: [...pre, "TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, timeoutMs: 30000, steps });
  return { h, r, cols, rows };
};

let wide: Awaited<ReturnType<typeof go>>;
let narrow: Awaited<ReturnType<typeof go>>;
let plain: Awaited<ReturnType<typeof go>>;
let headless = "";

beforeAll(async () => {
  [wide, narrow, plain] = await Promise.all([go(100, 46), go(40, 20), go(100, 46, ["NO_COLOR=1"])]);
  const hh = await createHarness([auth401]);
  hs.push(hh);
  headless = ((await hh.run(["-p", "hi"], { timeoutMs: 15000 })).stderr.split("\n").filter((l) => l.trim()).at(-1) ?? "").trim();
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

const styled = (bytes: string, cols: number, rows: number) => {
  const buf: Cell[][] = [[]];
  let top = 0;
  let y = 0;
  let x = 0;
  let on = new Set<number>();
  const down = () => {
    y++;
    buf[y] ??= [];
    if (y - top >= rows) top++;
  };
  const sgr = (params: string) => {
    for (const code of (params || "0").split(";").map(Number)) {
      if (code === 0) on = new Set();
      else if (code === 22) (on.delete(1), on.delete(2));
      else if (code === 23) on.delete(3);
      else if (code === 24) on.delete(4);
      else if (code === 39) on = new Set([...on].filter((c) => !((c >= 30 && c <= 37) || (c >= 90 && c <= 97))));
      else if (code === 49) on = new Set([...on].filter((c) => !((c >= 40 && c <= 47) || (c >= 100 && c <= 107))));
      else on.add(code);
    }
  };
  for (const [t, params = "", cmd] of bytes.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])|[\s\S]/gu)) {
    const n = Number(params) || 1;
    if (cmd && !["m", "h", "l"].includes(cmd)) x = Math.min(x, cols - 1);
    if (cmd === "m" && !params.startsWith(">")) sgr(params);
    else if (cmd === "A") y = Math.max(top, y - n);
    else if (cmd === "B") for (let i = 0; i < n && y < top + rows - 1; i++) down();
    else if (cmd === "C") x = Math.min(cols - 1, x + n);
    else if (cmd === "D") x = Math.max(0, x - n);
    else if (cmd === "G") x = Math.min(cols - 1, n - 1);
    else if (cmd === "K") buf[y]!.length = params === "2" ? 0 : Math.min(x, buf[y]!.length);
    else if (cmd === "J") {
      buf[y]!.length = Math.min(x, buf[y]!.length);
      buf.length = y + 1;
    } else if (cmd === "L") {
      for (let i = 0; i < n; i++) buf.splice(y, 0, []);
      if (buf.length > top + rows) buf.length = top + rows;
    } else if (cmd === "M") {
      buf.splice(y, n);
      buf[y] ??= [];
    } else if (cmd) continue;
    else if (t === "\r") x = 0;
    else if (t === "\n") down();
    else if (t === "\b") x = Math.max(0, x - 1);
    else {
      const w = stringWidth(t);
      if (!w) continue;
      if (x + w > cols) {
        x = 0;
        down();
      }
      buf[y]![x] = { t, s: [...on].sort((a, b) => a - b).join(",") };
      if (w === 2) buf[y]![x + 1] = { t: "", s: "" };
      x += w;
    }
  }
  return buf.map((row) => Array.from(row, (c) => c ?? { t: " ", s: "" }));
};

const shown = (c: typeof wide) => {
  const bytes = Buffer.from(c.r.stdout).subarray(0, c.r.marks[2]).toString();
  const cells = styled(bytes, c.cols, c.rows);
  const lines = cells.map((row) => row.map((x) => x.t).join("").trimEnd());
  while (lines.length && lines.at(-1) === "") lines.pop();
  const n = lines.length;
  const i = lines.findIndex((l) => l.startsWith("● error:"));
  const end = i < 0 ? -1 : lines.findIndex((l, k) => k > i && l === "");
  return { cells, lines, n, i, end, block: i < 0 ? [] : lines.slice(i, end), gap: end < 0 ? [] : lines.slice(end, n - 4), bytes };
};
const sentence = (block: string[]) => block.map((l, k) => (k === 0 ? l.slice(2) : l.trim())).join(" ").replace(/\s+/g, " ");

test("all runs finished their steps and exited 0", () => {
  expect([wide, narrow, plain].map((c) => [c.r.marks.length, c.r.exit])).toEqual([[5, 0], [5, 0], [5, 0]]);
});

test("path 10: a 401 commits a block that starts '● error: ' at column 0, with a blank row above it, then only blank rows, then the idle strip", () => {
  const v = shown(wide);
  expect(v.i).toBeGreaterThan(0);
  expect(v.lines[v.i - 1]).toBe("");
  expect(v.end).toBeGreaterThan(v.i);
  expect(v.gap.every((l) => l === "")).toBe(true);
  expect(v.gap.length).toBeGreaterThanOrEqual(1);
  expect(/^─+$/.test(v.lines[v.n - 4]!)).toBe(true);
  expect(v.lines[v.n - 3]).toBe("❯");
  expect(v.block.length).toBeGreaterThan(0);
  for (const l of v.block.slice(1)) expect(/^ {2}\S/.test(l), l).toBe(true);
  for (const l of v.lines) expect(stringWidth(l)).toBeLessThanOrEqual(100);
});

test("path 10: the ● is red and bold, 'error:' is bold red, and the message names the key setting to check", () => {
  const v = shown(wide);
  const row = v.cells[v.i]!;
  expect(row[0]!.t).toBe("●");
  expect(row[0]!.s).toBe("1,31");
  const at = v.lines[v.i]!.indexOf("error:");
  expect([...new Set(row.slice(at, at + 6).map((c) => c.s))]).toEqual(["1,31"]);
  expect(sentence(v.block)).toMatch(/MIZERO_API_KEY|apiKey/);
});

test("path 10: the block text is the headless message, with no stack frame and no key", () => {
  const v = shown(wide);
  expect(headless.startsWith("error: ")).toBe(true);
  expect(sentence(v.block)).toBe(headless.replace(/\s+/g, " "));
  expect(wide.r.stdout.includes("    at ")).toBe(false);
  expect(wide.r.stdout.includes(wide.h.canary)).toBe(false);
});

test("path 10: at 40 columns the message wraps at column 2, every row within 40, the first row still '● error: '", () => {
  const v = shown(narrow);
  expect(v.block.length).toBeGreaterThan(2);
  expect(v.block[0]!.startsWith("● error: ")).toBe(true);
  for (const l of v.block.slice(1)) expect(/^ {2}\S/.test(l), l).toBe(true);
  for (const l of v.lines) expect(stringWidth(l)).toBeLessThanOrEqual(40);
  expect(sentence(v.block)).toBe(headless.replace(/\s+/g, " "));
  expect(v.lines[v.i - 1]).toBe("");
  expect(v.gap.every((l) => l === "")).toBe(true);
  expect(v.gap.length).toBeGreaterThanOrEqual(1);
});

test("path 10: under NO_COLOR=1 the row reads '● error: …' and the run holds no SGR code", () => {
  const v = shown(plain);
  expect(v.i).toBeGreaterThan(0);
  expect(v.lines[v.i]!.startsWith("● error: ")).toBe(true);
  expect(sentence(v.block)).toBe(headless.replace(/\s+/g, " "));
  expect(/\x1b\[[\d;]*m/.test(plain.r.stdout)).toBe(false);
});
