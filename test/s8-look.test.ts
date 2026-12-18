import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { name, tokens } from "./sgr";
import { parts } from "./layout";
import { drive, reverseCells, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "t10");
const model = "anthropic/claude-opus-5.5";
const bin = process.env.MIZERO_BIN!;
const cols = 100;
const rows = 30;
const line = (tag: string, n: number) => (tag + "abcdefghij".repeat(n)).slice(0, n);
const reasoning = [line("R1:", 1599), line("R2:", 1599), line("R3:", 1600)].join("\n");
const frame = (delta: object) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
const md = ["# Title\nuse `code` here\n```\nlet a = 1\n```\n- item\ndo", "ne now"];
const prompt = "  run this command? [y/N] enter or n refuses, esc stops the turn";
const script = (): Step[] => [
  {
    reasoning,
    toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: "seq 1 8", description: "Count to eight" }) }],
    split: [frame({ reasoning })],
    gapMs: 800,
  },
  { text: md, split: [frame({ content: md[0] })], gapMs: 800, usage: { prompt_tokens: 2100, completion_tokens: 42 } },
  { status: 401, body: '{"error":{"message":"bad key"}}' },
];
const activityScript = (): Step[] => [
  { delayMs: 500, status: 503, headers: { "retry-after": "1" }, body: '{"error":{"message":"busy"}}' },
  {
    reasoning: "think ".repeat(200),
    text: "partial text\n",
    toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: "sleep 2", description: "Wait a little" }) }],
    split: [frame({ reasoning: "think ".repeat(200) }), frame({ reasoning: "think ".repeat(200) }) + frame({ content: "partial text\n" })],
    gapMs: 800,
  },
  { reasoning: "think a little", text: "final" },
];
const activitySteps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "waiting for the model…", after: 100 },
  { until: "the model server is busy", after: 100 },
  { until: "thinking…", after: 100 },
  { until: "writing…", after: 100 },
  { until: "running sleep", after: 100 },
  { until: "thought for", after: 300 },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];
