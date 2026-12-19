import { expect, test } from "vitest";
import { writeGolden } from "./support.mjs";

process.env.FORCE_COLOR = "1";
delete process.env.NO_COLOR;

const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";

const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const words = ["alpha", "beta", "gamma", "delta", "omega", "tree", "lambda", "x", "mizero", "row"];

const decorated = (random) => {
  const word = words[Math.floor(random() * words.length)];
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

const sentence = (random) => Array.from({ length: 3 + Math.floor(random() * 10) }, () => decorated(random)).join(" ");

const block = (random) => {
  const roll = random();
  if (roll < 0.35) return Array.from({ length: 1 + Math.floor(random() * 3) }, () => sentence(random));
  if (roll < 0.45) return [`${"#".repeat(1 + Math.floor(random() * 3))} ${sentence(random)}`];
  if (roll < 0.65) return Array.from({ length: 1 + Math.floor(random() * 4) }, (_, n) => `${random() < 0.3 && n > 0 ? "  " : ""}${random() < 0.5 ? "- " : `${n + 1}. `}${sentence(random)}`);
  if (roll < 0.8) return ["```", ...Array.from({ length: 1 + Math.floor(random() * 3) }, () => `${sentence(random)} ${"w".repeat(Math.floor(random() * 60))}`), "```"];
  const columns = 2 + Math.floor(random() * 3);
  const row = () => `| ${Array.from({ length: columns }, () => decorated(random)).join(" | ")} |`;
  return [row(), `|${"---|".repeat(columns)}`, ...Array.from({ length: 1 + Math.floor(random() * 3) }, row)];
};

const reply = (random, sourceLines) => {
  const lines = [];
  while (lines.length < sourceLines) lines.push(...block(random), "");
  return lines.join("\n");
};

const cuts = (random, text, count) => {
  const points = Array.from(text);
  const at = Array.from({ length: count }, () => 1 + Math.floor(random() * (points.length - 1)));
  const sorted = [...new Set(at)].sort((a, b) => a - b);
  return sorted.map((end, i) => points.slice(sorted[i - 1] ?? 0, end).join("")).concat(points.slice(sorted.at(-1) ?? 0).join(""));
};

test("capture generated frames", async () => {
  const { createMarkdown } = await import("@ts/tui/markdown");
  const { createRenderer } = await import("@ts/tui/renderer");
  const genFrames = [];
  for (let i = 0; i < 200; i++) {
    const random = seeded(31000 + i);
    const width = 20 + Math.floor(random() * 281);
    const rows = 8 + Math.floor(random() * 39);
    const out = { columns: width, rows, written: "", writes: 0, write: (text) => { out.written += text; out.writes++; } };
    const outputs = [];
    const observed = (call) => {
      out.written = "";
      out.writes = 0;
      call();
      expect(out.writes, `case ${i}`).toBeLessThanOrEqual(1);
      if (out.written) expect(out.written.startsWith(SYNC_BEGIN) && out.written.endsWith(SYNC_END), `case ${i}`).toBe(true);
      outputs.push(out.written);
    };
    const renderer = createRenderer(out);
    const markdown = createMarkdown();
    const strip = ["─".repeat(width), "❯ ", "─".repeat(width), "status"];
    observed(() => renderer.setLive(strip));
    const text = reply(random, 20 + Math.floor(random() * 40));
    const pieces = cuts(random, text, 3 + Math.floor(random() * 8));
    for (const piece of pieces) {
      const step = markdown.push(piece, width);
      if (step.commit.length) observed(() => renderer.commit(step.commit));
      observed(() => renderer.setLive([...step.live, ...strip]));
    }
    const last = markdown.end();
    if (last.commit.length) observed(() => renderer.commit(last.commit));
    observed(() => renderer.setLive(strip));
    genFrames.push({ width, rows, pieces, outputs });
  }
  writeGolden("generated", { genFrames });
}, 600000);
