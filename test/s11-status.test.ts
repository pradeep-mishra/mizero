import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S11", process.env.EVIDENCE_VERSION ?? "local", "t4");
const model = "anthropic/claude-opus-5.5";
const term = ["TERM=xterm-256color", process.env.MIZERO_BIN!];
const widths = [200, 100, 60, 40, 30, 20];
const call = (id: string, args: object): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify(args) }] });
const spinner = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";

const hs: H[] = [];
const works: string[] = [];
const byWidth = new Map<number, D>();
let activity: D;

const keep = (h: H, out: string) => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  if (!dir) return;
  mkdirSync(out, { recursive: true });
  for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

const statusRun = async (cols: number) => {
  const slow: Step = {};
  const h = await createHarness([{ text: "ok-one", usage: { prompt_tokens: 48200, completion_tokens: 40 } }, slow, { text: "done" }]);
  hs.push(h);
  works.push(realpathSync(h.work));
  Object.assign(slow, call("call_1", { command: h.marker, description: "Wait a while", timeout_s: 3 }));
  const r = await drive(h, {
    bin: "env",
    args: term,
    cols,
    rows: 30,
    timeoutMs: 30000,
    steps: [
      { until: "❯ ", after: 400 },
      { send: "one" },
      { after: 300, send: "\r" },
      { until: "ok-one", after: 500 },
      { after: 500 },
      { send: "two" },
      { after: 300, send: "\r" },
      { until: "running", after: 400 },
      { until: "done", after: 500 },
      { send: "/clear" },
      { after: 300, send: "\r" },
      { after: 700 },
    ],
  });
  return r;
};

