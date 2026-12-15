import { spawnSync } from "node:child_process";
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
type Spec = { until?: string; after?: number; send?: string; cols?: number; rows?: number };

const base = join(".ril", "evidence", "S9", process.env.EVIDENCE_VERSION ?? "local", "t1", "running");
const stopped = "  stopped by esc, the reply above is incomplete";
const start: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }];
const finish: Spec[] = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const id = String(100000000 + Math.floor(Math.random() * 899999999));
const short = `sleep 1.${id}`;
const long = `sleep 1.${id} # ${"x".repeat(300)}`;
const call = (command: string): Step => ({ toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command, description: "Wait a while" }) }] });
const running = /^ {2}[⠀-⣿] running sleep 1\.\d+/u;

const hs: H[] = [];
const go = async (command: string, steps: Spec[], width = 100) => {
  const h = await createHarness([call(command), { text: "zzend" }]);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: width, rows: 46, timeoutMs: 30000, steps });
  return { h, r, steps };
};

let plainRun: Awaited<ReturnType<typeof go>>;
let longRun: Awaited<ReturnType<typeof go>>;
let resized: Awaited<ReturnType<typeof go>>;
let partial: Awaited<ReturnType<typeof go>>;
let partialLeft: number | null = null;
let aborted: Awaited<ReturnType<typeof go>>;
let leftover: number | null = null;

beforeAll(async () => {
  const during = [{ until: "running sleep" }, { after: 200 }, { until: "zzend", after: 300 }];
  plainRun = await go(short, [...start, ...during, ...finish]);
  longRun = await go(long, [...start, ...during, ...finish]);
  resized = await go(long, [...start, { until: "running sleep" }, { after: 200, cols: 40 }, { after: 300 }, { until: "zzend", after: 300 }, ...finish]);
  const h5 = await createHarness([{ toolCalls: ["sleep 5." + id, "cat a", "cat b"].map((command, i) => ({ id: `call_${i}`, name: "bash", arguments: JSON.stringify({ command, description: "Step" }) })) }]);
  hs.push(h5);
  const steps5 = [...start, { until: "running sleep 5" }, { after: 400, send: "\x1b" }, { after: 1200 }, ...finish];
  const r5 = await drive(h5, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: 100, rows: 46, timeoutMs: 30000, steps: steps5 });
  partial = { h: h5, r: r5, steps: steps5 };
  partialLeft = spawnSync("pgrep", ["-f", "sleep 5." + id]).status;
  const slow: Step = {};
  const h = await createHarness([slow, { text: "zzend" }]);
  hs.push(h);
  Object.assign(slow, call(h.marker));
  const steps = [...start, { until: "running sleep" }, { after: 400, send: "\x1b" }, { after: 1200 }, ...finish];
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: 100, rows: 46, timeoutMs: 30000, steps });
  aborted = { h, r, steps };
  leftover = spawnSync("pgrep", ["-f", h.marker]).status;
}, 120000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) {
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((name) => join(root, name))[0] : undefined;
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
  let on = new Set<string>();
  const down = () => {
    y++;
    buf[y] ??= [];
    if (y - top >= rows) top++;
  };
  for (const [t, params = "", cmd] of bytes.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])|[\s\S]/gu)) {
    const n = Number(params) || 1;
    const xe = Math.min(x, cols - 1);
    if (cmd === "m" && !params.startsWith(">")) {
      for (const c of params === "" ? ["0"] : params.split(";")) {
        if (c === "0") on = new Set();
        else if (c === "22") (on.delete("1"), on.delete("2"));
        else if (c === "39") on = new Set([...on].filter((k) => !/^(3|9)\d$/.test(k)));
        else if (c === "49") on = new Set([...on].filter((k) => !/^10\d$/.test(k)));
        else on.add(c);
      }
    } else if (cmd === "A") y = Math.max(top, y - n);
    else if (cmd === "B") for (let i = 0; i < n && y < top + rows - 1; i++) down();
    else if (cmd === "C") x = Math.min(cols - 1, x + n);
    else if (cmd === "D") x = Math.max(0, xe - n);
    else if (cmd === "G") x = Math.min(cols - 1, n - 1);
    else if (cmd === "K") buf[y]!.length = params === "2" ? 0 : Math.min(xe, buf[y]!.length);
    else if (cmd === "L") {
      buf.splice(y, 0, ...Array.from({ length: n }, () => []));
      buf.length = Math.min(buf.length, top + rows);
    } else if (cmd === "M") buf.splice(y, n);
    else if (cmd === "J") {
      buf[y]!.length = Math.min(xe, buf[y]!.length);
      buf.length = y + 1;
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
      buf[y]![x] = { t, s: [...on].sort().join(";") };
      if (w === 2) buf[y]![x + 1] = { t: "", s: "" };
      x += w;
    }
  }
  return buf.map((row) => Array.from(row, (c) => c ?? { t: " ", s: "" }));
};

const text = (row: Cell[]) => row.map((c) => c.t).join("").trimEnd();
const upto = (c: { r: D }, mark?: number) => Buffer.from(c.r.stdout).subarray(0, mark === undefined ? undefined : c.r.marks[mark]).toString();
const at = (c: { r: D }, mark?: number) => {
  const cells = styled(upto(c, mark), 100, 46);
  while (cells.length && !text(cells.at(-1)!)) cells.pop();
  return cells;
};
const spinners = (ls: string[]) => ls.filter((l) => /^ *[⠀-⣿]( |$)/u.test(l)).length;