const activityTexts = ["waiting for the model…", "the model server is busy", "thinking…", "writing…", "running sleep", "thought for"];
const steps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { after: 400 },
  { until: "run this command?" },
  { after: 400, send: "y" },
  { until: "let a = 1" },
  { after: 300 },
  { until: "out 42" },
  { after: 300, send: "\x0f" },
  { after: 500, send: "again" },
  { after: 300, send: "\r" },
  { until: "error:" },
  { after: 400, send: "/exit" },
  { after: 300, send: "\r" },
];
const [typedM, thinkM, confirmM, streamM, ctrlO, afterO, endM] = [1, 2, 4, 6, 8, 9, 12];
const probes = Array.from({ length: 30 }, () => ({ after: 50 }));
const exitKeys = [{ until: "❯ ", after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const term = (env: string[], extra: string[] = []) => ({ bin: "env", args: ["TERM=xterm-256color", ...env, bin, ...extra], cols, rows });

let hC: H;
let hN: H;
let hS: H;
let C: D;
let N: D;
let S: D;
let Rs: D;
let hL: H;
let L: D;
let colorId = "";
let work = "";

const sessions = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id)) : [];
};
const keep = (dir: string | undefined, out: string) => {
  mkdirSync(out, { recursive: true });
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

beforeAll(async () => {
  hC = await createHarness(script());
  work = realpathSync(hC.work);
  C = await drive(hC, { ...term([], ["--confirm"]), steps, timeoutMs: 20000 });
  colorId = basename(sessions(hC)[0] ?? "");
  Rs = await drive(hC, { ...term([], ["--resume"]), steps: exitKeys, timeoutMs: 8000 });
  hN = await createHarness(script());
  N = await drive(hN, { ...term(["NO_COLOR=1"], ["--confirm"]), steps, timeoutMs: 20000 });
  hS = await createHarness([]);
  S = await drive(hS, { ...term([]), steps: [...probes, { after: 100, send: "/exit" }, { after: 300, send: "\r" }], timeoutMs: 8000 });
  hL = await createHarness(activityScript());
  L = await drive(hL, { ...term([]), steps: activitySteps, timeoutMs: 30000 });
}, 150000);

afterAll(async () => {
  if (hC) keep(sessions(hC).find((d) => basename(d) === colorId), join(base, "look-color"));
  if (hN) keep(sessions(hN)[0], join(base, "look-nocolor"));
  mkdirSync(join(base, "look"), { recursive: true });
  if (S && C) {
    const first = probes.findIndex((_, i) => S.marks[i] !== undefined && Buffer.from(S.stdout).subarray(0, S.marks[i]).toString().includes("❯ "));
    writeFileSync(
      join(base, "look", "timing.json"),
      JSON.stringify({ startupToPromptMsUpperBound: first < 0 ? null : (first + 1) * 50, probeStepMs: 50, bytesWithin400msOfEnter: (C.marks[thinkM] ?? 0) - (C.marks[typedM] ?? 0) }, null, 2),
    );
  }
  await hC?.cleanup(join(base, "look-color"));
  await hN?.cleanup(join(base, "look-nocolor"));
  await hS?.cleanup(join(base, "look-startup"));
  await hL?.cleanup(join(base, "look-activity"));
}, 60000);

const bytes = (r: D, from = 0, to?: number) => Buffer.from(r.stdout).subarray(from, to).toString();
const view = (r: D, i?: number) => {
  const v = screen(bytes(r, 0, i === undefined ? undefined : r.marks[i]), cols, rows);
  while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
  return v;
};
const committedRows = (lines: string[]) => {
  const content = parts(lines).content;
  const asking = content.findIndex((l) => l.startsWith("  run this command?"));
  const rowsAbove = asking < 0 ? [...content] : content.slice(0, content.lastIndexOf("", asking));
  while (rowsAbove.length && rowsAbove.at(-1) === "") rowsAbove.pop();
  return rowsAbove;
};
const isStatus = (l: string) => /^(esc to stop · )?[\d.]+k?\/400k · /.test(l);
const isRule = (l: string) => /^─+$/.test(l);
const isActivity = (l: string) => /^ {2}[⠀-⣿] /u.test(l);
const sgr = (s: string) => [...s.matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => tokens(m[1]!).map(name));
const plain = (s: string) => s.replace(/\x1b\[[?>\d;]*[A-Za-z]/g, "");
const restored = (r: D) => {
  const v = view(r);
  return { exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible, input: v.lines.some((l) => l === "❯"), status: v.lines.some(isStatus) };
};
const marked = [typedM, thinkM, confirmM, streamM, ctrlO, afterO, endM];
const src = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? src(p) : /\.(ts|mts|mjs)$/.test(e.name) ? [p] : [];
  });
const files = src("src-ts").map((f) => ({ f, t: readFileSync(f, "utf8") }));
const esc = "(?:\\\\x1b|\\\\x1B|\\\\u001b|\\\\u001B|\\\\u\\{1b\\}|\\\\u\\{1B\\}|\\\\033|\\\\e|\\x1b)\\[";

test("every step fired in the colour, NO_COLOR, resume and startup runs", () => {
  expect([C.marks.length, N.marks.length, Rs.marks.length, S.marks.length]).toEqual([steps.length, steps.length, exitKeys.length, probes.length + 2]);
});

test("DL 1: committed lines never change after commit", () => {
  marked.forEach((a, k) => {
    const va = view(C, a).lines;
    const ca = committedRows(va);
    const n = Math.max(0, ca.length - 1);
    for (const b of marked.slice(k + 1)) expect(committedRows(view(C, b).lines).slice(0, n), `mark ${a} vs ${b}`).toEqual(ca.slice(0, n));
  });
});

