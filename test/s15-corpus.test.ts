import { spawnSync } from "node:child_process";
import { chmodSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { saveNormalised } from "./golden/evidence";
import { drive, screen } from "./pty";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rustBin = process.env.MIZERO_RUST_BIN || process.env.MIZERO_BIN!;
let tsBin = "";
let builtTsDir = "";

const END = "zzend";
const widths = [20, 40, 100, 300];
const inputWidths = [20, 40, 100];
const rows = 60;

const items: { name: string; text: string; typed: boolean }[] = [
  { name: "bare URLs", text: "see https://example.com/a?b=1 and www.example.com and https://example.com/path_(x). then mail me@example.com now", typed: true },
  { name: "angle-bracket autolinks", text: "auto <https://example.com/x> and <me@example.com> and <not a link> end", typed: true },
  { name: "a link whose text equals its address", text: "[https://example.com](https://example.com) and [docs](https://example.com/docs \"title\") and [a](b)", typed: true },
  { name: "backslash escapes", text: "\\*literal\\* \\_under\\_ \\[x\\](y) a\\\\b \\# \\> \\& \\` \\~ \\q", typed: true },
  { name: "strikethrough", text: "~~gone~~ keep ~single~ ~~~triple~~~ a~~b~~c ~~open", typed: true },
  { name: "hard breaks", text: "line one  \nline two\\\nline three\n\nnew paragraph", typed: false },
  { name: "images", text: "![alt text](https://example.com/i.png) and ![](x.png) and ![a *b*](c.png \"t\")", typed: true },
  { name: "inline HTML", text: "<b>tag</b> <br> <!-- c --> <span class=\"x\">y</span> </open> <3 a<b>c", typed: true },
  { name: "entities", text: "&amp; &lt; &gt; &copy; &#35; &#x1F600; &nosuch; a & b &amp", typed: true },
  { name: "intraword underscores", text: "snake_case_word and a_b_c and _lead and trail_ and foo__bar__baz and __init__", typed: true },
  { name: "delimiter runs", text: "***a**b* **a*b** *a **b** c* *foo**bar**baz* a*b*c 2 * 3 * 4 **bold to the end", typed: true },
  { name: "backtick-run code spans", text: "`plain` `` a`b `` ```a``b``` ` padded ` `*not emphasis*` `half", typed: true },
  { name: "ZWJ emoji", text: "family \ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67 tech \ud83d\udc69\ud83c\udffd\u200d\ud83d\udcbb flag \ud83c\udff3\ufe0f\u200d\ud83c\udf08 thumbs \ud83d\udc4d\ud83c\udffd end", typed: true },
  { name: "VS16", text: "heart \u2764\ufe0f vs \u2764 and \u263a\ufe0f vs \u263a and \u2714\ufe0f vs \u2714 and 1\ufe0f\u20e3 end", typed: true },
  { name: "flags", text: "jp \ud83c\uddef\ud83c\uddf5 us gb \ud83c\uddfa\ud83c\uddf8\ud83c\uddec\ud83c\udde7 lone \ud83c\udde6 three \ud83c\udde6\ud83c\udde7\ud83c\udde8 end", typed: true },
  { name: "ambiguous-width characters", text: "\u00b1 \u2192 \u2026 \u2605 \u00b0 \u203b \u2460 \u216b \u221e \u00bd \u03b1 \u2500\u2502 end", typed: true },
  { name: "combining marks", text: "e\u0301 n\u0303o \u0915\u094d\u0937 a\u0300\u0301\u0302 \u0e01\u0e34 \u0627\u064b \u1100\u1161\u11a8 end", typed: true },
  { name: "wide and fullwidth", text: "\u8868\u793a\u5e45\u306e\u30c6\u30b9\u30c8 \uff21\uff22\uff23 \uff71\uff72\uff73 \ud55c\uae00 end", typed: true },
  { name: "control characters shown as ^X", text: "a\u0001b \u0007 tab\there \u007f del esc \u001b[31m not red \u0003 end", typed: false },
];

const frameBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const reply = (text: string, seed: number | null): Step => {
  if (seed === null) return { text };
  const points = [...text];
  const random = seeded(seed);
  const cuts = [...new Set(Array.from({ length: 8 }, () => 1 + Math.floor(random() * (points.length - 1))))].sort((a, b) => a - b);
  const bounds = [0, ...cuts, points.length];
  const pieces = bounds.slice(0, -1).map((at, i) => points.slice(at, bounds[i + 1]).join(""));
  return { text: pieces, split: pieces.slice(0, -1).map((_, i) => pieces.slice(0, i + 1).reduce((sum, piece) => sum + frameBytes(piece), 0)), gapMs: 25 };
};

const mute = (row: string, h: Awaited<ReturnType<typeof createHarness>>) =>
  [realpathSync(h.root), h.root].reduce((text, path) => text.split(path).join("<root>"), row).replace(/[\u2800-\u28ff]/gu, "\u280b").replace(/ in \d+s$/, " in Ns");
const press = (send: string) => ({ after: 120, send });
const ready = { until: "\u276f ", after: 400 };
const exitSteps = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

const firstDifference = (a: string[], b: string[]) => {
  const at = a.findIndex((row, i) => row !== b[i]);
  const index = at >= 0 ? at : a.length === b.length ? -1 : Math.min(a.length, b.length);
  return index < 0 ? null : `row ${index + 1}: TS ${JSON.stringify(a[index] ?? null)} against Rust ${JSON.stringify(b[index] ?? null)}`;
};

async function rendered(bin: string, text: string, seed: number | null, cols: number) {
  const h = await createHarness([reply(`${text}\n\n${END}`, seed)]);
  try {
    const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", bin], cols, rows, timeoutMs: 40000, steps: [ready, press("go"), press("\r"), { until: END, after: 900 }, ...exitSteps] });
    const seen = screen(Buffer.from(r.stdout).subarray(0, r.marks[3] ?? undefined).toString(), cols, rows);
    return { fired: r.marks.length === 3 + 1 + exitSteps.length, exit: r.exit, lines: seen.lines.map((row) => mute(row, h)) };
  } finally {
    await h.cleanup();
  }
}

async function typed(bin: string, text: string, cols: number) {
  const graphemes = [...segmenter.segment(text)].map((s) => s.segment).filter((g) => ![...g].some((c) => c.codePointAt(0)! < 0x20 || c.codePointAt(0) === 0x7f));
  const h = await createHarness([]);
  try {
    const steps = [ready, ...graphemes.map((g) => ({ after: 60, send: g })), { after: 300 }, { after: 100, send: "\x03" }, ...exitSteps];
    const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", bin], cols, rows, timeoutMs: 60000, steps });
    const at = (mark: number) => screen(Buffer.from(r.stdout).subarray(0, mark).toString(), cols, rows);
    const cursors = graphemes.map((_, k) => ({ row: at(r.marks[k + 2]!).cursor.row, col: at(r.marks[k + 2]!).cursor.col }));
    return { graphemes, fired: r.marks.length === steps.length, exit: r.exit, cursors, lines: at(r.marks[graphemes.length + 1]!).lines.map((row) => mute(row, h)) };
  } finally {
    await h.cleanup();
  }
}

async function renderedBoth(item: (typeof items)[number], seed: number | null, cols: number, rust = rustBin, label = "") {
  const [a, b] = await Promise.all([rendered(tsBin, item.text, seed, cols), rendered(rust, item.text, seed, cols)]);
  if (label) {
    saveNormalised("t2", label, "ts", a);
    saveNormalised("t2", label, "rust", b);
  }
  return { a, b, difference: firstDifference(a.lines, b.lines) };
}

async function typedBoth(item: (typeof items)[number], cols: number, rust = rustBin, label = "") {
  const [a, b] = await Promise.all([typed(tsBin, item.text, cols), typed(rust, item.text, cols)]);
  if (label) {
    saveNormalised("t2", label, "ts", a);
    saveNormalised("t2", label, "rust", b);
  }
  const column = a.cursors.findIndex((c, k) => c.row !== b.cursors[k]?.row || c.col !== b.cursors[k]?.col);
  const cursorDifference = column < 0 ? null : `after grapheme ${column + 1} (${JSON.stringify(a.graphemes[column])}): TS ${JSON.stringify(a.cursors[column])} against Rust ${JSON.stringify(b.cursors[column])}`;
  return { a, b, difference: cursorDifference ?? firstDifference(a.lines, b.lines) };
}

beforeAll(() => {
  if (process.env.MIZERO_TS_BIN) {
    tsBin = process.env.MIZERO_TS_BIN;
    return;
  }
  const built = spawnSync("node", [join(repo, "test", "golden", "build-ts.mjs")], { cwd: repo, encoding: "utf8", env: { ...process.env }, timeout: 600_000 });
  if (built.status !== 0) throw new Error(`build-ts.mjs exited ${built.status}: ${built.stderr || built.stdout}`);
  tsBin = built.stdout.trim().split("\n").pop()!;
  if (!process.env.GOLDEN_TS_DIR) builtTsDir = dirname(dirname(tsBin));
}, 660_000);

afterAll(() => {
  if (builtTsDir) rmSync(builtTsDir, { recursive: true, force: true });
});

describe("the corpus streamed whole and cut at random points: the rows at the quiet point are the TS rows", () => {
  const cases = items.flatMap((item, index) => widths.flatMap((cols) => [[item, index, cols, "whole"] as const, [item, index, cols, "cut"] as const]));
  test.each(cases.map((c) => [`${c[0].name} at ${c[2]} columns, ${c[3]}`, c] as const))("%s", async (_name, [item, index, cols, mode]) => {
    const { a, b, difference } = await renderedBoth(item, mode === "whole" ? null : 1000 + index * 7 + cols, cols, rustBin, `${item.name} at ${cols} columns, ${mode}`);
    expect([a.fired, a.exit, b.fired, b.exit]).toEqual([true, 0, true, 0]);
    expect(difference === null ? "equal" : `${item.name} at ${cols} columns (${mode}): first differing ${difference}`).toBe("equal");
  }, 180000);
});

describe("the corpus typed into the input editor: the cursor after each grapheme and the final rows are the TS ones", () => {
  const cases = items.filter((item) => item.typed).flatMap((item) => inputWidths.map((cols) => [item, cols] as const));
  test.each(cases.map((c) => [`${c[0].name} at ${c[1]} columns`, c] as const))("%s", async (_name, [item, cols]) => {
    const { a, b, difference } = await typedBoth(item, cols, rustBin, `typed ${item.name} at ${cols} columns`);
    expect([a.fired, a.exit, b.fired, b.exit]).toEqual([true, 0, true, 0]);
    expect(difference === null ? "equal" : `${item.name} at ${cols} columns (typed): first differing ${difference}`).toBe("equal");
  }, 240000);
});

describe("the compare itself", () => {
  test("a streamed item run on TS twice is equal to itself", async () => {
    const item = items.find((x) => x.name === "delimiter runs")!;
    const { difference } = await renderedBoth(item, 4242, 40, tsBin);
    expect(difference).toBeNull();
  }, 180000);

  test("a typed item run on TS twice is equal to itself", async () => {
    const item = items.find((x) => x.name === "ZWJ emoji")!;
    const { difference } = await typedBoth(item, 40, tsBin);
    expect(difference).toBeNull();
  }, 180000);

  test("a planted one-word difference in the Rust rows names the item, width and first differing row", async () => {
    const holder = await createHarness();
    try {
      const planted = join(holder.root, "planted.sh");
      writeFileSync(planted, `#!/bin/sh\nMIZERO_MODEL=anthropic/claude-opus-5.6 exec '${rustBin}' "$@"\n`);
      chmodSync(planted, 0o755);
      const item = items.find((x) => x.name === "entities")!;
      const { difference } = await renderedBoth(item, null, 100, planted);
      expect(difference).toContain("claude-opus-5.6");
      expect(difference).toMatch(/^row \d+: TS /);
    } finally {
      await holder.cleanup();
    }
  }, 180000);

  test("a planted difference in typed input is found", async () => {
    const holder = await createHarness();
    try {
      const planted = join(holder.root, "planted-typed.sh");
      writeFileSync(planted, `#!/bin/sh\nMIZERO_MODEL=anthropic/claude-opus-5.6 exec '${rustBin}' "$@"\n`);
      chmodSync(planted, 0o755);
      const item = items.find((x) => x.name === "wide and fullwidth")!;
      const { difference } = await typedBoth(item, 40, planted);
      expect(difference).toContain("claude-opus-5.6");
    } finally {
      await holder.cleanup();
    }
  }, 180000);
});
