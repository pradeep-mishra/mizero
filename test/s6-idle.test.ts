import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S6", process.env.EVIDENCE_VERSION ?? "local", "t7");
const model = "anthropic/claude-opus-5.5";
const reply = { text: "hello back", usage: { prompt_tokens: 1234, completion_tokens: 5 } };
const allowed = new Set(["1", "2", "22", "31", "33", "36", "39"]);
const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const sessions = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id)) : [];
};
const keep = (dir: string | undefined, out: string) => {
  if (!dir) return;
  mkdirSync(out, { recursive: true });
  for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

const stepsA = [
  { until: "> ", send: "hello" },
  { after: 400, send: "\r" },
  { until: "hello back" },
  { after: 400, send: "abc" },
  { after: 400, send: "\x03" },
  { after: 400, send: "\x03" },
];
const term = (env: string[]) => ({ bin: "env", args: ["TERM=xterm-256color", ...env, process.env.MIZERO_BIN!], cols: 80, rows: 24 });

let hA: H;
let hB: H;
let hC: H;
let A: D;
let N: D;
let B: D;
let C: { status: number | null; stdout: string; stderr: string };
let dirA: string | undefined;
let dirN: string | undefined;
let work = "";

beforeAll(async () => {
  hA = await createHarness([reply, reply]);
  work = realpathSync(hA.work);
  A = await drive(hA, { ...term([]), steps: stepsA, timeoutMs: 12000 });
  dirA = sessions(hA)[0];
  N = await drive(hA, { ...term(["NO_COLOR=1"]), steps: stepsA, timeoutMs: 12000 });
  dirN = sessions(hA).find((d) => d !== dirA);
  hB = await createHarness([]);
  B = await drive(hB, { ...term([]), steps: [{ until: "> ", send: "/exit" }, { after: 300, send: "\r" }], timeoutMs: 8000 });
  hC = await createHarness([]);
  C = await hC.run([], { timeoutMs: 8000 });
}, 90000);

afterAll(async () => {
  keep(dirA, base);
  keep(dirN, join(base, "nocolor"));
  keep(sessions(hB)[0], join(base, "exit"));
  await hA?.cleanup(base);
  await hB?.cleanup(join(base, "exit"));
  await hC?.cleanup(join(base, "notty"));
}, 30000);

const upto = (r: D, m?: number) => {
  const b = Buffer.from(r.stdout);
  return b.subarray(0, m ?? b.length).toString();
};
const view = (r: D, i?: number) => screen(upto(r, i === undefined ? undefined : r.marks[i]), 80, 24);
const status = (ctx: string, inn: string, out: string) => `${model} · ${ctx}/400k · in ${inn} out ${out} · ${work}`;
const rows = (s: string) => {
  const cs = Array.from(s);
  const out: string[] = [];
  for (let i = 0; i < cs.length; i += 80) out.push(cs.slice(i, i + 80).join("").trimEnd());
  return out;
};
const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
const sgr = (s: string) => [...s.matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => (m[1] === "" ? ["0"] : m[1].split(";")));
const restored = (r: D) => {
  const v = view(r);
  return { steps: r.marks.length, exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible, input: v.lines.includes(">"), status: v.lines.some((l) => l.includes("/400k") || l.startsWith(model)) };
};

test("run A: every step fired", () => {
  expect(A.marks.length).toBe(stepsA.length);
});

test("run A: idle screen is the dim status line then '> ', nothing else", () => {
  const v = view(A, 0);
  expect(same(v.lines, [...rows(status("0", "0", "0")), ">"])).toBe(true);
  expect(v.cursor.col).toBe(2);
  expect(v.lines[v.cursor.row]).toBe(">");
  expect(upto(A, A.marks[0]).includes(`\x1b[2m${model} ·`)).toBe(true);
});

test("run A: after typing, the cursor is on the input line at column 7", () => {
  const v = view(A, 1);
  expect(v.lines.at(-1)).toBe("> hello");
  expect(v.lines[v.cursor.row]).toBe("> hello");
  expect(v.cursor.col).toBe(7);
});

test("run A: after the reply, scrollback holds bold '> hello' then plain 'hello back' and the status shows the usage", () => {
  const v = view(A, 3);
  const s = rows(status("1.2k", "1.2k", "5"));
  const i = v.lines.indexOf("> hello");
  const j = v.lines.indexOf("hello back");
  expect(i).toBeGreaterThanOrEqual(0);
  expect(j).toBeGreaterThan(i);
  expect(same(v.lines.slice(-(s.length + 1)), [...s, ">"])).toBe(true);
  expect(v.lines.length - s.length - 1).toBeGreaterThan(j);
  expect(v.lines.filter((l) => l.startsWith(model)).length).toBe(1);
  const raw = upto(A, A.marks[3]);
  expect(raw.includes("\x1b[1m> hello")).toBe(true);
  const line = raw.split("\n").find((l) => l.includes("hello back")) ?? "";
  expect(line.length > 0).toBe(true);
  expect(sgr(line).length).toBe(0);
});

test("run A: request 1's last message is user hello", () => {
  const msgs = parse(hA.server.requests[0]?.body ?? "")?.messages ?? [];
  const last = msgs.at(-1);
  expect(last?.role).toBe("user");
  expect(String(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content)).slice(0, 40)).toBe("hello");
});

