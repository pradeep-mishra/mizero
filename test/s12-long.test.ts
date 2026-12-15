import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S12", process.env.EVIDENCE_VERSION ?? "local", "t3", "long");
const cols = 100;
const rows = 46;
const lineCount = 5000;
const label = (i: number) => `row ${String(i).padStart(4, "0")}`;
const script = (): Step => {
  const lines = Array.from({ length: lineCount }, (_, i) => `${label(i + 1)}\n`);
  const eventBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
  let sum = 0;
  return { text: lines, split: lines.slice(0, -1).map((l) => (sum += eventBytes(l))), gapMs: 1 };
};
const steps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: label(lineCount), after: 1500 },
  { send: "x" },
  { after: 500 },
  { send: "\x03" },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];

let h: H;
let r: D;
let streamMs = 0;

beforeAll(async () => {
  h = await createHarness([script()]);
  r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, timeoutMs: 120000, steps });
  const bytes = Buffer.from(r.stdout);
  const last = bytes.toString("latin1").indexOf(label(lineCount));
  const sentAt = r.chunks.find((c) => c[0] >= r.marks[1])![1];
  const doneAt = r.chunks.find((c) => c[0] > last)![1];
  streamMs = Math.round((doneAt - sentAt) * 1000);
}, 180000);

afterAll(async () => {
  const out = join(base, "0");
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  mkdirSync(out, { recursive: true });
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
  writeFileSync(join(out, "stream.json"), JSON.stringify({ lineCount, streamMs }));
  await h.cleanup(out);
}, 60000);

test("the run finished its steps and /exit exits 0", () => {
  expect([r.marks.length, r.exit]).toEqual([steps.length, 0]);
});

test("a 5,000-line reply ends with the strip's last four rows intact, no activity line, and the typed key shown", () => {
  console.log(`${lineCount}-line reply streamed in ${streamMs} ms`);
  const lines = screen(Buffer.from(r.stdout).subarray(0, r.marks[4]).toString(), cols, rows).lines;
  while (lines.length && lines.at(-1) === "") lines.pop();
  const tail = lines.slice(-4);
  expect(tail[0]).toMatch(/^─+$/);
  expect(tail[1]).toBe("❯ x");
  expect(tail[2]).toMatch(/^─+$/);
  expect(tail[3]).toContain("/400k");
  expect(lines.slice(-12).some((l) => /[⠀-⣿]|esc to stop/u.test(l))).toBe(false);
  expect(lines.join("\n")).toContain(label(lineCount));
});