test("DL 5: live order is partial line, then only blank rows, then the activity row directly above rule, ❯ row, rule, status; the confirm prompt sits directly above the top rule", () => {
  const s = view(C, streamM).lines;
  const n = s.length;
  expect(isStatus(s[n - 1]!)).toBe(true);
  expect(isRule(s[n - 2]!) && isRule(s[n - 4]!)).toBe(true);
  expect(s[n - 3]).toBe("❯");
  expect(isActivity(s[n - 5]!)).toBe(true);
  const sp = parts(s);
  expect(sp.content.at(-1)).toBe("  do");
  expect(sp.live).toHaveLength(1);
  expect(sp.gap.every((l) => l === "")).toBe(true);
  expect(s.slice(0, n - 4).some((l) => isRule(l) || isStatus(l))).toBe(false);
  const c = view(C, confirmM).lines;
  const m = c.length;
  expect(c[m - 5]).toBe(prompt);
  expect(c[m - 6]).toBe("  $ seq 1 8");
  expect(c[m - 7]).toBe("");
  expect(c[m - 3]).toBe("❯");
});

test("values: no box-drawing character except the rule '─' and the table and gutter set", () => {
  for (const r of [C, N, Rs, S]) expect(plain(r.stdout).replace(/[─│┌┬┐├┼┤└┴┘]/g, "").match(/[─-╿]/g)).toBe(null);
});

test("DL 4: no screen line wider than 100 and no frame moves up or inserts more rows than the window has", () => {
  for (const r of [C, N]) {
    for (let i = 0; i < r.marks.length; i++) for (const l of view(r, i).lines) expect(stringWidth(l), `mark ${i}: ${l}`).toBeLessThanOrEqual(cols);
    const moves = [...r.stdout.matchAll(/\x1b\[(\d+)[AL]/g)].map((m) => Number(m[1]));
    expect(Math.max(0, ...moves)).toBeLessThan(rows);
  }
});

test("V1, DL 23: no ESC[...m literal in src-ts/; cursor and clear escapes only in terminal.ts and renderer.ts", () => {
  const m = new RegExp(esc + "[\\d;]*m");
  expect(files.filter((x) => m.test(x.t)).map((x) => x.f)).toEqual([]);
  const c = new RegExp(esc + "[?\\d;]*[A-Za-ln-z]");
  const ok = new Set([join("src-ts", "tui", "terminal.ts"), join("src-ts", "tui", "renderer.ts")]);
  expect(files.filter((x) => !ok.has(x.f) && c.test(x.t)).map((x) => x.f)).toEqual([]);
});

test("DL 25: only bash.ts and prompt.ts name NO_COLOR, FORCE_COLOR or TERM; createColors never called; NO_COLOR=1 run has no SGR", () => {
  const re = /\b(NO_COLOR|FORCE_COLOR|TERM)\b/;
  expect(files.filter((x) => ![join("src-ts", "tools", "bash.ts"), join("src-ts", "agent", "prompt.ts")].includes(x.f) && re.test(x.t)).map((x) => x.f)).toEqual([]);
  expect(files.filter((x) => /createColors/.test(x.t)).map((x) => x.f)).toEqual([]);
  expect(sgr(N.stdout)).toEqual([]);
});

test("DL 25: under NO_COLOR=1, 'error:', '[exit ', 'run this command?', '❯ ' sit on the same rows as in the colour run", () => {
  const at = (r: D, m: number, f: (l: string) => boolean) => view(r, m).lines.flatMap((l, i) => (f(l) ? [i] : []));
  const checks: [number, (l: string) => boolean][] = [
    [confirmM, (l) => l.startsWith("  run this command?")],
    [endM, (l) => l.startsWith("● error:")],
    [endM, (l) => l.startsWith("  └ [exit ")],
    [endM, (l) => l.startsWith("❯ ")],
  ];
  for (const [m, f] of checks) {
    const c = at(C, m, f);
    expect(c.length > 0).toBe(true);
    expect(at(N, m, f)).toEqual(c);
  }
});

test("renderer diff: typing with an unchanged status line writes the input but no status text", () => {
  const b = bytes(C, C.marks[0], C.marks[typedM]);
  expect(plain(b).includes("go")).toBe(true);
  expect(b.includes(model)).toBe(false);
  expect(b.includes(work)).toBe(false);
});

test("DL 27: something is drawn after Enter before the next mark (time reported in timing.json, not asserted)", () => {
  expect(C.marks[thinkM]).toBeGreaterThan(C.marks[typedM]);
});

test("DL 30: terminal restored after /exit in every run", () => {
  for (const r of [C, N, Rs, S]) expect(restored(r)).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true, input: false, status: false });
});

