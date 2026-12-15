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
  { until: "running sleep" },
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
  for (const [t, params = "", cmd] of bytes.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])|[\s\S]/gu)) {
    const n = Number(params) || 1;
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
    else if (cmd === "D") x = Math.max(0, x - n);
    else if (cmd === "G") x = Math.min(cols - 1, n - 1);
    else if (cmd === "K") buf[y].length = params === "2" ? 0 : Math.min(x, buf[y].length);
    else if (cmd === "L") {
      buf.splice(y, 0, ...Array.from({ length: n }, () => []));
      buf.length = Math.min(buf.length, top + rows);
    } else if (cmd === "M") buf.splice(y, n);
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
const final = () => styled(upto());
const lines = () => final().map(text);
const summary = "  Ran 3 shell commands";

test("every step fired", () => {
  expect(r.marks.length).toBe(steps.length);
});

test("path 3 / DL 15: the three calls leave one summary row '  Ran 3 shell commands' with a blank row above and below, and no tool description, '$ ' row, output row or exit row", () => {
  const ls = lines();
  const i = ls.indexOf(summary);
  expect(i).toBeGreaterThan(0);
  expect(ls[i - 1]).toBe("");
  expect(ls[i + 1]).toBe("");
  expect(ls.filter((l) => /^  (Read|Ran|Searched) /.test(l))).toEqual([summary]);
  for (const gone of ["Count to twenty", "Do nothing", "Wait a while"]) expect(ls.some((l) => l.includes(gone)), gone).toBe(false);
  expect(ls.some((l) => l.startsWith("  $ ") || l.includes("[exit") || l.includes("[killed") || l === "  15" || l === "  20")).toBe(false);
});

test("path 3: scrollback order is '❯ go', the summary row, 'done'", () => {
  const ls = lines();
  const order = [ls.indexOf("❯ go"), ls.indexOf(summary), ls.lastIndexOf("● done")];
  expect(order.every((i) => i >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

test("DL 15: the summary words are SGR 2 and the digit is SGR 1", () => {
  const f = final();
  const i = lines().indexOf(summary);
  expect(i).toBeGreaterThan(0);
  const cells = f[i]!.filter((c) => c.t.trim());
  for (const c of cells) {
    const codes = c.s.split(";");
    if (/\d/.test(c.t)) expect(codes).toContain("1");
    else {
      expect(codes, c.t).toContain("2");
      expect(codes, c.t).not.toContain("1");
    }
  }
});

test("path 3 / DL 16: while the timed-out command runs, the activity row reads '<frame> running <command>' above the strip and the status shows 'esc to stop'", () => {
  const v = screen(upto(r.marks[3]), cols, rows).lines;
  const live = v.findLastIndex((l) => /^ {2}[⠀-⣿] running /u.test(l));
  expect(live, JSON.stringify(v)).toBeGreaterThanOrEqual(0);
  expect(v[live]).toBe(`  ${v[live]![2]} running ${h.marker}`);
  expect(v.some((l) => l.includes("[killed"))).toBe(false);
  expect(v.slice(live).some((l) => l.includes("esc to stop"))).toBe(true);
});

test("no process matches the marker after the run", () => {
  expect(leftover).toBe(1);
});

test("exit 0 with the terminal restored", () => {
  const v = screen(upto(), cols, rows);
  expect({ exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible }).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true });
});
