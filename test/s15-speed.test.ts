import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Measured = { frames: { count: number; median: number; max: number }[]; latencies: (number | null)[]; startupMs: number };

const base = join(".ril", "evidence", "S19", process.env.EVIDENCE_VERSION ?? "local", "t4", "speed");
const binaries = {
  ts: process.env.MIZERO_TS_BIN ?? "",
  rust: process.env.MIZERO_RUST_BIN || process.env.MIZERO_BIN!,
};
const rows = 46;
const byteLimit = 1024;
const latencyLimitMs = 100;
const lineCount = 300;
const reply = Array.from({ length: lineCount }, (_, i) => `row ${String(i + 1).padStart(3, "0")}\n`).join("");
const eventBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const script = (gapMs: number): Step => {
  const pieces = reply.match(/[\s\S]{1,4}/g)!;
  let sum = 0;
  return { text: pieces, split: pieces.slice(0, -1).map((p) => (sum += eventBytes(p))), gapMs };
};
const slowKeys = "0123456789";
const start = [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "row 001" }];
const byteSteps = [...start, { until: `row ${lineCount}`, after: 500 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const latencySteps = [...start, ...[...slowKeys].map((k) => ({ after: 200, send: k })), { after: 300, send: "\x03" }, { after: 300, send: "\x03" }];
const firstKey = start.length;
const byteCases = [{ name: "100 columns", cols: 100 }, { name: "300 columns", cols: 300 }];

const hs: [string, string, H][] = [];
const kept: [string, D][] = [];
const measured = {} as Record<"ts" | "rust", Measured>;

const run = async (which: string, label: string, bin: string, gapMs: number, cols: number, steps: object[]) => {
  const h = await createHarness([script(gapMs)]);
  hs.push([which, label, h]);
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", bin], cols, rows, timeoutMs: 40000, steps });
  kept.push([`${which}-${label}`, r]);
  return r;
};

const syncFrameSizes = (r: D) => {
  const latin = Buffer.from(r.stdout).toString("latin1");
  return [...latin.matchAll(/\x1b\[\?2026h[\s\S]*?\x1b\[\?2026l/g)]
    .map((m) => ({ start: m.index!, end: m.index! + m[0].length }))
    .filter((f, i) => i > 0 && f.start >= r.marks[1]! && f.end <= r.marks[3]!)
    .map((f) => f.end - f.start);
};

const stripRow = (r: D, cols: number, offset: number) => {
  const bytes = Buffer.from(r.stdout);
  const end = bytes.toString("latin1").lastIndexOf("\x1b[?2026l", offset - 8);
  const lines = screen(bytes.subarray(0, end < 0 ? 0 : end + 8).toString(), cols, rows).lines;
  while (lines.length && lines.at(-1) === "") lines.pop();
  return lines.slice(-4).find((l) => l.startsWith("❯"));
};

const latency = (r: D, cols: number, mark: number, typed: string) => {
  const chunks = r.chunks;
  let sent = 0;
  while (sent + 1 < chunks.length && chunks[sent + 1]![0] <= mark) sent++;
  let hi = sent;
  while (hi + 1 < chunks.length && chunks[hi + 1]![1] <= chunks[sent]![1] + 0.2) hi++;
  const shown = (i: number) => stripRow(r, cols, chunks[i]![0])?.startsWith(`❯ ${typed}`) === true;
  if (!shown(hi)) return null;
  let lo = sent + 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (shown(mid)) hi = mid;
    else lo = mid + 1;
  }
  return Math.round((chunks[lo]![1] - chunks[sent]![1]) * 1000);
};

const startupMs = (r: D) => {
  const text = Buffer.from(r.stdout);
  const at = text.indexOf("❯ ");
  const chunk = r.chunks.find((c) => c[0] > at);
  return Math.round(chunk![1] * 1000);
};

beforeAll(async () => {
  if (!binaries.ts || binaries.ts === binaries.rust) throw new Error("MIZERO_TS_BIN must name a real TS binary, different from the Rust binary under test");
  for (const which of ["ts", "rust"] as const) {
    const bin = binaries[which];
    const frames: Measured["frames"] = [];
    for (const c of byteCases) {
      const r = await run(which, `bytes-${c.cols}`, bin, 2, c.cols, byteSteps);
      const sizes = syncFrameSizes(r).sort((a, b) => a - b);
      frames.push({ count: sizes.length, median: sizes[Math.floor(sizes.length / 2)] ?? 0, max: sizes.at(-1) ?? 0 });
    }
    const slow = await run(which, "latency", bin, 8, 100, latencySteps);
    const latencies = [...slowKeys].map((_, i) => latency(slow, 100, slow.marks[firstKey + i]!, slowKeys.slice(0, i + 1)));
    measured[which] = { frames, latencies, startupMs: startupMs(slow) };
  }
}, 280000);

afterAll(async () => {
  const errors: unknown[] = [];
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, "numbers.json"), JSON.stringify({ byteLimit, latencyLimitMs, cases: byteCases.map((c) => c.name), ...measured }, null, 2));
  for (const [which, label, h] of hs) {
    const out = join(base, which, label);
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    mkdirSync(out, { recursive: true });
    if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out).catch((e) => errors.push(e));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 90000);

test("every run on both binaries finished its steps and exited 0", () => {
  expect(kept.map(([name, r]) => [name, r.exit])).toEqual(kept.map(([name]) => [name, 0]));
  expect(kept).toHaveLength(6);
});

test("the S12 byte numbers on the Rust binary: every token and commit frame under 1,024 bytes at 100 and 300 columns", () => {
  console.log(`bytes per frame, ts: ${JSON.stringify(measured.ts.frames)}; rust: ${JSON.stringify(measured.rust.frames)}`);
  for (const [i, c] of byteCases.entries()) {
    expect(measured.rust.frames[i]!.count, c.name).toBeGreaterThan(lineCount);
    expect(measured.rust.frames[i]!.max, c.name).toBeLessThan(byteLimit);
  }
});

test("the S12 latency numbers on the Rust binary: each of 10 keys 200 ms apart shows within 100 ms while the reply streams", () => {
  console.log(`latency per key (ms), ts: ${measured.ts.latencies.join(", ")}; rust: ${measured.rust.latencies.join(", ")}; startup to first prompt (ms, reported only), ts: ${measured.ts.startupMs}; rust: ${measured.rust.startupMs}`);
  expect(measured.rust.latencies).toHaveLength(slowKeys.length);
  for (const [i, ms] of measured.rust.latencies.entries()) {
    expect(ms, `key ${i + 1} did not show within 200 ms`).not.toBeNull();
    expect(ms!, `key ${i + 1}`).toBeLessThanOrEqual(latencyLimitMs);
  }
});

test("both binaries' numbers and the startup time are in the evidence file", () => {
  expect(measured.ts.startupMs).toBeGreaterThan(0);
  expect(measured.rust.startupMs).toBeGreaterThan(0);
  expect(measured.ts.frames).toHaveLength(byteCases.length);
});