test("DL 32: no internal jargon, log level or emoji in any run", () => {
  for (const r of [C, N, Rs, S]) {
    const t = plain(r.stdout);
    expect(t.match(/retryable|overflow|rejected_input|fatal|\b(ERR|WARN|INFO|DEBUG)\b/g)).toBe(null);
    expect(t.match(/\p{Extended_Pictographic}/gu)).toBe(null);
  }
});

test("DL 33: non-ASCII limited to the Values glyphs, '·', '…' and braille spinner frames", () => {
  for (const r of [C, N, Rs, S]) expect([...new Set(plain(r.stdout).match(/[^\x00-\x7f]/gu) ?? [])].filter((c) => !"●❯◦─┌┬┐├┼┤└┴┘│·…".includes(c) && !/[⠀-⣿]/u.test(c))).toEqual([]);
});

test("DL 16, 22: each of the five activity texts and the thought line starts with exactly 2 spaces", () => {
  expect([L.marks.length, L.exit]).toEqual([activitySteps.length, 0]);
  for (const [i, text] of activityTexts.entries()) {
    const found = view(L, 2 + i).lines.filter((l) => l.includes(text));
    expect(found.length, text).toBeGreaterThan(0);
    for (const l of found) expect(l, text).toMatch(/^ {2}\S/u);
  }
});

const dl24 = ["1", "2", "3", "4", "7", "22", "23", "24", "27", "31", "33", "38;5;63", "38;5;111", "39", "49", "97", "100"];

test("DL 24: SGR codes in the colour run are a subset of the DL 24 set, never 0 or 34, and 7 and 27 sit only on strip input cells after the '❯ ' prefix", () => {
  const codes = new Set(sgr(C.stdout));
  expect(codes.size > 0).toBe(true);
  expect(codes.has("0") || codes.has("34")).toBe(false);
  expect([...codes].filter((c) => !dl24.includes(c))).toEqual([]);
  expect(/\x1b\[(?:\d*;)*0?m|\x1b\[m/.test(C.stdout)).toBe(false);
  for (const m of marked) {
    const cells = reverseCells(bytes(C, 0, C.marks[m]), cols, rows);
    const lines = view(C, m).lines;
    const input = lines.length - 3;
    cells.forEach((row, i) => row.forEach((on, c) => on && expect([i, c >= 2], `mark ${m} row ${i} col ${c}`).toEqual([input, true])));
  }
});

test("V1: the braille spinner frames occur in exactly one file in src-ts/, inside the look object of renderer.ts", () => {
  const braille = /[⠀-⣿]/u;
  expect(files.filter((x) => braille.test(x.t)).map((x) => x.f)).toEqual([join("src-ts", "tui", "renderer.ts")]);
  const text = files.find((x) => x.f === join("src-ts", "tui", "renderer.ts"))!.t;
  const from = text.indexOf("export const look");
  const to = text.indexOf("\n};", from);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  expect(braille.test(text.slice(0, from) + text.slice(to))).toBe(false);
  expect(braille.test(text.slice(from, to))).toBe(true);
});

test("path 6: no rule row loses its last cell at any mark and every bar row is exactly window wide", () => {
  for (const r of [C, N]) {
    let rules = 0;
    for (let m = 0; m < r.marks.length; m++)
      for (const l of view(r, m).lines.filter(isRule)) {
        rules++;
        expect(l.length, `mark ${m}`).toBe(cols);
      }
    expect(rules).toBeGreaterThan(20);
  }
  const bars = [...C.stdout.matchAll(/(\x1b\[100m\x1b\[97m|\x1b\[97m\x1b\[100m)([^]*?)(\x1b\[39m\x1b\[49m|\x1b\[49m\x1b\[39m)/g)].map((m) => m[2]!.replace(/\x1b\[[\d;]*m/g, ""));
  expect(bars.length).toBeGreaterThan(0);
  for (const row of bars) expect(stringWidth(row)).toBe(cols);
});
