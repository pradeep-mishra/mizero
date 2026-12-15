import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { name, tokens } from "./sgr";
import { parts } from "./layout";
import { drive, screen } from "./pty";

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
const fit = (width: number, ctx: string, inn: string, out: string, busy: boolean) => {
  const lead = busy ? "esc to stop · " : "";
  const fields = [`${ctx}/400k`, model, `in ${inn} out ${out}`, work];
  while (fields.length > 1 && (lead + fields.join(" · ")).length > width) fields.pop();
  return lead + fields.join(" · ");
};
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
const files = src("src").map((f) => ({ f, t: readFileSync(f, "utf8") }));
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

test("rule 5: no ESC[...m literal in src/; cursor and clear escapes only in terminal.ts and renderer.ts", () => {
  const m = new RegExp(esc + "[\\d;]*m");
  expect(files.filter((x) => m.test(x.t)).map((x) => x.f)).toEqual([]);
  const c = new RegExp(esc + "[?\\d;]*[A-Za-ln-z]");
  const ok = new Set([join("src", "tui", "terminal.ts"), join("src", "tui", "renderer.ts")]);
  expect(files.filter((x) => !ok.has(x.f) && c.test(x.t)).map((x) => x.f)).toEqual([]);
});

test("DL 18, 24: SGR codes in the colour run are a subset of 1, 2, 22, 31, 33, 38;5;63, 38;5;111, 39 and the bar codes 49, 97, 100, never 7 or 0", () => {
  const codes = new Set(sgr(C.stdout));
  expect(codes.size > 0).toBe(true);
  expect(codes.has("0") || codes.has("7")).toBe(false);
  expect([...codes].filter((c) => !["1", "2", "22", "31", "33", "38;5;63", "38;5;111", "39", "49", "97", "100"].includes(c))).toEqual([]);
});

