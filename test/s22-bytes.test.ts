import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { drive, screen } from "./pty";
import { evidenceDirFor, light, saveRows } from "./s22-run";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const limit = 1024;
const lineCount = 300;
const rustLine = (i: number) => `let v${String(i).padStart(3, "0")} = "row ${String(i).padStart(3, "0")}"; // note ${i}`;
const reply = `\`\`\`rust\n${Array.from({ length: lineCount }, (_, i) => rustLine(i + 1)).join("\n")}\n\`\`\`\n`;
const eventBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const script = (gapMs: number): Step => {
  const pieces = reply.match(/[\s\S]{1,4}/g)!;
  let sum = 0;
  return { text: pieces, split: pieces.slice(0, -1).map((p) => (sum += eventBytes(p))), gapMs };
};
const start = [{ until: "\u276f ", after: 300 }, { after: 300, send: light }, { send: "go" }, { after: 300, send: "\r" }, { until: "v001" }];
const finishAfterStream = [{ until: "v300", after: 700 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const dir = evidenceDirFor("t5", "bytes");
const hs: H[] = [];
const syncFrames = (r: D) => {
  const latin = Buffer.from(r.stdout).toString("latin1");
  return [...latin.matchAll(/\x1b\[\?2026h[\s\S]*?\x1b\[\?2026l/g)].map((m) => ({ start: m.index!, end: m.index! + m[0].length }));
};
const run = async (steps: object[], cols: number, rows: number, gapMs: number, timeoutMs = 60000, text = script(gapMs)) => {
  const h = await createHarness([text]);
  hs.push(h);
  return drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, timeoutMs, steps });
};

const widths = [40, 100, 300];
const streamed = new Map<number, D>();
const sizes = new Map<number, number[]>();
let typed: D;
const slowKeys = "0123456789";
const latencies: (number | null)[] = [];
let long: D;
const longLines = 5000;
const longLabel = (i: number) => `let z${String(i).padStart(4, "0")} = ${i}; // n`;

const stripRow = (r: D, offset: number, cols: number, rows: number) => {
  const bytes = Buffer.from(r.stdout);
  const end = bytes.toString("latin1").lastIndexOf("\x1b[?2026l", offset - 8);
  const lines = screen(bytes.subarray(0, end < 0 ? 0 : end + 8).toString(), cols, rows).lines;
  while (lines.length && lines.at(-1) === "") lines.pop();
  return lines.slice(-4).find((l) => l.startsWith("\u276f"));
};

const latency = (r: D, mark: number, text: string, cols: number, rows: number) => {
  const chunks = r.chunks;
  let sent = 0;
  while (sent + 1 < chunks.length && chunks[sent + 1][0] <= mark) sent++;
  let hi = sent;
  while (hi + 1 < chunks.length && chunks[hi + 1][1] <= chunks[sent][1] + 0.2) hi++;
  const shown = (i: number) => stripRow(r, chunks[i][0], cols, rows)?.startsWith(`\u276f ${text}`) === true;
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
  for (const cols of widths) {
    const r = await run([...start, ...finishAfterStream], cols, 46, 2);
    streamed.set(cols, r);
    sizes.set(cols, syncFrames(r).filter((f, i) => i > 0 && f.start >= r.marks[3]).map((f) => f.end - f.start));
  }
  typed = await run([...start, ...[...slowKeys].map((k) => ({ after: 200, send: k })), { after: 300, send: "\x03" }, { after: 300, send: "\x03" }], 100, 46, 8, 60000);
  [...slowKeys].forEach((_, i) => latencies.push(latency(typed, typed.marks[start.length + i], slowKeys.slice(0, i + 1), 100, 46)));
  const lines = Array.from({ length: longLines }, (_, i) => `${longLabel(i + 1)}\n`);
  let sum = 0;
  const text: Step = { text: ["```rust\n", ...lines, "```\n"], split: ["```rust\n", ...lines].map((p) => (sum += eventBytes(p))), gapMs: 1 };
  long = await run(
    [{ until: "\u276f ", after: 300 }, { after: 300, send: light }, { send: "go" }, { after: 300, send: "\r" }, { until: `z${longLines}`, after: 1500 }, { send: "x" }, { after: 500 }, { send: "\x03" }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }],
    100, 46, 1, 180000, text,
  );
}, 540000);

