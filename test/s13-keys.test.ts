import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, frames, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Key = { until?: string; after?: number; send?: string; as?: string };
type Plan = { steps: Omit<Key, "as">[]; at: Record<string, number> };

const base = join(".ril", "evidence", "S13", process.env.EVIDENCE_VERSION ?? "local", "t1-keys");
const cols = 100;
const rows = 46;
const term = ["TERM=xterm-256color", process.env.MIZERO_BIN!];
const paste = (s: string) => `\x1b[200~${s}\x1b[201~`;
const left = "\x1b[D";
const right = "\x1b[C";
const del = "\x1b[3~";
const rule = "─".repeat(cols);

const plan = (list: Key[]): Plan => ({
  steps: list.map((s) => ({ until: s.until, after: s.after, send: s.send })),
  at: Object.fromEntries(list.flatMap((s, i) => (s.as ? [[s.as, i]] : []))),
});
const call = (id: string, args: object): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify(args) }] });

const pEdit = plan([
  { until: "❯ ", after: 400 },
  { send: "abcd", after: 200, as: "typed" },
  { send: left, after: 150 },
  { send: left, after: 150, as: "left2" },
  { send: "X", after: 150, as: "x" },
  { send: "\x7f", after: 150, as: "backspace" },
  { send: left, after: 150 },
  { send: left, after: 150, as: "start" },
  { send: "\x7f", after: 150, as: "backspaceAtStart" },
  { send: right, after: 150 },
  { send: right, after: 150 },
  { send: right, after: 150 },
  { send: right, after: 150, as: "end" },
  { send: del, after: 150, as: "deleteAtEnd" },
  { send: "\x1bOD", after: 150, as: "ss3" },
  { send: left, after: 150, as: "csi" },
  { send: del, after: 150, as: "delete" },
  { send: "\x03", after: 200, as: "cleared" },
  { send: "Y", after: 200, as: "typedAfterClear" },
  { send: "\x03", after: 200 },
  { send: "/exit", after: 200 },
  { send: "\r", after: 200 },
]);
const pLines = plan([
  { until: "❯ ", after: 400 },
  { send: "ab", after: 200 },
  { send: "\x1b\r", after: 200 },
  { send: "cd", after: 200, as: "cd" },
  { send: left, after: 150 },
  { send: left, after: 150, as: "rowStart" },
  { send: left, after: 150, as: "across" },
  { send: paste("ZZ"), after: 200, as: "paste" },
  { send: "\x1b\r", after: 200, as: "altEnter" },
  { send: "\x7f", after: 200, as: "backspaceLine" },
  { send: "\r", after: 300 },
  { until: "r1 done", after: 400, as: "sent" },
  { send: "\x1b[A", after: 300, as: "recalled" },
  { send: "\x03", after: 200 },
  { send: "/exit", after: 200 },
  { send: "\r", after: 200 },
]);
const pBusy = plan([
  { until: "❯ ", after: 400 },
  { send: "go", after: 200 },
  { send: "\r", after: 300 },
  { until: "running sleep", after: 300 },
  { send: "abcd", after: 200 },
  { send: left, after: 150 },
  { send: left, after: 150 },
  { send: "X", after: 200, as: "busyEdit" },
  { send: "\r", after: 300, as: "queued" },
  { until: "r2 done", after: 400, as: "answered" },
  { send: "/exit", after: 200 },
  { send: "\r", after: 200 },
]);
const pAsk = plan([
  { until: "❯ ", after: 400 },
  { send: "go", after: 200 },
  { send: "\r", after: 300 },
  { until: "run this command?", after: 700, as: "asked" },
  { send: left, after: 300, as: "leftAsked" },
  { send: del, after: 300, as: "deleteAsked" },
  ...["\x1b[A", "\x1b[B", "\x1b[1;2D", "\x1b[1;2C", "\x1b[1;2A", "\x1b[1;2B", "\x1b[13;2u", "\x1b[27;2;13~"].map((send, i): Key => ({ send, after: 300, as: `askedKey${i}` })),
  { send: "y", after: 300 },
  { until: "end", after: 400, as: "ran" },
  { send: "/exit", after: 200 },
  { send: "\r", after: 200 },
]);
const pEsc = plan([
  { until: "❯ ", after: 400 },
  { send: "go", after: 200 },
  { send: "\r", after: 300 },
  { until: "running sleep", after: 300 },
  { send: "ab", after: 200 },
  { send: "\x1b[", after: 300 },
  { send: "D", after: 100, as: "split" },
  { after: 300, as: "waited" },
  { send: "\x1b", after: 300 },
  { after: 800, as: "aborted" },
  { send: "\x03", after: 200 },
  { send: "/exit", after: 200 },
  { send: "\r", after: 200 },
]);

let hEdit: H;
let hLines: H;
let hBusy: H;
let hAsk: H;
let hEsc: H;
let edit: D;
let lines: D;
let busy: D;
let ask: D;
let esc: D;
let askToken = "";

const run = (h: H, p: Plan, timeoutMs: number, extra: string[] = []) =>
  drive(h, { bin: "env", args: [...term, ...extra], cols, rows, steps: p.steps, timeoutMs });

