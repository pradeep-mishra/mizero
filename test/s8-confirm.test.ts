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
type Msg = { role: string; content?: string; tool_call_id?: string };

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "t8");
const cols = 100;
const rows = 30;
const tag = String(Math.floor(Math.random() * 1e9));
const ran = `RAN-${tag}`;
const no1 = `NO1-${tag}`;
const no2 = `NO2-${tag}`;
const prompt = "run this command? [y/N] enter or n refuses, esc aborts the turn";
const steps = [
  { until: "> ", send: "go" },
  { after: 300, send: "\r" },
  { until: "run this command?" },
  { after: 500 },
  { send: "x" },
  { after: 200, send: "q" },
  { after: 500 },
  { send: "y" },
  { until: "Echo second" },
  { after: 500 },
  { send: "\r" },
  { until: "Echo third" },
  { after: 500 },
  { send: "n" },
  { until: "Wait a minute" },
  { after: 500 },
  { send: "\x1b" },
  { after: 1500 },
  { send: "next" },
  { after: 300, send: "\r" },
  { until: "end" },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];

let h: H;
let p: H;
let r: D;
let pr: Awaited<ReturnType<H["run"]>>;
let started = false;

const call = (id: string, command: string, description: string): Step => ({
  toolCalls: [{ id, name: "bash", arguments: JSON.stringify({ command, description }) }],
});

beforeAll(async () => {
  const slow: Step = {};
  h = await createHarness([
    call("call_1", `echo ${ran}`, "Echo first"),
    call("call_2", `echo ${no1}`, "Echo second"),
    call("call_3", `echo ${no2}`, "Echo third"),
    slow,
    { text: "end" },
    { text: "after" },
  ]);
  Object.assign(slow, call("call_4", h.marker, "Wait a minute"));
  const poll = setInterval(() => {
    if (spawnSync("pgrep", ["-f", h.marker]).status === 0) started = true;
  }, 10);
  r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!, "--confirm"], cols, rows, steps, timeoutMs: 30000 });
  clearInterval(poll);
  p = await createHarness([]);
  pr = await p.run(["-p", "x", "--confirm"], { timeoutMs: 15000 });
}, 90000);

afterAll(async () => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  if (dir) {
    mkdirSync(base, { recursive: true });
    for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, f));
  }
  try {
    await h?.cleanup(base);
  } finally {
    await p?.cleanup(join(base, "p-confirm"));
  }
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
        else if (c === "39") on = new Set([...on].filter((k) => !/^3\d$/.test(k)));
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
const style = (row: { t: string; s: string }[], from = 0, to = row.length) => [...new Set(row.slice(from, to).filter((c) => c.t.trim()).map((c) => c.s))];
const lines = (m?: number) => screen(upto(m), cols, rows).lines;
const live = (m: number) => {
  const v = lines(m);
  while (v.length && v[v.length - 1] === "") v.pop();
  return v;
};
const isStatus = (l: string) => / · in \d/.test(l);
const bodies = () => h.server.requests.map((q) => JSON.parse(q.body) as { messages: Msg[] });
const toolMsg = (i: number, id: string) => bodies()[i]?.messages.find((m) => m.role === "tool" && m.tool_call_id === id)?.content;
const after = (cmd: string) => {
  const v = lines();
  const i = v.indexOf(`  $ ${cmd}`);
  return i < 0 ? [] : v.slice(i + 1, i + 3);
};
const promptAt = (m: number, cmd: string) => {
  const v = live(m);
  const i = v.lastIndexOf(`  $ ${cmd}`);
  const s = v.findIndex((l, j) => j > i && isStatus(l));
  return { i, s, between: v.slice(i + 1, s).join(" ").replace(/\s+/g, " ").trim(), tail: v.slice(s + 1) };
};

test("every step fired", () => {
  expect(r.marks.length).toBe(steps.length);
});

test("path 7: below '  $ echo RAN-' the live region shows the prompt, then the status line, then '> ' (mockup order)", () => {
  const q = promptAt(r.marks[3], `echo ${ran}`);
  expect(q.i).toBeGreaterThanOrEqual(0);
  expect(q.s).toBeGreaterThan(q.i);
  expect(q.between).toBe(prompt);
  expect(q.tail.at(-1)).toBe(">");
});

