import { expect, test } from "vitest";
import { createInput } from "../src-ts/tui/input";
import { createRenderer } from "../src-ts/tui/renderer";
import { screen } from "./pty";

const fake = (columns: number, rows: number) => {
  const out = { bytes: "", columns, rows, write: (s: string) => void (out.bytes += s) };
  return out;
};

const drawn = (inputRows: string[], columns: number, height: number) => {
  const out = fake(columns, height);
  createRenderer(out).setLive(inputRows);
  const v = screen(out.bytes.replace(/\r?\n/g, "\r\n"), columns, height);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v.lines;
};

const trimmed = (rows: string[]) => {
  const kept = [...rows];
  while (kept.length > 1 && kept.at(-1)!.trim() === "") kept.pop();
  return kept;
};

const invisible = /[\s‍️]/gu;
const flat = (text: string) => text.replace(invisible, "");

test("the 80-column text with a skin-tone emoji draws exactly 2 input rows, the second at column 2, with the whole text present", () => {
  const text = "thanks, that looks great 👍🏽 please also add a test for the empty case and run it all again before you stop";
  const input = createInput();
  input.insert(text);
  const lines = drawn(input.view(80, 8).rows, 80, 24);
  expect(lines).toHaveLength(2);
  expect(lines[0]!.startsWith("❯ ")).toBe(true);
  expect(lines[1]!.startsWith("  ")).toBe(true);
  expect(lines[1]!.startsWith("   ")).toBe(false);
  expect(flat(lines.join("")).slice(1)).toBe(flat(text));
});

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const random = seeded(1313);
const pick = <T>(list: ArrayLike<T>) => list[Math.floor(random() * list.length)]!;
const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
const wide = "字漢語日本文你好世界";
const multi = ["👍🏽", "🇮🇳", "👨‍👩‍👧", "❤️"];
const widths = [16, 24, 40, 60, 80, 100];

const generate = () => {
  const length = 10 + Math.floor(random() * 70);
  let text = "";
  for (let i = 0; i < length; i++) {
    const roll = random();
    if (roll < 0.4) text += pick(letters);
    else if (roll < 0.55) text += " ";
    else if (roll < 0.65) text += pick(wide);
    else if (roll < 0.7) text += "\t";
    else if (roll < 0.75) text += "\n";
    else text += pick(multi);
  }
  return text;
};

const cases = Array.from({ length: 300 }, (_, i) => ({ i, width: widths[i % widths.length]!, text: generate() }));

test.each(cases)("gen-rows case $i at $width columns: continuation rows start at column 2, no stray row, at most 8 input rows, the rows give back the text", ({ width, text }) => {
  const input = createInput();
  input.insert(text);
  const all = input.view(width, 1000).rows;
  const full = trimmed(all);
  const fullLines = drawn(all, width, 1000);
  expect(fullLines.length, "stray row").toBe(full.length);
  full.forEach((row, i) => i && expect(row.startsWith("  "), `row ${i}`).toBe(true));
  fullLines.forEach((line, i) => i && line !== "" && expect(line.startsWith("  "), `drawn row ${i}`).toBe(true));
  expect(flat(fullLines.join("")).slice(1)).toBe(flat(text));
  const shown = input.view(width, 8).rows;
  const shownLines = drawn(shown, width, 24);
  expect(shown.length).toBeLessThanOrEqual(8);
  expect(shownLines.length).toBe(trimmed(shown).length);
  expect(shownLines.length).toBeLessThanOrEqual(8);
});

test("a selection of several characters across two rows goes with a single Backspace", () => {
  const digits = "0123456789".repeat(4);
  const input = createInput();
  input.insert(digits);
  for (let i = 0; i < 4; i++) input.selectLeft();
  input.backspace();
  expect(input.text).toBe(digits.slice(0, 36));
});
