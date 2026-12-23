import { existsSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";
import { removeCodeColourText } from "./golden/normalise";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Msg = { role: string; content?: string; tool_call_id?: string };

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "review");
const cols = 100;
const rows = 30;
const tag = String(Math.floor(Math.random() * 1e9));
const f1 = `ran1-${tag}`;
const f2 = `ran2-${tag}`;
const fin = `END-${tag}`;
const call = (id: string, command: string, description: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description }) });
const confirmSteps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "run this command?" },
  { after: 500, send: "\x1b" },
  { after: 1500 },
  { send: "next" },
  { after: 300, send: "\r" },
  { until: fin },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];
const escMark = 3;
const parts = ["intro line\n```\ncode1\n", "code2\n```\nafter fence"];
const first = Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: parts[0] } }] })}\n\n`);
const retrySteps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "after fence" },
  { after: 800, send: "/exit" },
  { after: 300, send: "\r" },
];

let c: H;
let s: H;
let C: D;
let S: D;
let ran: boolean[] = [];

beforeAll(async () => {
  c = await createHarness([{ toolCalls: [call("call_1", `touch ${f1}`, "First call"), call("call_2", `touch ${f2}`, "Second call")] }, { text: fin }]);
  s = await createHarness([{ text: parts, split: [first], close: true }, { text: parts }] as Step[]);
  const env = (extra: string[]) => ["TERM=xterm-256color", process.env.MIZERO_BIN!, ...extra];
  [C, S] = await Promise.all([
    drive(c, { bin: "env", args: env(["--confirm"]), cols, rows, steps: confirmSteps, timeoutMs: 20000 }),
    drive(s, { bin: "env", args: env([]), cols, rows, steps: retrySteps, timeoutMs: 30000 }),
  ]);
  ran = [f1, f2].map((f) => existsSync(join(c.work, f)));
}, 90000);

afterAll(async () => {
  try {
    await c?.cleanup(join(base, "confirm-esc"));
  } finally {
    await s?.cleanup(join(base, "retry-fence"));
  }
}, 30000);

const upto = (r: D, m?: number) => {
  const b = Buffer.from(r.stdout);
  return b.subarray(0, m ?? b.length).toString();
};
const live = (r: D, m?: number) => {
  const v = screen(upto(r, m), cols, rows).lines;
  while (v.length && v[v.length - 1] === "") v.pop();
  return v;
};
const isStatus = (l: string) => / · in \d/.test(l);
const bodies = (h: H) => h.server.requests.map((q) => JSON.parse(q.body) as { messages: Msg[] });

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
    if (cmd && !["m", "h", "l"].includes(cmd)) x = Math.min(x, cols - 1);
    if (cmd === "m" && !params.startsWith(">")) {
      for (const k of params === "" ? ["0"] : params.split(";")) {
        if (k === "0") on = new Set();
        else if (k === "22") (on.delete("1"), on.delete("2"));
        else if (k === "39") on = new Set([...on].filter((q) => !/^(3\d|9[0-7])$/.test(q)));
        else if (k === "49") on = new Set([...on].filter((q) => !/^(4\d|10[0-7])$/.test(q)));
        else on.add(k);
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
      buf[y][x] = { t, s: [...on].sort().join(";") };
      if (w === 2) buf[y][x + 1] = { t: "", s: "" };
      x += w;
    }
  }
  return buf.map((row) => Array.from(row, (q) => q ?? { t: " ", s: "" }));
};
const text = (row: { t: string }[]) => row.map((q) => q.t).join("").trimEnd();
const style = (row: { t: string; s: string }[]) => [...new Set(row.filter((q) => q.t.trim()).map((q) => q.s))];

test("every step fired in both runs", () => {
  expect(C.marks.length).toBe(confirmSteps.length);
  expect(S.marks.length).toBe(retrySteps.length);
});

test("--confirm, two calls in one reply: Esc at the first prompt ends the turn and no second prompt ever appears", () => {
  const v = live(C, C.marks[escMark + 1]);
  expect(v.some((l) => l.includes("run this command?"))).toBe(false);
  expect(v.some((l) => l.includes("esc to stop"))).toBe(false);
  expect(v.at(-3) === "❯" && isStatus(v.at(-1)!)).toBe(true);
  expect(Buffer.from(C.stdout).subarray(C.marks[escMark]).toString().includes("run this command?")).toBe(false);
});

test("--confirm Esc: neither command ran", () => {
  expect(ran).toEqual([false, false]);
});

test("--confirm Esc: no request until 'next', which pairs both calls and gets the reply; exit 0 restored", () => {
  expect(c.server.requests).toHaveLength(2);
  const last = bodies(c)[1].messages;
  expect(last[last.length - 1]).toMatchObject({ role: "user", content: "next" });
  for (const id of ["call_1", "call_2"]) expect(typeof last.find((m) => m.role === "tool" && m.tool_call_id === id)?.content).toBe("string");
  expect(last.find((m) => m.role === "tool" && m.tool_call_id === "call_2")?.content).toBe("[killed: aborted]");
  expect(c.server.requests.some((q) => q.invariant)).toBe(false);
  expect(live(C).includes("● " + fin)).toBe(true);
  const v = screen(upto(C), cols, rows);
  expect({ exit: C.exit, icanon: C.icanon, echo: C.echo, cursorVisible: v.cursorVisible }).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true });
});

const retryLine = "retrying (attempt 2)";
const clean = (bytes: string) => removeCodeColourText(bytes, parts.join(""));
const end = () => {
  const f = styled(clean(upto(S, S.marks[3])));
  const t = f.map(text);
  const go = t.indexOf("❯ go");
  const r = t.indexOf(retryLine);
  return { f, t, go, r };
};

test("stream retry: one dim 'retrying (attempt 2)' line committed right after the first attempt's lines", () => {
  const { f, t, go, r } = end();
  expect(t.filter((l) => l.includes("retrying")).length).toBe(1);
  expect(t.slice(go + 1, r)).toEqual(["", "● intro line", "", "  │ code1"]);
  expect(style(f[r])).toEqual(["2"]);
});

test("stream retry: no line above the retry line changes", () => {
  const raw = Buffer.from(S.stdout);
  const at = raw.indexOf(retryLine);
  expect(at).toBeGreaterThan(0);
  const before = styled(clean(raw.subarray(0, at).toString()));
  const { f, r } = end();
  for (let i = 0; i < r; i++) expect([text(f[i]), f[i]], `row ${i}`).toEqual([text(before[i]), before[i]]);
});

test("stream retry: after the retry line the second attempt is styled right (fence dim with gutter, 'after fence' plain) and the reply ends normally", () => {
  const { f, t, r } = end();
  const after = t.slice(r + 1);
  const st = after.findIndex((l) => /^─+$/.test(l));
  const body = after.slice(0, st);
  const last = body.findLastIndex((l) => l !== "");
  expect(body.slice(0, last + 1)).toEqual(["● intro line", "", "  │ code1", "  │ code2", "", "  after fence"]);
  expect(body.slice(last + 1).every((l) => l === "")).toBe(true);
  const row = (k: number) => style(f[r + 1 + k]);
  expect([0, 1, 2, 3, 4, 5].map(row)).toEqual([[""], [], ["2", ""], ["2", ""], [], [""]]);
  expect(after.some((l) => /esc to stop|[⠀-⣿]/u.test(l))).toBe(false);
  expect(after.at(-3)).toBe("❯");
  expect(isStatus(after.at(-1)!)).toBe(true);
  expect(s.server.requests).toHaveLength(2);
  expect(s.server.requests.some((q) => q.invariant)).toBe(false);
  const v = screen(upto(S), cols, rows);
  expect({ exit: S.exit, icanon: S.icanon, echo: S.echo, cursorVisible: v.cursorVisible }).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true });
});
