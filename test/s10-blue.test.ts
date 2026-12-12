import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Spec = { until?: string; after?: number; send?: string };

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "blue");
const query = "\x1b]11;?\x07";
const reply: Step = { text: "see `code` and [docs](https://e.co) now\n" };
const dark = "\x1b]11;rgb:0000/0000/0000\x07";
const darkST = "\x1b]11;rgb:0000/0000/0000\x1b\\";
const light = "\x1b]11;rgb:ffff/ffff/ffff\x07";
const send = (s: string): Spec => ({ after: 120, send: s });
const finish: Spec[] = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const turn: Spec[] = [{ after: 300, send: "\r" }, { until: "docs", after: 500 }];

const hs: H[] = [];
const go = async (steps: Spec[], env: string[] = []) => {
  const h = await createHarness([reply]);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: [...env, "TERM=xterm-256color", process.env.MIZERO_BIN!], cols: 100, rows: 46, timeoutMs: 20000, steps });
  return { h, r, steps: steps.length };
};
type Run = Awaited<ReturnType<typeof go>>;

let darkBel: Run;
let darkSt: Run;
let lightRun: Run;
let none: Run;
let noColor: Run;
let split: Run;
let mixed: Run;
let altBracket: Run;
let openOsc: Run;
let piped: { stdout: string; status: number | null };

const typed = (text: string): Spec[] => [{ send: text }];
const strip: Spec = { until: "❯ ", after: 200 };

beforeAll(async () => {
  [darkBel, darkSt, lightRun, none, noColor, split, mixed, altBracket, openOsc] = await Promise.all([
    go([strip, send(dark), ...typed("go"), ...turn, ...finish]),
    go([strip, send(darkST), ...typed("go"), ...turn, ...finish]),
    go([strip, send(light), ...typed("go"), ...turn, ...finish]),
    go([strip, ...typed("go"), ...turn, ...finish]),
    go([strip, ...typed("go"), ...turn, ...finish], ["NO_COLOR=1"]),
    go([strip, send("g"), send("\x1b]11;rgb:00"), send("00/0000/"), send("0000\x07"), send("o"), { after: 300 }, ...turn, ...finish]),
    go([strip, send(`g${dark}o`), { after: 300 }, ...turn, ...finish]),
    go([strip, send("\x1b]"), send("hi"), ...turn, ...finish]),
    go([strip, send("\x1b]11;rgb:00"), { after: 400 }, send("hi"), ...turn, ...finish]),
  ]);
  const h = await createHarness([reply]);
  hs.push(h);
  const p = await h.run(["-p", "go"], { timeoutMs: 15000 });
  piped = { stdout: p.stdout, status: p.status };
}, 120000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) {
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    if (dir) {
      mkdirSync(join(base, String(i)), { recursive: true });
      for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, String(i), f));
    }
    await h.cleanup(join(base, String(i)));
  }
}, 60000);

const count = (s: string, part: string) => s.split(part).length - 1;
const firstStripMs = (r: D) => {
  const at = Buffer.from(r.stdout).indexOf("❯");
  const chunk = r.chunks.find(([len]) => len > at);
  return chunk ? chunk[1] * 1000 : Infinity;
};
const rows = (r: D, mark: number) => {
  const v = screen(Buffer.from(r.stdout).subarray(0, r.marks[mark]).toString(), 100, 46);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v.lines;
};
const userMessage = (c: Run) => {
  const messages = JSON.parse(c.h.server.requests[0]!.body).messages as { role: string; content: unknown }[];
  return messages.filter((m) => m.role === "user").at(-1)!.content;
};

test("all runs finished their steps and exited 0", () => {
  for (const c of [darkBel, darkSt, lightRun, none, noColor, split, mixed, altBracket, openOsc]) expect([c.r.marks.length, c.r.exit]).toEqual([c.steps, 0]);
  expect(piped.status).toBe(0);
});

test("the background query ESC]11;?BEL is written exactly once at start on a colour TTY", () => {
  for (const c of [darkBel, darkSt, lightRun, none, split, mixed]) expect(count(c.r.stdout, query), JSON.stringify(c.r.stdout.slice(0, 80))).toBe(1);
  expect(Buffer.from(none.r.stdout).indexOf(query)).toBeLessThan(Buffer.from(none.r.stdout).indexOf("❯"));
});

test("no query under NO_COLOR and none when stdout is not a TTY", () => {
  expect(noColor.r.stdout.includes("\x1b]11")).toBe(false);
  expect(piped.stdout.includes("\x1b]")).toBe(false);
  expect(piped.stdout).toBe("see `code` and [docs](https://e.co) now\n\n");
});

test("startup does not wait for a reply: with none given the strip is drawn within 2 seconds of the first byte", () => {
  expect(firstStripMs(none.r)).toBeLessThan(2000);
  expect(none.r.stdout.includes(query)).toBe(true);
});

test("a dark reply rgb:0000/0000/0000 ended by BEL switches later code and link text to 256-colour 111", () => {
  const out = darkBel.r.stdout;
  expect(out.includes("\x1b[38;5;111mcode\x1b[39m")).toBe(true);
  expect(out.includes("\x1b[38;5;111m\x1b[4mdocs\x1b[24m\x1b[39m")).toBe(true);
  expect(out.includes("\x1b[38;5;63m")).toBe(false);
});

test("a dark reply ended by ST switches later code and link text to 256-colour 111", () => {
  const out = darkSt.r.stdout;
  expect(out.includes("\x1b[38;5;111mcode\x1b[39m")).toBe(true);
  expect(out.includes("\x1b[38;5;111m\x1b[4mdocs\x1b[24m\x1b[39m")).toBe(true);
  expect(out.includes("\x1b[38;5;63m")).toBe(false);
});

test("a light reply rgb:ffff/ffff/ffff keeps 63", () => {
  const out = lightRun.r.stdout;
  expect(out.includes("\x1b[38;5;63mcode\x1b[39m")).toBe(true);
  expect(out.includes("\x1b[38;5;111m")).toBe(false);
});

test("no reply keeps 63, and NO_COLOR draws no colour at all", () => {
  expect(none.r.stdout.includes("\x1b[38;5;63mcode\x1b[39m")).toBe(true);
  expect(none.r.stdout.includes("\x1b[38;5;111m")).toBe(false);
  expect(/\x1b\[[\d;]*m/.test(noColor.r.stdout)).toBe(false);
});

test("the reply bytes never reach the strip or the sent message: whole, ended by ST, split across reads, or mixed with typed keys", () => {
  for (const [name, c, at] of [["bel", darkBel, 3], ["st", darkSt, 3], ["split", split, 7], ["mixed", mixed, 3]] as const) {
    const before = rows(c.r, at);
    expect(before.at(-3), name).toBe("❯ go");
    for (const l of rows(c.r, c.r.marks.length - 1)) expect(/rgb:|\]11|0000\/|\x1b\\/.test(l), `${name}: ${l}`).toBe(false);
    expect(userMessage(c), name).toBe("go");
  }
  for (const c of [darkBel, darkSt, split, mixed]) expect(c.r.stdout.includes("rgb:")).toBe(false);
});

test("Alt+] then 'hi' and Enter sends hi and does not freeze the input", () => {
  expect(String(userMessage(altBracket)).replace(/^\]/, "")).toBe("hi");
  expect(altBracket.r.exit).toBe(0);
});

test("a never-terminated OSC 11 prefix does not hold later keys: 'hi' and Enter still send hi", () => {
  expect(String(userMessage(openOsc)).endsWith("hi")).toBe(true);
  expect(openOsc.r.exit).toBe(0);
});