beforeAll(async () => {
  hEdit = await createHarness([]);
  edit = await run(hEdit, pEdit, 20000);
  hLines = await createHarness([{ text: "r1 done" }]);
  lines = await run(hLines, pLines, 20000);
  const slow: Step = {};
  hBusy = await createHarness([slow, { text: "r1 done" }, { text: "r2 done" }]);
  Object.assign(slow, call("call_1", { command: hBusy.marker, description: "Wait a while", timeout_s: 2 }));
  busy = await run(hBusy, pBusy, 30000);
  const echo: Step = {};
  hAsk = await createHarness([echo, { text: "end" }]);
  const token = `RAN-${hAsk.marker.replace(/\D/g, "")}`;
  Object.assign(echo, call("call_1", { command: `echo ${token}`, description: "Echo it" }));
  ask = await run(hAsk, pAsk, 20000, ["--confirm"]);
  askToken = token;
  const wait: Step = {};
  hEsc = await createHarness([wait]);
  Object.assign(wait, call("call_1", { command: hEsc.marker, description: "Wait a while" }));
  esc = await run(hEsc, pEsc, 20000);
}, 120000);

const sessionDir = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
};
const keep = (h: H | undefined, out: string) => {
  const dir = h && sessionDir(h);
  mkdirSync(out, { recursive: true });
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

afterAll(async () => {
  const all: [H | undefined, string][] = [[hEdit, "edit"], [hLines, "lines"], [hBusy, "busy"], [hAsk, "ask"], [hEsc, "esc"]];
  const errors: unknown[] = [];
  for (const [h, n] of all) {
    keep(h, join(base, n));
    await h?.cleanup(join(base, n)).catch((e) => errors.push(`${n}: ${e}`));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

const raw = (r: D) => Buffer.from(r.stdout).toString();
const stateAt = (r: D, p: Plan, name: string) => {
  const end = r.marks[p.at[name]! + 1];
  const v = screen(Buffer.from(r.stdout).subarray(0, end).toString(), cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v;
};
const input = (v: ReturnType<typeof stateAt>) => {
  const bottom = v.lines.length - 2;
  expect(v.lines[bottom]).toBe(rule);
  const top = v.lines.findLastIndex((l, i) => i < bottom && l === rule);
  return { rows: v.lines.slice(top + 1, bottom), row: v.scrollback + v.cursor.row - (top + 1), col: v.cursor.col };
};
const at = (r: D, p: Plan, name: string) => input(stateAt(r, p, name));
const sent = (h: H, i: number) => {
  const m = JSON.parse(h.server.requests[i].body).messages.at(-1);
  return typeof m.content === "string" ? m.content : m.content.map((x: { text: string }) => x.text).join("");
};

test("every step fired in each run", () => {
  expect([edit.marks.length, lines.marks.length, busy.marks.length, ask.marks.length, esc.marks.length]).toEqual([
    pEdit.steps.length,
    pLines.steps.length,
    pBusy.steps.length,
    pAsk.steps.length,
    pEsc.steps.length,
  ]);
});

test("abcd, Left twice, X gives '❯ abXcd' with the cursor after X", () => {
  expect(at(edit, pEdit, "typed")).toEqual({ rows: ["❯ abcd"], row: 0, col: 6 });
  expect(at(edit, pEdit, "left2")).toEqual({ rows: ["❯ abcd"], row: 0, col: 4 });
  expect(at(edit, pEdit, "x")).toEqual({ rows: ["❯ abXcd"], row: 0, col: 5 });
});

test("Backspace removes the character before the cursor and the cursor follows", () => {
  expect(at(edit, pEdit, "backspace")).toEqual({ rows: ["❯ abcd"], row: 0, col: 4 });
});

test("Backspace at the start does nothing", () => {
  expect(at(edit, pEdit, "start")).toEqual({ rows: ["❯ abcd"], row: 0, col: 2 });
  expect(at(edit, pEdit, "backspaceAtStart")).toEqual({ rows: ["❯ abcd"], row: 0, col: 2 });
});

test("CSI 3~ at the end does nothing", () => {
  expect(at(edit, pEdit, "end")).toEqual({ rows: ["❯ abcd"], row: 0, col: 6 });
  expect(at(edit, pEdit, "deleteAtEnd")).toEqual({ rows: ["❯ abcd"], row: 0, col: 6 });
});

test("SS3 D and CSI D both move the cursor left", () => {
  expect(at(edit, pEdit, "ss3")).toEqual({ rows: ["❯ abcd"], row: 0, col: 5 });
  expect(at(edit, pEdit, "csi")).toEqual({ rows: ["❯ abcd"], row: 0, col: 4 });
});

test("CSI 3~ deletes the character at the cursor and the cursor stays", () => {
  expect(at(edit, pEdit, "delete")).toEqual({ rows: ["❯ abd"], row: 0, col: 4 });
});

test("Ctrl+C clears the input and the cursor, and typing again starts at the start", () => {
  expect(at(edit, pEdit, "cleared")).toEqual({ rows: ["❯"], row: 0, col: 2 });
  expect(at(edit, pEdit, "typedAfterClear")).toEqual({ rows: ["❯ Y"], row: 0, col: 3 });
});

test("Left across an Alt+Enter line break lands at the end of the row above", () => {
  expect(at(lines, pLines, "cd")).toEqual({ rows: ["❯ ab", "  cd"], row: 1, col: 4 });
  expect(at(lines, pLines, "rowStart")).toEqual({ rows: ["❯ ab", "  cd"], row: 1, col: 2 });
  expect(at(lines, pLines, "across")).toEqual({ rows: ["❯ ab", "  cd"], row: 0, col: 4 });
});

test("a bracketed paste lands at the cursor", () => {
  expect(at(lines, pLines, "paste")).toEqual({ rows: ["❯ abZZ", "  cd"], row: 0, col: 6 });
});

test("Alt+Enter inserts a line break at the cursor and Backspace removes it", () => {
  expect(at(lines, pLines, "altEnter")).toEqual({ rows: ["❯ abZZ", "", "  cd"], row: 1, col: 2 });
  expect(at(lines, pLines, "backspaceLine")).toEqual({ rows: ["❯ abZZ", "  cd"], row: 0, col: 6 });
});

test("Enter sends the whole text and the strip shows an empty input with the cursor at column 2", () => {
  expect(sent(hLines, 0)).toBe("abZZ\ncd");
  expect(at(lines, pLines, "sent")).toEqual({ rows: ["❯"], row: 0, col: 2 });
});

test("a recalled history entry has the cursor at its end", () => {
  expect(at(lines, pLines, "recalled")).toEqual({ rows: ["❯ abZZ", "  cd"], row: 1, col: 4 });
});

test("editing while a scripted tool runs works and the sent text still queues", () => {
  expect(at(busy, pBusy, "busyEdit")).toEqual({ rows: ["❯ abXcd"], row: 0, col: 5 });
  expect(at(busy, pBusy, "queued")).toEqual({ rows: ["❯"], row: 0, col: 2 });
  expect(hBusy.server.requests.length).toBe(3);
  expect(sent(hBusy, 2)).toBe("abXcd");
  expect(stateAt(busy, pBusy, "answered").lines.includes("● r2 done")).toBe(true);
});

test("with --confirm asking, Left, CSI 3~, Up, Down, the four Shift arrows and both Shift+Enter encodings change nothing", () => {
  const asked = stateAt(ask, pAsk, "asked");
  expect(asked.lines.join("\n")).toContain("run this command?");
  for (const name of ["leftAsked", "deleteAsked", ...Array.from({ length: 8 }, (_, i) => `askedKey${i}`)]) {
    const v = stateAt(ask, pAsk, name);
    expect(v.lines, name).toEqual(asked.lines);
    expect(v.cursor, name).toEqual(asked.cursor);
  }
  expect(hAsk.server.requests.length).toBe(2);
  expect(hAsk.server.requests[1].body).toContain(askToken);
});

test("a split arrow (ESC [ then D) moves the cursor and does not abort", () => {
  const v = stateAt(esc, pEsc, "split");
  expect(input(v)).toEqual({ rows: ["❯ ab"], row: 0, col: 3 });
  expect(v.lines.join("\n")).toContain("running sleep");
  expect(v.lines.join("\n")).not.toContain("stopped by esc");
  expect(stateAt(esc, pEsc, "waited").lines.join("\n")).not.toContain("stopped by esc");
});

test("a lone Esc still aborts the turn", () => {
  expect(stateAt(esc, pEsc, "aborted").lines).toContain("  stopped by esc, the reply above is incomplete");
});

const expectFramesClean = (r: D, p: Plan) => {
  const bytes = raw(r);
  expect(bytes).not.toContain("\x1b[2J");
  expect(bytes.split("\x1b[?2026h").length).toBe(bytes.split("\x1b[?2026l").length);
  const final = screen(bytes, cols, rows);
  let seen = "";
  let checked = 0;
  const all = frames(bytes);
  const exitAt = all.findLastIndex((f) => f.includes("\x1b[J"));
  expect(exitAt).toBe(all.length - 2);
  for (const f of all.slice(0, exitAt)) {
    seen += f;
    const v = screen(seen, cols, rows);
    while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
    if (!v.lines.some((l) => l.startsWith("❯"))) continue;
    checked++;
    const n = v.lines.length;
    expect(v.lines.slice(0, v.scrollback)).toEqual(final.lines.slice(0, v.scrollback));
    expect(n - v.scrollback).toBe(rows);
    expect(v.lines[n - 2]).toBe(rule);
    expect(v.lines[n - 1]!.trim().length).toBeGreaterThan(0);
    expect(v.lines[n - 1]).not.toMatch(/[─❯]/);
  }
  expect(checked).toBeGreaterThanOrEqual(p.steps.filter((s) => s.send).length - 5);
};

test("every frame written for an edit has no clear-screen, keeps the scrollback prefix and ends with the strip", () => {
  expectFramesClean(edit, pEdit);
  expectFramesClean(lines, pLines);
});
