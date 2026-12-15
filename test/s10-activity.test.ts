import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Spec = { until?: string; after?: number; send?: string };

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "activity");
const spin = "[⠀-⣿]";
const busy: Step = { status: 503, headers: { "retry-after": "1" }, body: '{"error":{"message":"busy"}}' };
const frameBytes = (delta: object) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
const reasoning = "think ".repeat(200);
const start: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }];
const finish: Spec[] = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];

const hs: H[] = [];
const run = async (script: Step[], steps: Spec[], cols = 100, rows = 46) => {
  const h = await createHarness(script);
  hs.push(h);
  return drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, timeoutMs: 40000, steps });
};
const upto = (r: D, m?: number) => Buffer.from(r.stdout).subarray(0, m ?? Buffer.byteLength(r.stdout)).toString();
const view = (r: D, m: number | undefined, cols = 100, rows = 46) => {
  const lines = screen(upto(r, m), cols, rows).lines;
  while (lines.length && lines.at(-1) === "") lines.pop();
  return lines;
};
const activity = (lines: string[]) => {
  const n = lines.length;
  return { row: lines[n - 5] ?? "", gap: lines[n - 6], rule: lines[n - 4], all: lines.filter((l) => new RegExp(`^ {2}${spin} `, "u").test(l)) };
};
const rowsSeen = (r: D, cols = 100, rows = 46) => {
  const out = new Set<string>();
  const bounds = [...r.stdout.matchAll(/\x1b\[\?2026l/g)].map((m) => Buffer.byteLength(r.stdout.slice(0, m.index! + m[0].length)));
  for (const b of bounds) for (const l of view(r, b, cols, rows)) if (new RegExp(`^ {2}${spin} `, "u").test(l)) out.add(l.replace(new RegExp(`^ {2}${spin} `, "u"), ""));
  return out;
};

let waiting: D;
let retries: D;
let empty: D;
let thinking: D;
let writing: D;
let narrow: D;

beforeAll(async () => {
  waiting = await run([{ text: "answer", delayMs: 800 }], [...start, { after: 300 }, { until: "answer", after: 200 }, ...finish]);
  retries = await run([busy, busy, { text: "fine" }], [...start, { until: "retry 1 of 4" }, { until: "retry 2 of 4" }, { until: "fine", after: 300 }, ...finish]);
  empty = await run([{}, { text: "fine" }], [...start, { until: "fine", after: 300 }, ...finish]);
  thinking = await run([{ reasoning, text: "answer", split: [frameBytes({ reasoning })], gapMs: 800 }], [...start, { after: 400 }, { until: "answer", after: 200 }, ...finish]);
  const parts = ["first part of a line", " finishes here\nsecond line\n"];
  writing = await run([{ text: parts, split: [frameBytes({ content: parts[0] })], gapMs: 900 }], [...start, { until: "first part of a line" }, { after: 300 }, { until: "second line", after: 300 }, ...finish]);
  narrow = await run([busy, { text: "fine" }], [...start, { until: "the model" }, { after: 200 }, { until: "fine", after: 300 }, ...finish], 30, 20);
}, 240000);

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

test("every run finished its steps and exited 0", () => {
  expect([waiting, retries, empty, thinking, writing, narrow].map((r) => [r.exit, r.marks.length])).toEqual([
    [0, 3 + 2 + 2],
    [0, 3 + 3 + 2],
    [0, 3 + 1 + 2],
    [0, 3 + 2 + 2],
    [0, 3 + 3 + 2],
    [0, 3 + 3 + 2],
  ]);
});

test("path 8: before the first byte the row reads '⠋ waiting for the model…', dim, one row after a blank row above the strip", () => {
  const a = activity(view(waiting, waiting.marks[3]));
  expect(a.row).toMatch(new RegExp(`^ {2}${spin} waiting for the model…$`, "u"));
  expect(a.gap).toBe("");
  expect(/^─+$/.test(a.rule!)).toBe(true);
  expect(a.all.length).toBe(1);
  expect(a.row).toBe(a.row.toLowerCase());
  expect(upto(waiting, waiting.marks[3])).toMatch(new RegExp(`\\x1b\\[2m {2}${spin} waiting for the model…`, "u"));
});

test("path 8: during a 503 with retry-after 1 the row reads 'the model server is busy (503), retry 1 of 4 in 1s', then 'retry 2 of 4 in 1s'", () => {
  const first = activity(view(retries, retries.marks[3]));
  expect(first.row).toMatch(new RegExp(`^ {2}${spin} the model server is busy \\(503\\), retry 1 of 4 in 1s$`, "u"));
  const second = activity(view(retries, retries.marks[4]));
  expect(second.row).toMatch(new RegExp(`^ {2}${spin} the model server is busy \\(503\\), retry 2 of 4 in 1s$`, "u"));
  for (const a of [first, second]) {
    expect(a.gap).toBe("");
    expect(a.all.length).toBe(1);
    expect(a.row).toBe(a.row.toLowerCase());
    expect(stringWidth(a.row)).toBeLessThanOrEqual(100);
  }
  expect(upto(retries, retries.marks[3])).toMatch(new RegExp(`\\x1b\\[2m {2}${spin} the model server is busy`, "u"));
});

test("path 8: the retry number counts retries and never passes 4 of 4", () => {
  const seen = [...rowsSeen(retries)].map((l) => /retry (\d) of (\d)/.exec(l)).filter(Boolean);
  expect(seen.length).toBeGreaterThan(0);
  for (const m of seen) expect([Number(m![1]) <= 4, m![2]]).toEqual([true, "4"]);
});

test("path 8: an empty reply retried without a code keeps 'waiting for the model…' and never shows a busy line", () => {
  const seen = [...rowsSeen(empty)];
  expect(seen).toContain("waiting for the model…");
  expect(seen.filter((l) => /busy|retry|\(\d{3}\)/.test(l))).toEqual([]);
});

test("path 8: while reasoning streams the row reads 'thinking… N tokens'", () => {
  const a = activity(view(thinking, thinking.marks[3]));
  expect(a.row).toMatch(new RegExp(`^ {2}${spin} thinking… \\d+(\\.\\d+)?k? tokens$`, "u"));
  expect(a.gap).toBe("");
  expect(a.all.length).toBe(1);
});

test("path 8: while text streams the row reads 'writing…' and the live block starts with the same '● ' as when committed", () => {
  const live = view(writing, writing.marks[4]);
  const a = activity(live);
  expect(a.row).toMatch(new RegExp(`^ {2}${spin} writing…$`, "u"));
  expect(a.gap).toBe("");
  expect(a.all.length).toBe(1);
  expect(live.some((l) => l.startsWith("● first part of a line"))).toBe(true);
  const done = view(writing, undefined);
  expect(done.some((l) => l.startsWith("● first part of a line finishes here"))).toBe(true);
  expect(done.filter((l) => l.includes("first part")).length).toBe(1);
});

test("path 8: the activity row is the only spinner on screen at every sampled frame", () => {
  for (const r of [waiting, retries, thinking, writing]) {
    const bounds = [...r.stdout.matchAll(/\x1b\[\?2026l/g)].map((m) => Buffer.byteLength(r.stdout.slice(0, m.index! + m[0].length)));
    for (const b of bounds.filter((_, i) => i % 3 === 0)) {
      const spinners = view(r, b).filter((l) => new RegExp(`${spin}`, "u").test(l));
      expect(spinners.length, JSON.stringify(spinners)).toBeLessThanOrEqual(1);
    }
  }
});

test("path 8: at 30 columns the retry row is cut with '…' to one row", () => {
  const lines = view(narrow, narrow.marks[4], 30, 20);
  const a = activity(lines);
  expect(a.row).toMatch(new RegExp(`^ {2}${spin} the model.*…$`, "u"));
  expect(stringWidth(a.row)).toBeLessThanOrEqual(30);
  expect(a.gap).toBe("");
  expect(a.all.length).toBe(1);
});

const answer = "There are 3 files here.";
const types = ["text", "reasoning", "tool_start", "tool_end", "status", "retry", "notice", "error", "done"];
const keysByType = (events: any[]) => {
  const out = new Map<string, string>();
  for (const e of events) if (e.type !== "retry" && !out.has(e.type)) out.set(e.type, Object.keys(e).sort().join(","));
  return out;
};

test("path 8: a -p --json run through a 503 holds a retry event with status 503 and changes no other event", async () => {
  const plain = await createHarness([{ text: answer }]);
  hs.push(plain);
  const baseline = (await plain.run(["-p", "go", "--json"], { timeoutMs: 15000 })).stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const h = await createHarness([{ status: 503, headers: { "retry-after": "1" }, body: "busy" }, { text: answer }]);
  hs.push(h);
  const r = await h.run(["-p", "go", "--json"], { timeoutMs: 20000 });
  expect(r.status).toBe(0);
  const events = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  for (const e of events) expect(types).toContain(e.type);
  const retry = events.filter((e) => e.type === "retry");
  expect(retry).toHaveLength(1);
  expect(retry[0]).toMatchObject({ type: "retry", kind: "retryable", attempt: 1, status: 503 });
  expect(Object.keys(retry[0]).sort()).toEqual(["attempt", "kind", "status", "type", "waitMs"]);
  expect(events.at(-1)).toMatchObject({ type: "done", reply: answer });
  for (const [type, keys] of keysByType(events)) expect(keys, type).toBe(keysByType(baseline).get(type));
}, 40000);

test("path 8: an empty reply's --json retry event has no status", async () => {
  const h = await createHarness([{}, { text: answer }]);
  hs.push(h);
  const r = await h.run(["-p", "go", "--json"], { timeoutMs: 20000 });
  expect(r.status).toBe(0);
  const retry = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "retry");
  expect(retry.length).toBeGreaterThan(0);
  expect(retry[0].kind).toBe("empty");
  expect("status" in retry[0]).toBe(false);
}, 40000);

test("path 8: headless text output through a 503 is the reply and nothing else on stdout", async () => {
  const h = await createHarness([{ status: 503, headers: { "retry-after": "1" }, body: "busy" }, { text: answer }]);
  hs.push(h);
  const r = await h.run(["-p", "go"], { timeoutMs: 20000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(r.stdout + r.stderr).not.toMatch(/"status"|503/);
}, 40000);
