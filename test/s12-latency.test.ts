import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S12", process.env.EVIDENCE_VERSION ?? "local", "t3", "latency");
const cols = 100;
const rows = 46;
const limitMs = 100;
const lineCount = 300;
const reply = Array.from({ length: lineCount }, (_, i) => `row ${String(i + 1).padStart(3, "0")}\n`).join("");
const eventBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const script = (): Step => {
  const pieces = reply.match(/[\s\S]{1,4}/g)!;
  let sum = 0;
  return { text: pieces, split: pieces.slice(0, -1).map((p) => (sum += eventBytes(p))), gapMs: 8 };
};
const slowKeys = "0123456789";
const fastKeys = "abcdefghijklmnopqrstuvwxyz0123";
const start = [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "row 001" }];
const finish = [{ after: 300, send: "\x03" }, { after: 300, send: "\x03" }];
const stepsSlow = [...start, ...[...slowKeys].map((k) => ({ after: 200, send: k })), ...finish];
const stepsFast = [...start, ...[...fastKeys].map((k) => ({ after: 5, send: k })), { after: 300 }, ...finish];
const firstKey = start.length;

const hs: H[] = [];
const run = async (steps: object[]) => {
  const h = await createHarness([script()]);
  hs.push(h);
  return drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, timeoutMs: 40000, steps });
};
let slow: D;
let fast: D;
const latencies: (number | null)[] = [];
let fastSpreadMs = 0;

const stripRow = (r: D, offset: number) => {
  const bytes = Buffer.from(r.stdout);
  const end = bytes.toString("latin1").lastIndexOf("\x1b[?2026l", offset - 8);
  const lines = screen(bytes.subarray(0, end < 0 ? 0 : end + 8).toString(), cols, rows).lines;
  while (lines.length && lines.at(-1) === "") lines.pop();
  return lines.slice(-4).find((l) => l.startsWith("❯"));
};

const latency = (r: D, mark: number, typed: string) => {
  const chunks = r.chunks;
  let sent = 0;
  while (sent + 1 < chunks.length && chunks[sent + 1][0] <= mark) sent++;
  let hi = sent;
  while (hi + 1 < chunks.length && chunks[hi + 1][1] <= chunks[sent][1] + 0.2) hi++;
  const shown = (i: number) => stripRow(r, chunks[i][0])?.startsWith(`❯ ${typed}`) === true;
  if (!shown(hi)) return null;
  let lo = sent + 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (shown(mid)) hi = mid;
    else lo = mid + 1;
  }
  return Math.round((chunks[lo][1] - chunks[sent][1]) * 1000);
};

beforeAll(async () => {
  slow = await run(stepsSlow);
  for (const [i] of [...slowKeys].entries()) latencies.push(latency(slow, slow.marks[firstKey + i], slowKeys.slice(0, i + 1)));
  fast = await run(stepsFast);
  const at = (mark: number) => fast.chunks.filter((c) => c[0] <= mark).at(-1)![1];
  fastSpreadMs = Math.round((at(fast.marks[firstKey + fastKeys.length - 1]) - at(fast.marks[firstKey])) * 1000);
}, 120000);

afterAll(async () => {
  const errors: unknown[] = [];
  for (const [i, h] of hs.entries()) {
    const out = join(base, String(i));
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    mkdirSync(out, { recursive: true });
    if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    if (i === 0) writeFileSync(join(out, "latency.json"), JSON.stringify({ limitMs, latencies }));
    await h.cleanup(out).catch((e) => errors.push(e));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

test("both runs finished their steps and exited 0", () => {
  expect([slow.marks.length, slow.exit, fast.marks.length, fast.exit]).toEqual([stepsSlow.length, 0, stepsFast.length, 0]);
});

test(`10 keys 200 ms apart each show in the strip within ${limitMs} ms while the reply streams`, () => {
  console.log(`latency per key (ms): ${latencies.join(", ")}; limit ${limitMs}`);
  expect(slow.stdout.slice(0, slow.marks[firstKey + slowKeys.length - 1]).includes("row 300")).toBe(false);
  expect(latencies).toHaveLength(slowKeys.length);
  for (const [i, ms] of latencies.entries()) {
    expect(ms, `key ${i + 1} did not show within 200 ms`).not.toBeNull();
    expect(ms!, `key ${i + 1}`).toBeLessThanOrEqual(limitMs);
  }
});

test("30 keys in about 300 ms all appear in the strip, in order, while the reply streams", () => {
  console.log(`30 keys sent over ${fastSpreadMs} ms`);
  const last = fast.marks[firstKey + fastKeys.length];
  expect(fast.stdout.slice(0, last).includes("row 300")).toBe(false);
  expect(stripRow(fast, last)).toBe(`❯ ${fastKeys}`);
});