test("rule 17: 'run this command?' SGR 33, '[y/N]' SGR 1, the hint SGR 2", () => {
  const f = styled(upto(r.marks[3]));
  const find = (s: string) => {
    for (const row of f) {
      const t = text(row);
      const k = t.indexOf(s);
      if (k >= 0) return style(row, k, k + s.length);
    }
    return null;
  };
  expect(find("run this command?")).toEqual(["33"]);
  expect(find("[y/N]")).toEqual(["1"]);
  expect(find("enter or n refuses, esc aborts the turn")).toEqual(["2"]);
});

test("rule 17: 'x' and 'q' change nothing and the prompt stays", () => {
  expect(r.marks.length).toBeGreaterThan(6);
  expect(live(r.marks[6])).toEqual(live(r.marks[3]));
  expect(live(r.marks[6]).some((l) => l === `  ${ran}`)).toBe(false);
});

test("path 7: 'y' runs the command, its output and '[exit 0' follow, and the model gets them", () => {
  const [out, end] = after(`echo ${ran}`);
  expect(out).toBe(`  ${ran}`);
  expect(end).toMatch(/^  \[exit 0, \d+(\.\d+)?s\]$/);
  expect(toolMsg(1, "call_1")).toContain(ran);
  expect(toolMsg(1, "call_1")).toContain("[exit 0");
});

test("path 7: Enter at the prompt commits dim '  refused' and the model gets '[refused by user]'", () => {
  const q = promptAt(r.marks[9], `echo ${no1}`);
  expect(q.between).toBe(prompt);
  expect(after(`echo ${no1}`)[0]).toBe("  refused");
  const f = styled(upto());
  const row = f.find((x, j) => text(x) === "  refused" && text(f[j - 1] ?? []) === `  $ echo ${no1}`);
  expect(row && style(row)).toEqual(["2"]);
  expect(lines().includes(`  ${no1}`)).toBe(false);
  expect(toolMsg(2, "call_2")).toBe("[refused by user]");
});

test("path 7: 'n' at the prompt commits dim '  refused' and the model gets '[refused by user]'", () => {
  const q = promptAt(r.marks[12], `echo ${no2}`);
  expect(q.between).toBe(prompt);
  expect(after(`echo ${no2}`)[0]).toBe("  refused");
  const f = styled(upto());
  const row = f.find((x, j) => text(x) === "  refused" && text(f[j - 1] ?? []) === `  $ echo ${no2}`);
  expect(row && style(row)).toEqual(["2"]);
  expect(lines().includes(`  ${no2}`)).toBe(false);
  expect(toolMsg(3, "call_3")).toBe("[refused by user]");
});

test("path 7: Esc at the sleep prompt never starts the command (pgrep empty throughout)", () => {
  expect(promptAt(r.marks[15], h.marker).between).toBe(prompt);
  expect(started).toBe(false);
});

test("path 7: after Esc the prompt is gone and the turn has ended", () => {
  const v = live(r.marks[18]);
  expect(v.some((l) => l.includes("run this command?"))).toBe(false);
  expect(v.some((l) => l.includes("esc to stop"))).toBe(false);
  expect(v.at(-1) === ">" && v.slice(-4, -1).some(isStatus)).toBe(true);
});

test("path 7: Esc sends no further request; 'next' pairs the sleep call and gets 'end'", () => {
  expect(h.server.requests).toHaveLength(5);
  const last = bodies()[4].messages;
  expect(last[last.length - 1]).toMatchObject({ role: "user", content: "next" });
  expect(typeof toolMsg(4, "call_4")).toBe("string");
  expect(h.server.requests.some((q) => q.invariant)).toBe(false);
  const v = lines();
  const i = v.lastIndexOf("> next");
  expect(i).toBeGreaterThanOrEqual(0);
  expect(v.slice(i + 1).includes("end")).toBe(true);
});

test("-p x --confirm prints exactly 'error: --confirm needs the interactive terminal', exit 1, no request", () => {
  expect((pr.stdout + pr.stderr).trim()).toBe("error: --confirm needs the interactive terminal");
  expect(pr.status).toBe(1);
  expect(p.server.requests).toHaveLength(0);
});

test("exit 0 with the terminal restored", () => {
  const v = screen(upto(), cols, rows);
  expect({ exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible }).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true });
});
