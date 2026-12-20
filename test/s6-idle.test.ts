import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import { name, tokens } from "./sgr";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S6", process.env.EVIDENCE_VERSION ?? "local", "t7");
const model = "anthropic/claude-opus-5.5";
const reply = { text: "hello back", usage: { prompt_tokens: 1234, completion_tokens: 5 } };
const allowed = new Set(["1", "2", "22", "31", "33", "38;5;63", "38;5;111", "39", "49", "97", "100"]);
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
  { until: "❯ ", send: "hello" },
  { after: 400, send: "\r" },
  { until: "1.2k/400k" },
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
  B = await drive(hB, { ...term([]), steps: [{ until: "❯ ", send: "/exit" }, { after: 300, send: "\r" }], timeoutMs: 8000 });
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
const frameEnd = "\x1b[?2026l";
const markEnd = (r: D, i: number) => {
  if (i !== 2) return r.marks[i];
  const bytes = Buffer.from(r.stdout);
  const end = bytes.indexOf(frameEnd, bytes.indexOf("1.2k/400k", r.marks[1]));
  return end >= 0 ? end + frameEnd.length : r.marks[i];
};
const view = (r: D, i?: number) => screen(upto(r, i === undefined ? undefined : markEnd(r, i)), 80, 24);
const status = (ctx: string, inn: string, out: string) => {
  const sets = [[`${ctx}/400k`, model, `in ${inn} out ${out}`, work], [`${ctx}/400k`, model, `in ${inn} out ${out}`], [`${ctx}/400k`, model], [`${ctx}/400k`]];
  const lines = sets.map((f) => f.join(" · "));
  return lines.find((l) => stringWidth(l) <= 80) ?? lines.at(-1)!;
};
const rule = "─".repeat(80);
const strip = (s: string) => [rule, "❯", rule, s];
const trimmed = (lines: string[]) => {
  const ls = [...lines];
  while (ls.length && ls.at(-1) === "") ls.pop();
  return ls;
};
const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
const sgr = (s: string) => [...s.matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => tokens(m[1]!).map(name));
const restored = (r: D) => {
  const v = view(r);
  return { steps: r.marks.length, exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible, input: v.lines.includes("❯"), status: v.lines.some((l) => l.includes("/400k")) };
};

test("run A: every step fired", () => {
  expect(A.marks.length).toBe(stepsA.length);
});

test("run A: idle screen is the rule, '❯', the rule and the dim status line, nothing else", () => {
  const v = view(A, 0);
  const ls = trimmed(v.lines);
  expect(ls.slice(-4)).toEqual(strip(status("0", "0", "0")));
  expect(ls.slice(0, -4).every((l) => l === "")).toBe(true);
  expect(v.cursor.col).toBe(2);
  expect(v.lines[v.cursor.row]).toBe("❯");
  expect(v.cursor.row).toBe(ls.length - 3);
  expect(upto(A, A.marks[0]).includes("\x1b[2m0/400k · ")).toBe(true);
});

test("run A: after typing, the cursor is on the input line at column 7", () => {
  const v = view(A, 1);
  const ls = trimmed(v.lines);
  expect(ls.at(-3)).toBe("❯ hello");
  expect(v.lines[v.cursor.row]).toBe("❯ hello");
  expect(v.cursor.row).toBe(ls.length - 3);
  expect(v.cursor.col).toBe(7);
});

test("run A: after the reply, scrollback holds the '❯ hello' bar then '● hello back' and the status shows the usage", () => {
  const v = view(A, 3);
  const ls = trimmed(v.lines);
  const i = ls.indexOf("❯ hello");
  const j = ls.indexOf("● hello back");
  expect(i).toBeGreaterThanOrEqual(0);
  expect(j).toBeGreaterThan(i);
  expect(ls.slice(-4)).toEqual(strip(status("1.2k", "1.2k", "5")));
  expect(ls.length - 4).toBeGreaterThan(j);
  expect(ls.filter((l) => l.includes("/400k")).length).toBe(1);
  const raw = upto(A, A.marks[3]);
  expect(raw.includes("\x1b[100m\x1b[97m❯ hello")).toBe(true);
  const at = raw.indexOf("hello back");
  expect(at).toBeGreaterThan(0);
  expect(/\x1b\[[\d;]*m$/.test(raw.slice(0, at))).toBe(false);
  expect(/^hello back\x1b\[[\d;]*m/.test(raw.slice(at))).toBe(false);
});

test("run A: request 1's last message is user hello", () => {
  const msgs = parse(hA.server.requests[0]?.body ?? "")?.messages ?? [];
  const last = msgs.at(-1);
  expect(last?.role).toBe("user");
  expect(String(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content)).slice(0, 40)).toBe("hello");
});

test("run A: 'abc' then Ctrl+C clears the input line to '❯ '", () => {
  const typed = view(A, 4);
  expect(trimmed(typed.lines).at(-3)).toBe("❯ abc");
  const cleared = view(A, 5);
  const ls = trimmed(cleared.lines);
  expect(ls.at(-3)).toBe("❯");
  expect(cleared.cursor.col).toBe(2);
  expect(cleared.lines[cleared.cursor.row]).toBe("❯");
  expect(ls.slice(-4)).toEqual(strip(status("1.2k", "1.2k", "5")));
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

test("look: the only box-drawing character in runs A and B is '─'", () => {
  expect(/[━-╿]/.test(A.stdout)).toBe(false);
  expect(/[━-╿]/.test(B.stdout)).toBe(false);
});

test("look: SGR codes in run A are a subset of 1, 2, 22, 31, 33, 38;5;63, 38;5;111, 39, 49, 97, 100 and never 7", () => {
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
    return e.isDirectory() ? src(p) : e.name.endsWith(".rs") && e.name !== "tests.rs" ? [p] : [];
  });
const files = src("src").map((f) => ({ f, t: readFileSync(f, "utf8") }));
const esc = "(?:\\\\x1b|\\\\x1B|\\\\u\\{1b\\}|\\\\u\\{1B\\}|\\\\u\\{0*1b\\}|\\\\033|\\x1b)\\[";
const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const glyphs = [...spinner, "●", "❯", "◦", "─", "│"];
const glyphEscapes = ["25cf", "276f", "25e6", "2500", "2502", "280b", "2819", "2839", "2838", "283c", "2834", "2826", "2827", "2807", "280f"];

test("look: no ESC[...m literal in src/ outside src/tui/look.rs", () => {
  const re = new RegExp(esc + "[\\d;:]*m");
  expect(files.filter((x) => x.f !== join("src", "tui", "look.rs") && re.test(x.t)).map((x) => x.f)).toEqual([]);
});

test("look: cursor and clear escapes appear only in src/tui/terminal.rs and src/tui/renderer.rs", () => {
  const re = new RegExp(esc + "[?\\d;]*[A-Za-ln-z]");
  const ok = new Set([join("src", "tui", "terminal.rs"), join("src", "tui", "renderer.rs")]);
  expect(files.filter((x) => !ok.has(x.f) && re.test(x.t)).map((x) => x.f)).toEqual([]);
});

test("look: the braille spinner and the glyph literals appear only in src/tui/look.rs", () => {
  const escaped = new RegExp(`\\\\u\\{(?:${glyphEscapes.join("|")})\\}`, "i");
  expect(files.filter((x) => x.f !== join("src", "tui", "look.rs") && (glyphs.some((g) => x.t.includes(g)) || escaped.test(x.t))).map((x) => x.f)).toEqual([]);
});

test("look: createColors is never called", () => {
  expect(files.filter((x) => /createColors/.test(x.t)).map((x) => x.f)).toEqual([]);
});