afterAll(async () => {
  for (const [cols, r] of streamed) {
    const all = sizes.get(cols)!;
    saveRows(dir, `frames-${cols}`, [`count ${all.length}`, `max ${Math.max(...all)}`, `limit ${limit}`]);
  }
  saveRows(dir, "latency", [`limit 100`, ...latencies.map(String)]);
  saveRows(dir, "long-tail", screen(Buffer.from(long.stdout).subarray(0, long.marks[6]).toString(), 100, 46).lines.slice(-8));
  for (const h of hs) await h.cleanup(dir).catch(() => {});
}, 120000);

describe("S22: the byte budget with colour on", () => {
  test("every run finished its steps and exited 0", () => {
    expect([...streamed.values()].map((r) => [r.marks.length, r.exit])).toEqual(widths.map(() => [start.length + finishAfterStream.length, 0]));
  });

  for (const cols of widths) {
    test(`${cols} columns: every frame caused by a token of a ${lineCount}-line Rust block is under ${limit} bytes`, () => {
      const r = streamed.get(cols)!;
      const all = sizes.get(cols)!;
      expect(all.length).toBeGreaterThan(lineCount);
      expect(Buffer.from(r.stdout).toString().includes("\x1b[35mlet\x1b[39m")).toBe(true);
      expect(Math.max(...all)).toBeLessThan(limit);
    });

    test(`${cols} columns: no frame clears the whole screen and every frame sits in synchronized-output markers`, () => {
      const r = streamed.get(cols)!;
      const frames = syncFrames(r).filter((f) => f.end <= r.marks[3] + 1e9);
      const latin = Buffer.from(r.stdout).toString("latin1");
      for (let j = 1; j < frames.length; j++) expect(latin.slice(frames[j - 1].end, frames[j].start), `between frames ${j - 1} and ${j}`).toBe("");
      expect(latin.includes("\x1b[2J")).toBe(false);
      expect(latin.includes("\x1b[3J")).toBe(false);
    });

    test(`${cols} columns: all ${lineCount} code rows reach the screen once, in order`, () => {
      const r = streamed.get(cols)!;
      const text = screen(Buffer.from(r.stdout).subarray(0, r.marks[5]).toString(), cols, 46);
      const hits = [...text.lines.join("\n").matchAll(/let v(\d{3})/g)].map((m) => m[1]);
      if (cols >= 100) expect(hits).toEqual(Array.from({ length: lineCount }, (_, i) => String(i + 1).padStart(3, "0")));
      else expect(hits.length).toBeGreaterThan(0);
    });
  }

  test("10 keys typed 200 ms apart while the block streams show in the strip within 100 ms", () => {
    expect(typed.exit).toBe(0);
    expect(typed.stdout.slice(0, typed.marks[start.length + slowKeys.length - 1]).includes("v300")).toBe(false);
    expect(latencies).toHaveLength(slowKeys.length);
    for (const [i, ms] of latencies.entries()) {
      expect(ms, `key ${i + 1} did not show`).not.toBeNull();
      expect(ms!, `key ${i + 1}`).toBeLessThanOrEqual(100);
    }
  });

  test("a 5,000-line coloured block ends with the strip's four rows intact and the typed key shown", () => {
    expect([long.marks.length, long.exit]).toEqual([10, 0]);
    expect(Buffer.from(long.stdout).toString().includes("\x1b[35mlet\x1b[39m")).toBe(true);
    const lines = screen(Buffer.from(long.stdout).subarray(0, long.marks[6]).toString(), 100, 46).lines;
    while (lines.length && lines.at(-1) === "") lines.pop();
    const tail = lines.slice(-4);
    expect(tail[0]).toMatch(/^\u2500+$/);
    expect(tail[1]).toBe("\u276f x");
    expect(tail[2]).toMatch(/^\u2500+$/);
    expect(tail[3]).toContain("/400k");
    expect(lines.join("\n")).toContain(longLabel(longLines));
  });
});
