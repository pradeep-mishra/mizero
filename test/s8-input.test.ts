import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "t5");
const cols = 100;
const rows = 30;
const paste = (s: string) => `\x1b[200~${s}\x1b[201~`;
const wide = "字é";
const steps = [
  { until: "❯ ", send: "ab" },
  { after: 200, send: "\x1b\r" },
  { after: 200, send: "cd" },
  { after: 300, send: "\r" },
  { after: 300, send: "queued" },
  { after: 200, send: "\r" },
  { until: "r1 done" },
  { after: 500, send: "\x1b[A" },
  { after: 300, send: "\x1b[A" },
  { after: 300, send: "\x1b[B" },
  { after: 300, send: "\x1b[B" },
  { after: 300, send: "\r" },
  { after: 500, send: paste("l1\rl2\rl3") },
  { after: 500, send: "\r" },
  { until: "r3 done" },
  { after: 300, send: paste("x".repeat(5000)) },
  { after: 500, send: "\r" },
  { until: "r4 done" },
  { after: 300, send: paste("a\x1b[b") },
  { after: 500, send: "\x03" },
  { after: 300, send: wide },
  { after: 300, send: "\x03" },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];

let h: H;
let r: D;

beforeAll(async () => {
  h = await createHarness([{ text: "r1 done", delayMs: 1500 }, { text: "r2 done" }, { text: "r3 done" }, { text: "r4 done" }]);
  r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, steps, timeoutMs: 25000 });
}, 60000);

afterAll(async () => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  mkdirSync(base, { recursive: true });
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, f));
  await h?.cleanup(base);
}, 30000);

const bytes = (from = 0, to?: number) => Buffer.from(r.stdout).subarray(from, to).toString();
const view = (i?: number) => {
  const v = screen(bytes(0, i === undefined ? undefined : r.marks[i]), cols, rows);
  while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
  return v;
};
const bottomRule = (lines: string[]) => lines.length - 2;
const topRule = (lines: string[]) => lines.findLastIndex((l, i) => i < bottomRule(lines) && /^─+$/.test(l));
const inputRows = (i?: number) => {
  const v = view(i);
  expect(/^─+$/.test(v.lines[bottomRule(v.lines)]!)).toBe(true);
  return v.lines.slice(topRule(v.lines) + 1, bottomRule(v.lines));
};
const sent = (i: number) => {
  const m = JSON.parse(h.server.requests[i].body).messages.at(-1);
  return { role: m.role, content: typeof m.content === "string" ? m.content : m.content.map((p: { text: string }) => p.text).join("") };
};

test("every step fired", () => {
  expect(r.marks.length).toBe(steps.length);
});

test("path 5: Alt+Enter adds a line: input shows '❯ ab' then '  cd', cursor after 'cd'", () => {
  const v = view(3);
  expect(inputRows(3)).toEqual(["❯ ab", "  cd"]);
  expect(v.scrollback + v.cursor.row).toBe(v.lines.length - 3);
  expect(v.cursor.col).toBe(4);
});

test("path 5: Enter sends 'ab\\ncd' as one message", () => {
  expect(sent(0)).toEqual({ role: "user", content: "ab\ncd" });
});

test("path 5: input typed during a turn is queued and sent only after the reply", () => {
  const [a, b] = h.server.requests;
  expect(b && b.time - a.time >= 1500).toBe(true);
  expect(sent(1)).toEqual({ role: "user", content: "queued" });
});

test("path 5: Up walks history newest first, Down walks back to empty", () => {
  expect(inputRows(8)).toEqual(["❯ queued"]);
  expect(inputRows(9)).toEqual(["❯ ab", "  cd"]);
  expect(inputRows(10)).toEqual(["❯ queued"]);
  expect(inputRows(11)).toEqual(["❯"]);
});

test("break-it: Enter on empty input sends nothing and a 3-line paste is one input sent as one message", () => {
  expect(inputRows(13)).toEqual(["❯ l1", "  l2", "  l3"]);
  expect(sent(2)).toEqual({ role: "user", content: "l1\nl2\nl3" });
  expect(h.server.requests.length).toBe(4);
});

test("break-it: a 5,000-character paste is sent as one message and no screen line is wider than 100", () => {
  expect(sent(3)).toEqual({ role: "user", content: "x".repeat(5000) });
  for (let i = 0; i < r.marks.length; i++) for (const l of view(i).lines) expect(stringWidth(l), `mark ${i}`).toBeLessThanOrEqual(cols);
});

test("break-it: a paste holding ESC and a lone '[' shows '❯ a^[[b' and sends nothing", () => {
  expect(inputRows(19)).toEqual(["❯ a^[[b"]);
  expect(h.server.requests.length).toBe(4);
});

test("break-it: wide and combining characters put the cursor at column 2 + string-width", () => {
  const v = view(21);
  expect(inputRows(21)).toEqual(["❯ 字e"]);
  expect(v.scrollback + v.cursor.row).toBe(v.lines.length - 3);
  expect(v.cursor.col).toBe(2 + stringWidth(wide));
});

test("bracketed paste is on at start and off in the final bytes", () => {
  expect(bytes(0, r.marks[0]).includes("\x1b[?2004h")).toBe(true);
  expect(bytes(r.marks.at(-1)).includes("\x1b[?2004l")).toBe(true);
});

test("exit 0 with the terminal restored", () => {
  const v = view();
  expect({ exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible }).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true });
});