const expectRunning = (c: typeof plainRun, want: RegExp) => {
  const cells = at(c, 4);
  const ls = cells.map(text);
  const n = ls.length;
  expect(ls[n - 5], JSON.stringify(ls.slice(-8))).toMatch(want);
  expect(ls[n - 6]).toBe("");
  expect(ls[n - 5]).toBe(ls[n - 5]!.toLowerCase());
  expect(ls.filter((l) => l.includes("running")).length).toBe(1);
  expect(spinners(ls)).toBe(1);
  expect(stringWidth(ls[n - 5]!)).toBeLessThanOrEqual(100);
  for (const cell of cells[n - 5]!.filter((x) => x.t.trim())) {
    expect(cell.s.split(";")).toContain("2");
    expect(cell.s.split(";")).not.toContain("1");
  }
  expect(/^─+$/.test(ls[n - 4]!) && ls[n - 3]!.startsWith("❯") && /^─+$/.test(ls[n - 2]!)).toBe(true);
  return ls[n - 5]!;
};

test("every run finished its steps and exited 0", () => {
  for (const c of [plainRun, longRun, resized, aborted]) expect([c.r.marks.length, c.r.exit]).toEqual([c.steps.length, 0]);
});

test("path 4: while sleep runs, the row above the strip after a blank row is dim '⠋ running sleep 1.<marker>' lowercase, one row, the only spinner", () => {
  expect(expectRunning(plainRun, new RegExp(`^ {2}[⠀-⣿] running ${short.replace(".", "\\.")}$`, "u"))).toMatch(/^ {2}[⠀-⣿] running sleep 1\.\d{9}$/u);
  expect(plainRun.r.stdout).toContain("⠋ running");
});

test("path 4: a 300-character command is cut with '…' to the window", () => {
  const row = expectRunning(longRun, running);
  expect(row.endsWith("…")).toBe(true);
  expect(stringWidth(row)).toBeGreaterThanOrEqual(90);
  expect(row).not.toContain("x".repeat(250));
});

test("break-it: a resize to 40 columns while the running line shows keeps one row at most 40 wide, cut with '…'", () => {
  const from = resized.r.marks[4]!;
  const after = Buffer.from(resized.r.stdout).subarray(from, resized.r.marks[5]).toString();
  const withRunning = after.split(/\x1b\[\?2026[hl]/).filter((f) => f.includes("running"));
  expect(withRunning.length).toBeGreaterThan(0);
  for (const f of withRunning) {
    const rowsFound = f.replace(/\x1b\[[?>\d;]*[A-Za-z]/g, "").split(/\r?\n/).filter((l) => l.includes("running"));
    expect(rowsFound.length).toBe(1);
    expect(stringWidth(rowsFound[0]!)).toBeLessThanOrEqual(40);
    expect(rowsFound[0]!.trimEnd().endsWith("…")).toBe(true);
  }
});

test("path 4: when the run ends the running row becomes the summary and no spinner or 'running' row is left", () => {
  const ls = at(plainRun).map(text);
  expect(ls.filter((l) => /^  (Read|Ran|Searched) /.test(l))).toEqual(["  Ran 1 shell command"]);
  expect(ls.some((l) => l.includes("running"))).toBe(false);
  expect(spinners(ls)).toBe(0);
  expect(spawnSync("pgrep", ["-f", `sleep 1.${id}`]).status).toBe(1);
});

test("path 8: Esc mid-run commits the summary of the calls so far, then the stopped line, then idle, and nothing is left running", () => {
  const ls = at(aborted, 5).map(text);
  const summary = ls.indexOf("  Ran 1 shell command");
  const line = ls.indexOf(stopped);
  expect(summary, JSON.stringify(ls.slice(-12))).toBeGreaterThan(0);
  expect(line).toBeGreaterThan(summary);
  expect(line - summary).toBeLessThanOrEqual(2);
  expect(ls.slice(summary + 1, line).every((l) => l === "")).toBe(true);
  const n = ls.length;
  expect(/^─+$/.test(ls[n - 4]!) && ls[n - 3] === "❯" && /^─+$/.test(ls[n - 2]!) && !ls[n - 1]!.includes("esc to stop")).toBe(true);
  expect(ls.some((l) => l.includes("running"))).toBe(false);
  expect(spinners(ls)).toBe(0);
  expect(leftover).toBe(1);
});

test("path 8: Esc during the first of three calls counts only the call that started: '  Ran 1 shell command', then the stopped line", () => {
  expect([partial.r.marks.length, partial.r.exit]).toEqual([partial.steps.length, 0]);
  const ls = at(partial, 5).map(text);
  const summary = ls.findIndex((l) => /^  (Read|Ran|Searched) /.test(l));
  expect(ls.filter((l) => /^  (Read|Ran|Searched) /.test(l)), JSON.stringify(ls.slice(-12))).toEqual(["  Ran 1 shell command"]);
  const line = ls.indexOf(stopped);
  expect(line).toBeGreaterThan(summary);
  expect(line - summary).toBeLessThanOrEqual(2);
  expect(partialLeft).toBe(1);
});
