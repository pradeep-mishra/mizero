import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "t3");
const cols = 100;
const rows = 30;
const steps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "$ sleep" },
  { after: 300 },
  { until: "done" },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];

let h: H;
let r: D;
let leftover: number | null = null;

const call = (id: string, args: object): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify(args) }] });

beforeAll(async () => {
  const slow: Step = {};
  h = await createHarness([
    call("call_1", { command: "seq 1 20", description: "Count to twenty" }),
    call("call_2", { command: "true", description: "Do nothing" }),
    slow,
    { text: "done" },
  ]);
  Object.assign(slow, call("call_3", { command: h.marker, description: "Wait a while", timeout_s: 1 }));
  r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, steps, timeoutMs: 20000 });
  leftover = spawnSync("pgrep", ["-f", h.marker]).status;
}, 60000);

afterAll(async () => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  if (dir) {
    mkdirSync(base, { recursive: true });
    for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, f));
  }
  await h?.cleanup(base);
}, 30000);

const upto = (m?: number) => {
  const b = Buffer.from(r.stdout);
  return b.subarray(0, m ?? b.length).toString();
};

const styled = (bytes: string) => {
  const buf: { t: string; s: string }[][] = [[]];
  let top = 0;
  let y = 0;
  let x = 0;
  let on = new Set<string>();
  const down = () => {
    y++;
    buf[y] ??= [];
    if (y - top >= rows) top++;
  };
  for (const [t, params = "", cmd] of bytes.matchAll(/\x1b\[([?\d;]*)([A-Za-z])|[\s\S]/gu)) {
    const n = Number(params) || 1;
    if (cmd === "m") {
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
    else if (cmd === "D") x = Math.max(0, x - n);
    else if (cmd === "G") x = Math.min(cols - 1, n - 1);
    else if (cmd === "K") buf[y].length = params === "2" ? 0 : Math.min(x, buf[y].length);
    else if (cmd === "J") {
      buf[y].length = Math.min(x, buf[y].length);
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
      buf[y][x] = { t, s: [...on].sort().join(";") };
      if (w === 2) buf[y][x + 1] = { t: "", s: "" };
      x += w;
    }
  }
  return buf.map((row) => Array.from(row, (c) => c ?? { t: " ", s: "" }));
};

const text = (row: { t: string }[]) => row.map((c) => c.t).join("").trimEnd();
const style = (row: { t: string; s: string }[], from = 0) => [...new Set(row.slice(from).filter((c) => c.t.trim()).map((c) => c.s))];
const final = () => styled(upto());
const lines = () => final().map(text);
const at = (want: string[]) => {
  const ls = lines();
  return ls.findIndex((_, i) => want.every((w, j) => (w.startsWith("/") ? new RegExp(w.slice(1)).test(ls[i + j] ?? "") : ls[i + j] === w)));
};
const exit = "/^  \\[exit 0, \\d+(\\.\\d+)?s\\]$";
const seqBlock = ["● Count to twenty", "  $ seq 1 20", "  15", "  16", "  17", "  18", "  19", "  20", exit];
const trueBlock = ["● Do nothing", "  $ true", exit];
const sleepBlock = () => ["● Wait a while", `  $ ${h.marker}`, "  [killed after 1s timeout]"];

test("every step fired", () => {
  expect(r.marks.length).toBe(steps.length);
});

test("path 3: the seq block is '● Count to twenty', '  $ seq 1 20', '  15' to '  20', '  [exit 0, <n>s]' and no '  14'", () => {
  expect(at(seqBlock)).toBeGreaterThanOrEqual(0);
  expect(lines().includes("  14")).toBe(false);
});

test("path 3: the true block has no output line between '  $ true' and '  [exit 0, <n>s]'", () => {
  expect(at(trueBlock)).toBeGreaterThanOrEqual(0);
});

test("path 3: the timeout block ends '  [killed after 1s timeout]'", () => {
  expect(at(sleepBlock())).toBeGreaterThanOrEqual(0);
});

test("path 3: scrollback order is '❯ go', seq block, true block, sleep block, 'done'", () => {
  const ls = lines();
  const order = [ls.indexOf("❯ go"), at(seqBlock), at(trueBlock), at(sleepBlock()), ls.lastIndexOf("● done")];
  expect(order.every((i) => i >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

test("rule 11: description bold, '$ command' dim, output lines dim, '[exit' and '[killed' lines SGR 2 only", () => {
  const f = final();
  const i = at(seqBlock);
  expect(i).toBeGreaterThanOrEqual(0);
  expect(style(f[i], 2)).toEqual(["1"]);
  for (let j = 1; j < seqBlock.length; j++) expect(style(f[i + j]), text(f[i + j])).toEqual(["2"]);
  const k = at(trueBlock);
  expect(style(f[k], 2)).toEqual(["1"]);
  expect(style(f[k + 1])).toEqual(["2"]);
  expect(style(f[k + 2])).toEqual(["2"]);
  const s = at(sleepBlock());
  expect(style(f[s], 2)).toEqual(["1"]);
  expect(style(f[s + 1])).toEqual(["2"]);
  expect(style(f[s + 2])).toEqual(["2"]);
});

test("path 3: while the timed-out command runs, its first two lines are committed and the status shows 'esc to stop'", () => {
  const v = screen(upto(r.marks[3]), cols, rows).lines;
  const i = v.indexOf("● Wait a while");
  expect(i).toBeGreaterThanOrEqual(0);
  expect(v[i + 1]).toBe(`  $ ${h.marker}`);
  expect(v.some((l) => l.includes("[killed"))).toBe(false);
  expect(v.slice(i + 2).some((l) => l.includes("esc to stop"))).toBe(true);
});

test("no process matches the marker after the run", () => {
  expect(leftover).toBe(1);
});

test("exit 0 with the terminal restored", () => {
  const v = screen(upto(), cols, rows);
  expect({ exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible }).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true });
});
