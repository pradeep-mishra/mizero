import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "compact");
const headings = ["Goal", "Constraints", "Done", "In progress", "Decisions", "Next steps", "Critical context"];
const summaryReply = `${headings.map((x, i) => `## ${x}\nitem ${i} /tmp/s10-${i}.txt`).join("\n\n")}\n\n`;
const command = "head -c 4000 /dev/zero | tr '\\0' x";
const call = (id: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Fill output" }) });
const small = { prompt_tokens: 1000, completion_tokens: 1 };
const script: Step[] = [
  { toolCalls: [call("s1")], usage: small, delayMs: 1500 },
  ...Array.from({ length: 25 }, (_, i) => ({ toolCalls: [call(`s${i + 2}`)], usage: small })),
  { text: "ready", usage: { prompt_tokens: 48200, completion_tokens: 1 } },
  { text: summaryReply, usage: small },
  { text: "after", usage: { prompt_tokens: 6000, completion_tokens: 1 } },
];
const steps = [
  { until: "❯ ", send: "go" },
  { after: 200, send: "\r" },
  { after: 300, send: "/compact" },
  { after: 100, send: "\r" },
  { until: "compacted the conversation", after: 600 },
  { after: 300, send: "next?" },
  { after: 200, send: "\r" },
  { until: "● after", after: 600 },
  { after: 300, send: "/exit" },
  { after: 200, send: "\r" },
];

let h: H;
let r: D;

beforeAll(async () => {
  h = await createHarness(script);
  r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: 100, rows: 30, steps, timeoutMs: 60000 });
}, 120000);

afterAll(async () => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  if (dir) {
    mkdirSync(base, { recursive: true });
    for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, f));
  }
  await h?.cleanup(base);
}, 30000);

const figure = (lines: string[]) => {
  const status = lines.findLast((l) => /\/400k/.test(l)) ?? "";
  const m = /(?:esc to stop · )?([\d.]+)(k?)\/400k/.exec(status);
  return m ? Math.round(Number(m[1]) * (m[2] ? 1000 : 1)) : NaN;
};
const at = (m: number) => screen(Buffer.from(r.stdout).subarray(0, m).toString(), 100, 30).lines;

test("every step fired and the compaction ran", () => {
  expect([r.marks.length, r.exit]).toEqual([steps.length, 0]);
  expect(r.stdout).toContain("compacted the conversation");
});

test("the turn before /compact showed the 48.2k figure", () => {
  const notice = Buffer.byteLength(r.stdout.slice(0, r.stdout.indexOf("compacted the conversation")));
  expect(Buffer.from(r.stdout).subarray(0, notice).toString()).toContain("48.2k/400k");
});

test("after /compact the status context figure is the post-compaction estimate, below 48.2k, never the stale 48.2k", () => {
  const from = Buffer.byteLength(r.stdout.slice(0, r.stdout.indexOf("compacted the conversation")));
  const after = Buffer.from(r.stdout).subarray(from, r.marks[5]).toString();
  expect(after).not.toContain("48.2k");
  const n = figure(at(r.marks[5]!));
  expect(Number.isNaN(n)).toBe(false);
  expect(n).toBeGreaterThan(0);
  expect(n).toBeLessThan(48200);
});

test("the next usage replaces the estimate", () => {
  const n = figure(at(r.marks[7]!));
  expect(n).toBe(6000);
  const end = screen(r.stdout, 100, 30).lines;
  expect(end.some((l) => l.includes("48.2k"))).toBe(false);
});