beforeAll(async () => {
  for (const cols of widths) byWidth.set(cols, await statusRun(cols));
  const h = await createHarness([
    {
      delayMs: 1500,
      reasoning: "r".repeat(400),
      text: ["streamed text\n", "more text\n"],
      split: [
        Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning: "r".repeat(400) } }] })}\n\n`),
        Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning: "r".repeat(400) } }] })}\n\n`) +
          Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "streamed text\n" } }] })}\n\n`),
      ],
      gapMs: 900,
      usage: { prompt_tokens: 100, completion_tokens: 5 },
    },
  ]);
  hs.push(h);
  works.push(realpathSync(h.work));
  activity = await drive(h, {
    bin: "env",
    args: term,
    cols: 100,
    rows: 30,
    timeoutMs: 25000,
    steps: [
      { until: "❯ ", after: 400 },
      { send: "go" },
      { after: 300, send: "\r" },
      { until: "waiting for the model…", after: 100 },
      { until: "thinking… 100 tokens", after: 100 },
      { until: "writing…", after: 100 },
      { until: "more text", after: 800 },
      { after: 500 },
    ],
  });
}, 300000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) {
    keep(h, join(base, String(i)));
    await h.cleanup(join(base, String(i)));
  }
}, 60000);

const bytesTo = (r: D, mark: number) => Buffer.from(r.stdout).subarray(0, r.marks[mark]).toString();
const view = (r: D, mark: number, cols: number) => {
  const v = screen(bytesTo(r, mark), cols, 30);
  while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
  return v;
};
const statusOf = (r: D, mark: number, cols: number) => view(r, mark, cols).lines.at(-1)!;

const fit = (cols: number, work: string, ctx: string, tokens: string, busy: boolean) => {
  const lead = busy ? "esc to stop · " : "";
  const fields = [ctx, model, tokens, work];
  while (fields.length > 1 && (lead + fields.join(" · ")).length > cols) fields.pop();
  const text = lead + fields.join(" · ");
  return text.length > cols ? fields[0]! : text;
};

test("idle before any use shows 0/400k, model, in 0 out 0 and cwd, dim", () => {
  const r = byWidth.get(200)!;
  const want = `0/400k · ${model} · in 0 out 0 · ${works[0]}`;
  expect(statusOf(r, 0, 200)).toBe(want);
  expect(bytesTo(r, 0).includes(`\x1b[2m${want}\x1b[22m`)).toBe(true);
});

test("after a usage of 48,200 prompt tokens the status reads 48.2k/400k", () => {
  const r = byWidth.get(200)!;
  expect(statusOf(r, 4, 200)).toBe(`48.2k/400k · ${model} · in 48.2k out 40 · ${works[0]}`);
});

test("mid-turn the status starts 'esc to stop · ', holds no braille frame and is dim", () => {
  const r = byWidth.get(200)!;
  const want = `esc to stop · 48.2k/400k · ${model} · in 48.2k out 40 · ${works[0]}`;
  const row = statusOf(r, 7, 200);
  expect(row).toBe(want);
  expect(row).not.toMatch(new RegExp(spinner));
  expect(bytesTo(r, 7).includes(`\x1b[2m${want}\x1b[22m`)).toBe(true);
});

for (const [index, cols] of widths.entries()) {
  test(`at ${cols} columns idle and mid-turn status drop whole fields from the right`, () => {
    const r = byWidth.get(cols)!;
    const work = works[index]!;
    expect(statusOf(r, 4, cols)).toBe(fit(cols, work, "48.2k/400k", "in 48.2k out 40", false));
    expect(statusOf(r, 7, cols)).toBe(fit(cols, work, "48.2k/400k", "in 48.2k out 40", true));
  });
}

test("at 20 columns mid-turn the status reads 48.2k/400k with no lead and no ellipsis", () => {
  expect(statusOf(byWidth.get(20)!, 7, 20)).toBe("48.2k/400k");
});

test("at 30 columns mid-turn the status keeps the lead with the context", () => {
  expect(statusOf(byWidth.get(30)!, 7, 30)).toBe("esc to stop · 48.2k/400k");
});

test("/clear then idle shows 0/400k again", () => {
  for (const cols of widths) {
    const r = byWidth.get(cols)!;
    const row = statusOf(r, r.marks.length - 1, cols);
    expect(row.startsWith("0/400k")).toBe(true);
    expect(row).not.toContain("48.2k");
  }
});

const above = (v: ReturnType<typeof view>) => {
  const n = v.lines.length;
  return { activity: v.lines[n - 5]!, gap: v.lines[n - 6], others: [...v.lines.slice(0, n - 5), ...v.lines.slice(n - 4)] };
};

test("while waiting for the model a blank row then a dim activity row sit above the strip", () => {
  const v = view(activity, 3, 100);
  const a = above(v);
  expect(a.activity).toMatch(new RegExp(`^ {2}${spinner} waiting for the model…$`, "u"));
  expect(a.gap).toBe("");
  expect(bytesTo(activity, 3)).toMatch(new RegExp(`\\x1b\\[2m {2}${spinner} waiting for the model…`, "u"));
  expect(a.others.join("")).not.toMatch(new RegExp(spinner, "u"));
});

test("while reasoning streams the activity row reads thinking… N tokens", () => {
  const a = above(view(activity, 4, 100));
  expect(a.activity).toMatch(new RegExp(`^ {2}${spinner} thinking… 100 tokens$`, "u"));
  expect(a.gap).toBe("");
  expect(a.others.join("")).not.toMatch(new RegExp(spinner, "u"));
});

test("once text streams the activity row reads writing…", () => {
  const a = above(view(activity, 5, 100));
  expect(a.activity).toMatch(new RegExp(`^ {2}${spinner} writing…$`, "u"));
  expect(a.others.join("")).not.toMatch(new RegExp(spinner, "u"));
});

test("the activity row leaves when the turn ends", () => {
  const v = view(activity, 7, 100);
  expect(v.lines.join("\n")).toContain("more text");
  expect(v.lines.join("")).not.toMatch(new RegExp(spinner, "u"));
  expect(v.lines.at(-1)).not.toContain("esc to stop");
});
