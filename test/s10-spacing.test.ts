import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Spec = { until?: string; after?: number; send?: string };

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "spacing");
const auth401: Step = { status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}' };
const start: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }];
const finish: Spec[] = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];

const tool = (): Step => ({ text: "first part", toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Say hi" }) }] });
const hs: H[] = [];
const go = async (script: Step[], steps: Spec[]) => {
  const h = await createHarness(script);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: 100, rows: 46, timeoutMs: 30000, steps });
  return { h, r };
};
const lines = (c: { r: D }, mark: number) => {
  const l = screen(Buffer.from(c.r.stdout).subarray(0, c.r.marks[mark]).toString(), 100, 46).lines;
  while (l.length && l.at(-1) === "") l.pop();
  return l;
};

let afterError: Awaited<ReturnType<typeof go>>;
let afterModel: Awaited<ReturnType<typeof go>>;
let thought: Awaited<ReturnType<typeof go>>;
let toolThought: Awaited<ReturnType<typeof go>>;
let toolReply: Awaited<ReturnType<typeof go>>;
let early: Awaited<ReturnType<typeof go>>;

beforeAll(async () => {
  [afterError, afterModel, thought, early, toolThought, toolReply] = await Promise.all([
    go([auth401, { text: "fine" }], [...start, { until: "error:", after: 600 }, { send: "again" }, { after: 300, send: "\r" }, { until: "● fine", after: 400 }, ...finish]),
    go([{ text: "fine" }], [{ until: "❯ ", after: 400 }, { send: "/model" }, { after: 300, send: "\r" }, { until: "error:", after: 600 }, { send: "again" }, { after: 300, send: "\r" }, { until: "● fine", after: 400 }, ...finish]),
    go([{ reasoning: "think about it for a while", text: "answer" }], [...start, { until: "● answer", after: 500 }, ...finish]),
    go([{ text: "late", delayMs: 6000 }], [...start, { until: "waiting for the model", after: 300 }, { send: "\x1b" }, { after: 1500 }, ...finish]),
    go([tool(), { reasoning: "think about it for a while", text: "final answer" }], [...start, { until: "● final answer", after: 500 }, ...finish]),
    go([tool(), { text: "final answer" }], [...start, { until: "● final answer", after: 500 }, ...finish]),
  ]);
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

const blanksAbove = (l: string[], i: number) => {
  let n = 0;
  while (i - 1 - n >= 0 && l[i - 1 - n] === "") n++;
  return n;
};

test("every run finished its steps", () => {
  expect([afterError, afterModel, thought, early].map((c) => c.r.marks.length)).toEqual([9, 9, 6, 8]);
});

test("DL 8: exactly one blank row between an error block and the next user bar", () => {
  const l = lines(afterError, afterError.r.marks.length - 1);
  const bar = l.indexOf("❯ again");
  expect(bar).toBeGreaterThan(0);
  expect(l.some((x) => x.startsWith("● error:"))).toBe(true);
  expect(blanksAbove(l, bar)).toBe(1);
  expect(l[bar - 2]).not.toBe("");
});

test("DL 8: exactly one blank row between the '/model' error block and the next user bar", () => {
  const l = lines(afterModel, afterModel.r.marks.length - 1);
  const bar = l.indexOf("❯ again");
  expect(bar).toBeGreaterThan(0);
  expect(l.some((x) => x.startsWith("● error: /model"))).toBe(true);
  expect(blanksAbove(l, bar)).toBe(1);
  expect(l[bar - 2]).not.toBe("");
});

test("DL 8: exactly one blank row between 'thought for N tokens' and the reply", () => {
  const l = lines(thought, thought.r.marks.length - 1);
  const t = l.findIndex((x) => /^thought for \d+ tokens/.test(x));
  expect(t).toBeGreaterThanOrEqual(0);
  expect(l[t + 1]).toBe("");
  expect(l[t + 2]).toBe("● answer");
});

test("DL 31: Esc before any reply row commits no stopped line and leaves the idle strip", () => {
  const l = lines(early, early.r.marks.length - 2);
  expect(l.some((x) => x.includes("stopped by esc"))).toBe(false);
  expect(l.some((x) => /^[⠀-⣿] /u.test(x))).toBe(false);
  expect(l.at(-3)).toBe("❯");
  expect(early.r.stdout.includes("stopped by esc")).toBe(false);
  expect(early.r.exit).toBe(0);
});

const toolRows = (l: string[]) => {
  const a = l.indexOf("● first part");
  const b = l.findIndex((x) => x.startsWith("● Say hi"));
  const c = l.findIndex((x) => /^ {2}\[exit 0, /.test(x));
  expect([a, b, c].every((k) => k >= 0), JSON.stringify(l)).toBe(true);
  return { a, b, c };
};

test("DL 8: exactly one blank row between a reply and the tool block, and between the tool block and the thought line", () => {
  const l = lines(toolThought, toolThought.r.marks.length - 3);
  const { a, b, c } = toolRows(l);
  expect(b - a).toBe(2);
  expect(l[a + 1]).toBe("");
  expect(l[c + 1]).toBe("");
  expect(l[c + 2]).toMatch(/^thought for \d+ tokens/);
  expect(l[c + 3]).toBe("");
  expect(l[c + 4]).toBe("● final answer");
});

test("DL 8: exactly one blank row between the tool block and the next reply", () => {
  const l = lines(toolReply, toolReply.r.marks.length - 3);
  const { a, b, c } = toolRows(l);
  expect(b - a).toBe(2);
  expect(l[c + 1]).toBe("");
  expect(l[c + 2]).toBe("● final answer");
});
