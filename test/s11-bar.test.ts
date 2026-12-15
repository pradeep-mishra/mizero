import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S11", process.env.EVIDENCE_VERSION ?? "local", "t5");
const term = ["TERM=xterm-256color", process.env.MIZERO_BIN!];
const spinner = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";
const short = "fix the failing parse test";
const long = "abcdefghij".repeat(25);
const wide = "字́".repeat(60);

const hs: H[] = [];
let A: D;
let B: D;
let C: D;
let E: D;
let F: D;
let hE: H;
let hF: H;

const keep = (h: H, out: string) => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  if (!dir) return;
  mkdirSync(out, { recursive: true });
  for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

const run = async (script: Step[], steps: object[]) => {
  const h = await createHarness(script);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: term, cols: 100, rows: 46, timeoutMs: 25000, steps: [{ until: "❯ ", after: 400 }, ...steps] });
  return { h, r };
};

const sent = (message: string, wait: object[]) => [{ send: message }, { after: 300, send: "\r" }, ...wait];

beforeAll(async () => {
  A = (await run([{ delayMs: 1500, text: "reply block" }], sent(short, [{ after: 500 }, { until: "reply block", after: 600 }]))).r;
  B = (await run([{ text: "ok" }], sent(long, [{ until: "ok", after: 600 }]))).r;
  C = (await run([{ text: "ok" }], sent(wide, [{ until: "ok", after: 600 }]))).r;
  const empty = await run([], [{ send: "\r" }, { after: 500, send: "\r" }, { after: 500 }]);
  E = empty.r;
  hE = empty.h;
  const parts = ["part one\n", "part two\n", "part three\n"];
  const lengths = parts.map((t) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] })}\n\n`));
  const split = lengths.slice(0, -1).map((_, i) => lengths.slice(0, i + 1).reduce((a, b) => a + b, 0));
  const ahead = await run(
    [{ text: parts, split, gapMs: 900 }, { text: "second reply" }],
    [
      { send: "first" },
      { after: 300, send: "\r" },
      { until: "part one", after: 200 },
      { send: "second" },
      { after: 300, send: "\r" },
      { after: 300 },
      { until: "second reply", after: 500 },
      { after: 600 },
    ],
  );
  F = ahead.r;
  hF = ahead.h;
}, 180000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) {
    keep(h, join(base, String(i)));
    await h.cleanup(join(base, String(i)));
  }
}, 60000);

const bytesTo = (r: D, mark?: number) => Buffer.from(r.stdout).subarray(0, mark === undefined ? undefined : r.marks[mark]).toString();
const view = (r: D, mark: number) => {
  const v = screen(bytesTo(r, mark), 100, 46);
  while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
  return v;
};
const barRows = (bytes: string) =>
  [...bytes.matchAll(/(\x1b\[100m\x1b\[97m|\x1b\[97m\x1b\[100m)([^]*?)(\x1b\[39m\x1b\[49m|\x1b\[49m\x1b\[39m)/g)].map((m) => m[2]!.replace(/\x1b\[[\d;]*m/g, ""));
const count = (bytes: string, code: string) => bytes.split(code).length - 1;
const messages = (h: H, i: number) => (JSON.parse(h.server.requests[i]!.body).messages as { role: string; content: string }[]).filter((m) => m.role === "user" && !m.content.startsWith("[mizero]"));

test("a sent message is one bar row of exactly 100 columns starting ❯ with SGR 100 and 97 opened and 49 and 39 closed, never SGR 0", () => {
  const rows = barRows(bytesTo(A));
  expect(rows).toHaveLength(1);
  expect(rows[0]!.startsWith("❯ " + short)).toBe(true);
  expect(stringWidth(rows[0]!)).toBe(100);
  expect(A.stdout).not.toMatch(/\x1b\[0?m/);
  expect(count(A.stdout, "\x1b[100m")).toBe(1);
  expect(count(A.stdout, "\x1b[97m")).toBe(1);
  expect(view(A, A.marks.length - 1).lines.filter((l) => l === "❯ " + short)).toHaveLength(1);
});

test("one blank row sits between the bar and the activity line", () => {
  const v = view(A, 3);
  const n = v.lines.length;
  expect(n - v.scrollback).toBe(46);
  expect(v.lines[n - 5]).toMatch(new RegExp(`^ {2}${spinner} `, "u"));
  expect(v.lines[n - 6]).toBe("");
  expect(v.lines[0]).toBe("❯ " + short);
  expect(v.lines.slice(1, n - 5).every((l) => l === "")).toBe(true);
  expect(v.lines.slice(1, n - 5).length).toBeGreaterThanOrEqual(1);
});

test("one blank row sits between the bar and the first committed block, never two", () => {
  const v = view(A, A.marks.length - 1);
  const i = v.lines.indexOf("❯ " + short);
  expect(i).toBeGreaterThanOrEqual(0);
  expect(v.lines[i + 1]).toBe("");
  expect(v.lines[i + 2]!.startsWith("●")).toBe(true);
});

test("a 250-character message wraps to rows each 100 wide with the continuation at column 2", () => {
  const rows = barRows(bytesTo(B));
  expect(rows).toHaveLength(3);
  expect(rows.map((r) => stringWidth(r))).toEqual([100, 100, 100]);
  expect(count(B.stdout, "\x1b[100m")).toBe(3);
  const v = view(B, B.marks.length - 1);
  const i = v.lines.indexOf("❯ " + long.slice(0, 98));
  expect(i).toBeGreaterThanOrEqual(0);
  expect(v.lines.slice(i, i + 3)).toEqual(["❯ " + long.slice(0, 98), "  " + long.slice(98, 196), "  " + long.slice(196)]);
  expect(v.lines[i + 3]).toBe("");
  expect(v.lines[i + 4]!.startsWith("●")).toBe(true);
});

test("a message of only wide characters and combining marks gives rows exactly window wide by string-width", () => {
  const rows = barRows(bytesTo(C));
  expect(rows).toHaveLength(2);
  expect(rows.map((r) => stringWidth(r))).toEqual([100, 100]);
  expect(count(C.stdout, "\x1b[100m")).toBe(2);
  expect(rows.map((r) => r.replace(/^(❯ |  )/, "").trimEnd()).join("").replace(/́/g, "")).toBe("字".repeat(60));
});

test("Enter on empty input commits no bar and sends no request", () => {
  expect(count(E.stdout, "\x1b[100m")).toBe(0);
  expect(hE.server.requests).toHaveLength(0);
  const v = view(E, E.marks.length - 1);
  expect(v.lines).toHaveLength(46);
  expect(v.lines.slice(0, 42).every((l) => l === "")).toBe(true);
  expect(v.lines.slice(42, 45).filter((l) => /^─+$|^❯$/.test(l))).toHaveLength(3);
});

test("text typed while a reply streams stays in the strip before Enter", () => {
  const v = view(F, 5);
  expect(v.lines[v.lines.length - 3]).toBe("❯ second");
  expect(count(bytesTo(F, 5), "\x1b[100m")).toBe(1);
});

test("Enter while a reply streams queues the text: the strip clears and no bar appears yet", () => {
  const v = view(F, 6);
  expect(v.lines[v.lines.length - 3]).toBe("❯");
  expect(v.lines).not.toContain("❯ second");
  expect(count(bytesTo(F, 6), "\x1b[100m")).toBe(1);
  expect(v.lines.join("\n")).not.toContain("second reply");
});

test("the queued text is sent after the turn ends, in request order, and shows as a bar", () => {
  expect(hF.server.requests).toHaveLength(2);
  expect(messages(hF, 0).map((m) => m.content)).toEqual(["first"]);
  expect(messages(hF, 1).map((m) => m.content)).toEqual(["first", "second"]);
  expect(barRows(F.stdout).map((r) => r.trimEnd())).toEqual(["❯ first", "❯ second"]);
  const v = view(F, F.marks.length - 1);
  expect(v.lines.indexOf("❯ first")).toBeLessThan(v.lines.findIndex((l) => l.includes("part three")));
  expect(v.lines.findIndex((l) => l.includes("part three"))).toBeLessThan(v.lines.indexOf("❯ second"));
  expect(v.lines[v.lines.length - 3]).toBe("❯");
});