test("DL 25: only bash.ts and prompt.ts name NO_COLOR, FORCE_COLOR or TERM; createColors never called; NO_COLOR=1 run has no SGR", () => {
  const re = /\b(NO_COLOR|FORCE_COLOR|TERM)\b/;
  expect(files.filter((x) => ![join("src", "tools", "bash.ts"), join("src", "agent", "prompt.ts")].includes(x.f) && re.test(x.t)).map((x) => x.f)).toEqual([]);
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

test("DL 18: the user message is a bar, SGR 100 and 97 with '❯ go'", () => {
  expect(/(\x1b\[100m\x1b\[97m|\x1b\[97m\x1b\[100m)❯ go/.test(C.stdout)).toBe(true);
  expect(view(C, endM).lines.includes("❯ go")).toBe(true);
});

test("rule 10: heading bold, `code` blue, fence lines dim with '│ ', bullet '- item' plain", () => {
  expect(/\x1b\[1m(?:# )?Title/.test(C.stdout)).toBe(true);
  expect(/\x1b\[38;5;63m`?code`?\x1b\[39m/.test(C.stdout)).toBe(true);
  expect((C.stdout.match(/\x1b\[2m│ /g) ?? []).length).toBeGreaterThanOrEqual(1);
  expect(/\x1b\[2m│ \x1b\[22mlet a = 1/.test(C.stdout)).toBe(true);
  expect(C.stdout.includes("- item")).toBe(true);
  expect(/\x1b\[[\d;]*m- item|- item\x1b\[[\d;]*m/.test(C.stdout)).toBe(false);
});

test("DL 15: the run leaves one dim summary row '  Ran 1 shell command' with bold digit, and no tool description, '$ ' row, output row or exit row before Ctrl+O", () => {
  const v = view(C, streamM).lines;
  expect(v.filter((l) => /^  (Read|Ran|Searched) /.test(l))).toEqual(["  Ran 1 shell command"]);
  expect(v.some((l) => l.includes("Count to eight") || l.startsWith("  $ ") || l.includes("[exit"))).toBe(false);
  expect(/\x1b\[2m[^\x1b]*Ran /.test(C.stdout)).toBe(true);
  expect(/Ran (?:\x1b\[[\d;]*m)*\x1b\[1m1\x1b\[22m/.test(C.stdout)).toBe(true);
});

test("rule 12: live 'thinking… 1.2k tokens', then dim 'thought for 1.2k tokens (ctrl+o to expand)', Ctrl+O commits the text dim and indented 2", () => {
  expect(view(C, thinkM).lines.some((l) => /^ {2}[⠀-⣿] thinking… 1\.2k tokens$/u.test(l))).toBe(true);
  const v = view(C, afterO).lines;
  const t = v.indexOf("  thought for 1.2k tokens (ctrl+o to expand)");
  expect(t).toBeGreaterThanOrEqual(0);
  expect(C.stdout.includes("\x1b[2m  thought for 1.2k tokens (ctrl+o to expand)")).toBe(true);
  const r = ["R1:", "R2:", "R3:"].map((p) => v.findIndex((l) => l.startsWith("  " + p)));
  expect(r.every((k, j) => k > t && (j === 0 || k > r[j - 1]))).toBe(true);
  expect(C.stdout.includes("\x1b[2m  R1:")).toBe(true);
});

test("DL 20, 21: the strip is rule, ❯, rule, status; the status is dim 'ctx/window · model · in X out Y · cwd' with 'esc to stop · ' only while a turn runs and never a spinner", () => {
  const v = view(C, 0);
  expect(v.lines.slice(-4)).toEqual(["─".repeat(cols), "❯", "─".repeat(cols), fit(cols, "0", "0", "0", false)]);
  expect(v.lines.slice(0, -4).every((l) => l === "")).toBe(true);
  expect(v.lines.length - v.scrollback).toBe(rows);
  expect(C.stdout.includes(`\x1b[2m${fit(cols, "0", "0", "0", false)}`)).toBe(true);
  const s = view(C, streamM).lines;
  expect(s.at(-1)).toBe(fit(cols, "0", "0", "0", true));
  expect(s.at(-1)).not.toMatch(/[⠀-⣿]/u);
  const done = view(C, ctrlO).lines;
  expect(done.at(-1)).toBe(fit(cols, "2.1k", "2.1k", "42", false));
});

test("DL 20: input row '❯ go' with the cursor after the last typed character, no SGR 7", () => {
  const v = view(C, typedM);
  expect(v.lines.at(-3)).toBe("❯ go");
  expect(v.lines[v.scrollback + v.cursor.row]).toBe("❯ go");
  expect(v.cursor.col).toBe(4);
  expect(sgr(C.stdout).includes("7")).toBe(false);
});

test("renderer diff: typing with an unchanged status line writes the input but no status text", () => {
  const b = bytes(C, C.marks[0], C.marks[typedM]);
  expect(plain(b).includes("go")).toBe(true);
  expect(b.includes(model)).toBe(false);
  expect(b.includes(work)).toBe(false);
});

test("rule 15:something is drawn after Enter before the next mark (time reported in timing.json, not asserted)", () => {
  expect(C.marks[thinkM]).toBeGreaterThan(C.marks[typedM]);
});

test("rule 16: one 'error:' line, bold red, no stack frame, no key", () => {
  const v = view(C, endM).lines;
  expect(v.filter((l) => l.startsWith("● error:")).length).toBe(1);
  expect(v.some((l) => /^\s+at /.test(l))).toBe(false);
  const lead = /((?:\x1b\[(?:1|31)m)+)error:/.exec(C.stdout)?.[1] ?? "";
  expect(new Set(sgr(lead))).toEqual(new Set(["1", "31"]));
  expect(C.stdout.includes(hC.canary)).toBe(false);
});

test("DL 29: confirm prompt yellow 'run this command?', bold '[y/N]', dim hint; 'y' runs the command and the model gets its output", () => {
  expect(C.stdout.includes("\x1b[33mrun this command?")).toBe(true);
  expect(C.stdout.includes("\x1b[1m[y/N]")).toBe(true);
  expect(C.stdout.includes("\x1b[2menter or n refuses, esc stops the turn")).toBe(true);
  expect(hC.server.requests[1]?.body.includes("8")).toBe(true);
  expect(view(C, streamM).lines.filter((l) => /^  (Read|Ran|Searched) /.test(l))).toEqual(["  Ran 1 shell command"]);
});

test("DL 17: Ctrl+O appends the reasoning first, then '  $ seq 1 8', its output in a '  │ ' gutter, and dim '  └ [exit 0, Xs]'", () => {
  const v = view(C, afterO).lines;
  const t = v.findIndex((l) => l.startsWith("  R1:"));
  const c = v.indexOf("  $ seq 1 8");
  expect(t).toBeGreaterThan(0);
  expect(c).toBeGreaterThan(t);
  expect(v.slice(c + 1, c + 9)).toEqual(["  │ 1", "  │ 2", "  │ 3", "  │ 4", "  │ 5", "  │ 6", "  │ 7", "  │ 8"]);
  expect(/^  └ \[exit 0, [\d.]+s\]$/.test(v[c + 9] ?? "")).toBe(true);
  expect(C.stdout.includes("\x1b[2m└ ")).toBe(true);
  expect(C.stdout.includes("\x1b[2m[exit 0, ")).toBe(true);
});

test("DL 31: resume prints one dim 'resumed session <id> · N turns · <cwd>' line as the first content row, then only blank rows, then the strip", () => {
  const v = view(Rs, 0).lines;
  const rp = parts(v);
  expect(rp.content).toHaveLength(1);
  expect(rp.gap.every((l) => l === "")).toBe(true);
  const row = rp.content[0] ?? "";
  const m = /^resumed session (\S+) · (\d+) turns? · /.exec(row);
  expect(m?.[1]).toBe(colorId);
  const full = `${m?.[0]}${work}`;
  expect(row === full || (row.endsWith("…") && full.startsWith(row.slice(0, -1)))).toBe(true);
  expect(stringWidth(row)).toBeLessThanOrEqual(cols);
  expect(Rs.stdout.includes("\x1b[2mresumed session ")).toBe(true);
});

test("DL 30: terminal restored after /exit in every run", () => {
  for (const r of [C, N, Rs, S]) expect(restored(r)).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true, input: false, status: false });
});

test("rule 20: no internal jargon, log level or emoji in any run", () => {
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
