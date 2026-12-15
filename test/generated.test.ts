import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";
import { name, tokens } from "./sgr";

process.env.FORCE_COLOR = "1";
delete process.env.NO_COLOR;

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const allowedCodes = new Set(["1", "2", "3", "4", "7", "22", "23", "24", "27", "31", "33", "38;5;63", "38;5;111", "39", "49", "97", "100"]);
const codesIn = (bytes: string) => [...bytes.matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => tokens(m[1]!).map(name));
const syncOpen = "\x1b[?2026h";
const syncClose = "\x1b[?2026l";
const words = ["alpha", "beta", "gamma", "delta", "omega", "tree", "lambda", "x", "mizero", "row"];

const decorated = (random: () => number) => {
  const word = words[Math.floor(random() * words.length)]!;
  const roll = random();
  if (roll < 0.08) return `**${word}**`;
  if (roll < 0.14) return `*${word}*`;
  if (roll < 0.2) return `\`${word}\``;
  if (roll < 0.26) return `[${word}](https://e.com/${word})`;
  if (roll < 0.3) return "q".repeat(30 + Math.floor(random() * 120));
  if (roll < 0.34) return "字字字" + word;
  if (roll < 0.38) return word + "😀👨‍👩‍👧";
  if (roll < 0.42) return `\x1b[34m${word}\x1b[0m`;
  if (roll < 0.45) return `**${word}`;
  return word;
};

const sentence = (random: () => number) => Array.from({ length: 3 + Math.floor(random() * 10) }, () => decorated(random)).join(" ");

const block = (random: () => number) => {
  const roll = random();
  if (roll < 0.35) return Array.from({ length: 1 + Math.floor(random() * 3) }, () => sentence(random));
  if (roll < 0.45) return [`${"#".repeat(1 + Math.floor(random() * 3))} ${sentence(random)}`];
  if (roll < 0.65) return Array.from({ length: 1 + Math.floor(random() * 4) }, (_, n) => `${random() < 0.3 && n > 0 ? "  " : ""}${random() < 0.5 ? "- " : `${n + 1}. `}${sentence(random)}`);
  if (roll < 0.8) return ["```", ...Array.from({ length: 1 + Math.floor(random() * 3) }, () => `${sentence(random)} ${"w".repeat(Math.floor(random() * 60))}`), "```"];
  const columns = 2 + Math.floor(random() * 3);
  const row = () => `| ${Array.from({ length: columns }, () => decorated(random)).join(" | ")} |`;
  return [row(), `|${"---|".repeat(columns)}`, ...Array.from({ length: 1 + Math.floor(random() * 3) }, row)];
};

const reply = (random: () => number, sourceLines: number) => {
  const lines: string[] = [];
  while (lines.length < sourceLines) lines.push(...block(random), "");
  return lines.join("\n");
};

const cuts = (random: () => number, text: string, count: number) => {
  const at = Array.from({ length: count }, () => 1 + Math.floor(random() * (text.length - 1)));
  const sorted = [...new Set(at)].sort((a, b) => a - b);
  return sorted.map((end, i) => text.slice(sorted[i - 1] ?? 0, end)).concat(text.slice(sorted.at(-1) ?? 0));
};

test("gen-frames: 200 seeded replies through the renderer write only whole sync frames, never clear the screen, and use only DL 24 SGR codes", async () => {
  const { createMarkdown } = await import("../src/tui/markdown");
  const { createRenderer } = await import("../src/tui/renderer");
  for (let i = 0; i < 200; i++) {
    const random = seeded(31000 + i);
    const width = 20 + Math.floor(random() * 281);
    const rows = 8 + Math.floor(random() * 39);
    const writes: string[] = [];
    const out = { columns: width, rows, write: (text: string) => void writes.push(text) };
    const renderer = createRenderer(out);
    const markdown = createMarkdown();
    const strip = ["─".repeat(width), "❯ ", "─".repeat(width), "status"];
    renderer.setLive(strip);
    const text = reply(random, 20 + Math.floor(random() * 40));
    for (const piece of cuts(random, text, 3 + Math.floor(random() * 8))) {
      const step = markdown.push(piece, width);
      if (step.commit.length) renderer.commit(step.commit);
      renderer.setLive([...step.live, ...strip]);
    }
    const last = markdown.end();
    if (last.commit.length) renderer.commit(last.commit);
    renderer.setLive(strip);
    expect(writes.length, `case ${i}`).toBeGreaterThan(1);
    for (const write of writes) {
      expect(write.startsWith(syncOpen) && write.endsWith(syncClose), `case ${i} width ${width}: ${JSON.stringify(write.slice(0, 40))}`).toBe(true);
      expect(write.split(syncOpen).length, `case ${i}`).toBe(2);
    }
    const all = writes.join("");
    expect(all.includes("\x1b[2J") || all.includes("\x1b[3J"), `case ${i}`).toBe(false);
    expect(codesIn(all).filter((c) => !allowedCodes.has(c)), `case ${i}`).toEqual([]);
  }
}, 120000);

const cols = 100;
const term = { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols };
const lineLabel = (n: number) => `l${String(n).padStart(2, "0")}`;
const sweepSteps = [
  { until: "❯ " },
  ...Array.from({ length: 12 }, (_, i) => ({ after: 80, send: i === 0 ? lineLabel(1) : `\x1b\r${lineLabel(i + 1)}` })),
  { after: 80 },
  { send: "\x03" },
  { after: 200, send: "\x03\x03" },
];
const heights = Array.from({ length: 56 }, (_, i) => 5 + i);
const sweepOf = new Map<number, D>();
let sweepHarness: H;

