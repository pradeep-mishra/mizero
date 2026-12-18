import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

process.env.FORCE_COLOR = "1";
delete process.env.NO_COLOR;

type H = Awaited<ReturnType<typeof createHarness>>;

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "split");
const cols = 100;
const rowsN = 46;
const cell = Array.from({ length: 40 }, (_, i) => `cw${i}`).join(" ").slice(0, 200);
const code = `let total = ${Array.from({ length: 14 }, (_, i) => `n${String(i).padStart(2, "0")}xx`).join(" + ")};`;
const reply = [
  "Intro with **bold** and *italic* and `code` here.",
  "",
  "## Heading Two",
  "",
  "- top one",
  "  - nested two",
  "    - deep three",
  "",
  "1. first",
  "2. second",
  "",
  "See [docs](https://example.com/docs) now.",
  "",
  "```ts",
  code,
  "```",
  "",
  "| Name | Role | Notes |",
  "|---|---|---|",
  `| ada | dev | ${cell} |`,
  "| bob | ops | short |",
  "",
  `Long word: ${"Z".repeat(150)} end.`,
  "",
  "a **bold to the end",
  "",
].join("\n");

const cutAt = [
  reply.indexOf("Intro") + 3,
  reply.indexOf("**bold**") + 1,
  reply.indexOf("`code`") + 3,
  reply.indexOf("| ada") + 4,
  reply.indexOf("cw10") + 2,
  reply.indexOf("| bob | ops") + 8,
  reply.indexOf("Z".repeat(150)) + 70,
  reply.indexOf("a **bold") + 4,
];
const pieces = (cuts: number[]) => [0, ...cuts, reply.length].map((c, i, all) => reply.slice(c, all[i + 1] ?? reply.length)).slice(0, -1);
const frameBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const step = (parts: string[], gapMs?: number): Step => ({
  text: parts.length === 1 ? parts[0]! : parts,
  ...(parts.length > 1 ? { split: parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).reduce((sum, c) => sum + frameBytes(c), 0)), gapMs } : {}),
  usage: { prompt_tokens: 100, completion_tokens: 5 },
});

const hs: H[] = [];
const go = async (s: Step) => {
  const h = await createHarness([s]);
  hs.push(h);
  const r = await drive(h, {
    bin: "env",
    args: ["TERM=xterm-256color", process.env.MIZERO_BIN!],
    cols,
    rows: rowsN,
    timeoutMs: 40000,
    steps: [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }, { until: "bold to the end", after: 1200 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }],
  });
  return r;
};

let whole: Awaited<ReturnType<typeof go>>;
let cut: Awaited<ReturnType<typeof go>>;

beforeAll(async () => {
  whole = await go(step([reply]));
  cut = await go(step(pieces(cutAt), 30));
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

const block = (r: typeof whole) => {
  const lines = screen(r.stdout, cols, rowsN).lines;
  const go = lines.indexOf("❯ go");
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end--;
  return lines.slice(go + 2, end);
};

test("path 5: the reply cuts fall mid-word, mid-'**', mid-backtick and mid-table-row", () => {
  const parts = pieces(cutAt);
  expect(parts.length).toBe(cutAt.length + 1);
  expect(parts.join("")).toBe(reply);
  expect(reply.slice(cutAt[0]! - 3, cutAt[0]! + 3)).toBe("Intro ");
  expect(reply.slice(cutAt[1]! - 1, cutAt[1]! + 1)).toBe("**");
  expect(reply.slice(cutAt[2]! - 3, cutAt[2]! + 3)).toBe("`code`");
  expect(reply.slice(cutAt[3]! - 4, cutAt[3]! + 4)).toBe("| ada | ");
  expect(reply.slice(cutAt[4]! - 4, cutAt[4]! + 4)).toBe("9 cw10 c");
});

test("path 5: both runs finished and exited 0", () => {
  expect([whole.exit, whole.marks.length, cut.exit, cut.marks.length]).toEqual([0, 6, 0, 6]);
});

test("path 5: the reply cut at those points gives the same screen text as the reply sent whole", () => {
  const a = block(whole);
  const b = block(cut);
  expect(a.length).toBeGreaterThan(20);
  expect(b).toEqual(a);
});

test("path 5: the final screen shows no '**', backtick or '|---|' outside code rows, and the table is drawn", () => {
  for (const r of [whole, cut]) {
    const rows = block(r);
    expect(rows.filter((l) => !/^(?:● | {2})│ /.test(l)).join("\n")).not.toMatch(/\*\*|`|\|---\|/);
    expect(rows.some((l) => /^ {2}┌/.test(l))).toBe(true);
    expect(rows.some((l) => l.startsWith("● Intro with bold and italic and code here."))).toBe(true);
  }
});
