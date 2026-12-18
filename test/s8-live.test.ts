import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S18", process.env.EVIDENCE_VERSION ?? "local", "t3");
const cols = 100;
const rows = 30;
const term = { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows };
const frame = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const stall: Step = { text: ["partial words here", " and the tail"], split: [frame("partial words here")], gapMs: 6000 };

const keystroke = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "partial words here" },
  { after: 400, send: "k" },
  { after: 500 },
  { after: 200, send: "\x1b" },
  { after: 300, send: "\x7f" },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];
const escape = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "writing…" },
  { after: 300, send: "\x1b" },
  { after: 400 },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];

const hs: H[] = [];
let typed: D;
let stopped: D;

beforeAll(async () => {
  const a = await createHarness([{ ...stall }]);
  hs.push(a);
  typed = await drive(a, { ...term, steps: keystroke, timeoutMs: 20000 });
  const b = await createHarness([{ ...stall }]);
  hs.push(b);
  stopped = await drive(b, { ...term, steps: escape, timeoutMs: 20000 });
}, 90000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) {
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    const out = join(base, String(i));
    if (dir) {
      mkdirSync(out, { recursive: true });
      for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    }
    await h.cleanup(out);
  }
}, 60000);

const view = (r: D, upTo: number) => {
  const v = screen(Buffer.from(r.stdout).subarray(0, r.marks[upTo]).toString(), cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v;
};

test("every step fired in both runs and both exit 0", () => {
  expect([typed.marks.length, typed.exit, stopped.marks.length, stopped.exit]).toEqual([keystroke.length, 0, escape.length, 0]);
});

test("a stalled stream then a keystroke: the keystroke is on the input row within 500 ms while the rest of the reply has not arrived", () => {
  const v = view(typed, 4);
  expect(v.lines.some((l) => l.startsWith("❯ k"))).toBe(true);
  expect(v.lines.some((l) => l.includes("partial words here"))).toBe(true);
  expect(Buffer.from(typed.stdout).subarray(0, typed.marks[4]).toString().includes("the tail")).toBe(false);
  expect(v.lines.some((l) => /[⠀-⣿] writing…/u.test(l))).toBe(true);
});

test("an Esc during 'writing…' returns to the strip with the stopped line within 400 ms and the stream ends there", () => {
  const during = view(stopped, 2);
  expect(during.lines.some((l) => /[⠀-⣿] writing…/u.test(l))).toBe(true);
  const after = view(stopped, 4);
  expect(after.lines.some((l) => l.includes("stopped by esc, the reply above is incomplete"))).toBe(true);
  expect(after.lines.some((l) => /[⠀-⣿]/u.test(l) || l.includes("writing…"))).toBe(false);
  expect(after.lines.at(-3)).toBe("❯");
  expect(after.lines.at(-4)).toMatch(/^─+$/);
  expect(after.lines.at(-2)).toMatch(/^─+$/);
  expect(Buffer.from(stopped.stdout).toString().includes("the tail")).toBe(false);
});