test("run A: 'abc' then Ctrl+C clears the input line to '> '", () => {
  const typed = view(A, 4);
  expect(typed.lines.at(-1)).toBe("> abc");
  const cleared = view(A, 5);
  expect(cleared.lines.at(-1)).toBe(">");
  expect(cleared.cursor.col).toBe(2);
  expect(cleared.lines.some((l) => l.startsWith(model))).toBe(true);
});

test("run A: the second Ctrl+C exits 0 with the terminal restored and no live region left", () => {
  expect(restored(A)).toEqual({ steps: stepsA.length, exit: 0, icanon: true, echo: true, cursorVisible: true, input: false, status: false });
});

test("run B: /exit exits 0, restored, no request", () => {
  expect(restored(B)).toEqual({ steps: 2, exit: 0, icanon: true, echo: true, cursorVisible: true, input: false, status: false });
  expect(hB.server.requests.length).toBe(0);
});

test("run C: stdin not a TTY prints one error: line and exits 1", () => {
  const out = (C.stdout + C.stderr).split("\n").filter((l) => l.trim());
  expect(C.status).toBe(1);
  expect(out.length).toBe(1);
  expect(out[0]?.startsWith("error:")).toBe(true);
  expect(hC.server.requests.length).toBe(0);
});

test("look: no box-drawing character in runs A and B", () => {
  expect(/[─-╿]/.test(A.stdout)).toBe(false);
  expect(/[─-╿]/.test(B.stdout)).toBe(false);
});

test("look: SGR codes in run A are a subset of 1, 2, 22, 31, 33, 36, 39 and never 7", () => {
  const codes = sgr(A.stdout);
  expect(codes.length > 0).toBe(true);
  expect([...new Set(codes)].filter((c) => !allowed.has(c))).toEqual([]);
});

test("look: run A under NO_COLOR=1 has no SGR code and the same text", () => {
  expect(N.marks.length).toBe(stepsA.length);
  expect(sgr(N.stdout).length).toBe(0);
  for (let i = 0; i < stepsA.length; i++) expect(same(view(N, i).lines, view(A, i).lines), `mark ${i}`).toBe(true);
  expect(same(view(N).lines, view(A).lines)).toBe(true);
  expect(N.exit).toBe(0);
});

const src = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? src(p) : /\.(ts|mts|mjs)$/.test(e.name) ? [p] : [];
  });
const files = src("src").map((f) => ({ f, t: readFileSync(f, "utf8") }));
const esc = "(?:\\\\x1b|\\\\x1B|\\\\u001b|\\\\u001B|\\\\u\\{1b\\}|\\\\u\\{1B\\}|\\\\033|\\\\e|\\x1b)\\[";

test("look: no ESC[...m literal in src/", () => {
  const re = new RegExp(esc + "[\\d;]*m");
  expect(files.filter((x) => re.test(x.t)).map((x) => x.f)).toEqual([]);
});

test("look: cursor and clear escapes appear only in src/tui/terminal.ts and src/tui/renderer.ts", () => {
  const re = new RegExp(esc + "[?\\d;]*[A-Za-ln-z]");
  const ok = new Set([join("src", "tui", "terminal.ts"), join("src", "tui", "renderer.ts")]);
  expect(files.filter((x) => !ok.has(x.f) && re.test(x.t)).map((x) => x.f)).toEqual([]);
});

test("look: only src/tools/bash.ts and the prompt describing its env name NO_COLOR, FORCE_COLOR or TERM", () => {
  const re = /\b(NO_COLOR|FORCE_COLOR|TERM)\b/;
  expect(files.filter((x) => ![join("src", "tools", "bash.ts"), join("src", "agent", "prompt.ts")].includes(x.f) && re.test(x.t)).map((x) => x.f)).toEqual([]);
});

test("look: createColors is never called", () => {
  expect(files.filter((x) => /createColors/.test(x.t)).map((x) => x.f)).toEqual([]);
});