const longSource = `${reply(seeded(41000), 300)}\nzzend\n`;
const eventBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const pieces = cuts(seeded(41001), longSource, 120);
const splitStep = (): Step => {
  let sum = 0;
  return { text: pieces, split: pieces.slice(0, -1).map((p) => (sum += eventBytes(p))), gapMs: 4 };
};
const wholeStep = (): Step => ({ text: longSource });
const longSteps = [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "zzend", after: 800 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const longRows = 30;
let splitHarness: H;
let wholeHarness: H;
let splitRun: D;
let wholeRun: D;

beforeAll(async () => {
  sweepHarness = await createHarness([]);
  for (let at = 0; at < heights.length; at += 14) {
    await Promise.all(
      heights.slice(at, at + 14).map(async (rows) => {
        sweepOf.set(rows, await drive(sweepHarness, { ...term, rows, steps: sweepSteps, timeoutMs: 15000 }));
      }),
    );
  }
  splitHarness = await createHarness([splitStep()]);
  wholeHarness = await createHarness([wholeStep()]);
  [splitRun, wholeRun] = await Promise.all([
    drive(splitHarness, { ...term, rows: longRows, steps: longSteps, timeoutMs: 30000 }),
    drive(wholeHarness, { ...term, rows: longRows, steps: longSteps, timeoutMs: 30000 }),
  ]);
}, 240000);

afterAll(async () => {
  const errors: unknown[] = [];
  for (const h of [sweepHarness, splitHarness, wholeHarness]) await h?.cleanup().catch((e) => errors.push(e));
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

const upTo = (r: D, mark: number) => Buffer.from(r.stdout).subarray(0, r.marks[mark]).toString();
const trimmed = (lines: string[]) => {
  const out = [...lines];
  while (out.length && out.at(-1) === "") out.pop();
  return out;
};

test("gen-width: at every height from 5 to 60 rows with 1 to 12 input lines the last rows are rule, the input rows, rule, status, and no row is wider than the window", () => {
  expect([...sweepOf.keys()].sort((a, b) => a - b)).toEqual(heights);
  for (const rows of heights) {
    const r = sweepOf.get(rows)!;
    expect([r.marks.length, r.exit], `height ${rows}`).toEqual([sweepSteps.length, 0]);
    for (let lines = 1; lines <= 12; lines++) {
      const v = screen(upTo(r, lines + 1), cols, rows);
      const l = trimmed(v.lines);
      const n = l.length;
      const at = `height ${rows}, ${lines} input lines: ${JSON.stringify(l.slice(-12))}`;
      const inputRows = Math.min(8, rows - 3, lines);
      expect(n - v.scrollback, at).toBeLessThanOrEqual(rows);
      expect(l[n - 2], at).toBe("─".repeat(cols));
      expect(l[n - 1]!.trim().length, at).toBeGreaterThan(0);
      expect(l[n - 3 - inputRows], at).toBe("─".repeat(cols));
      if (lines <= inputRows) expect(l[n - 2 - inputRows]!.startsWith("❯"), at).toBe(true);
      for (const row of l.slice(n - 2 - inputRows, n - 2)) expect(/^(❯|  )[^─]*$/u.test(row), at).toBe(true);
      for (const row of l) expect(row.length, at).toBeLessThanOrEqual(cols);
    }
  }
});

test("the generated 300-line reply runs in both runs, ends the same way and exits 0", () => {
  expect([splitRun.marks.length, splitRun.exit, wholeRun.marks.length, wholeRun.exit]).toEqual([longSteps.length, 0, longSteps.length, 0]);
  expect(pieces.length).toBeGreaterThan(60);
  expect(splitHarness.server.requests).toHaveLength(1);
});

test("gen-scrollback: in the split pty run the scrollback at every frame boundary is a prefix of the final scrollback", () => {
  const final = screen(splitRun.stdout, cols, longRows);
  const keep = final.lines.slice(0, final.scrollback);
  expect(keep.length).toBeGreaterThan(100);
  const bounds = [...splitRun.stdout.matchAll(/\x1b\[\?2026l/g)].map((m) => Buffer.byteLength(splitRun.stdout.slice(0, m.index! + m[0].length)));
  expect(bounds.length).toBeGreaterThan(60);
  for (const end of bounds) {
    const early = screen(Buffer.from(splitRun.stdout).subarray(0, end).toString(), cols, longRows);
    expect(early.lines.slice(0, early.scrollback), `at byte ${end}`).toEqual(keep.slice(0, early.scrollback));
    expect(early.scrollback).toBeLessThanOrEqual(final.scrollback);
  }
});

test("gen-split: the reply cut at random points leaves the same screen and scrollback as the reply arriving whole", () => {
  const a = trimmed(screen(splitRun.stdout, cols, longRows).lines);
  const b = trimmed(screen(wholeRun.stdout, cols, longRows).lines);
  expect(a.length).toBeGreaterThan(300);
  expect(a).toEqual(b);
});

test("gen-frames: the split pty run holds only whole sync frames after the first, no clear-screen, and only DL 24 SGR codes", () => {
  const latin = Buffer.from(splitRun.stdout).toString("latin1");
  const frames = [...latin.matchAll(/\x1b\[\?2026h[\s\S]*?\x1b\[\?2026l/g)].map((m) => ({ start: m.index!, end: m.index! + m[0].length }));
  expect(frames.length).toBeGreaterThan(60);
  for (let i = 1; i < frames.length; i++) expect(latin.slice(frames[i - 1]!.end, frames[i]!.start), `between frames ${i - 1} and ${i}`).toBe("");
  expect(splitRun.stdout.includes("\x1b[2J") || splitRun.stdout.includes("\x1b[3J")).toBe(false);
  expect(codesIn(splitRun.stdout).filter((c) => !allowedCodes.has(c))).toEqual([]);
});
