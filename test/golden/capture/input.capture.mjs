import { expect, test } from "vitest";
import { writeGolden } from "./support.mjs";

process.env.FORCE_COLOR = "1";
delete process.env.NO_COLOR;

const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const generateCursorTexts = () => {
  const random = seeded(13);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
  const wide = "字漢語日本文你好世界";
  const bases = "aeiounx";
  const marks = ["́", "̈", "̣"];
  const emoji = ["😀", "🎉", "🚀", "🌍"];
  const controls = ["\u0001", "\u0002"];
  return Array.from({ length: 100 }, () => {
    const length = 12 + Math.floor(random() * 39);
    let text = "";
    for (let i = 0; i < length; i++) {
      const roll = random();
      if (roll < 0.45) text += pick(letters);
      else if (roll < 0.6) text += pick(wide);
      else if (roll < 0.72) text += pick(bases) + pick(marks) + (random() < 0.2 ? pick(marks) : "");
      else if (roll < 0.84) text += pick(emoji);
      else if (roll < 0.9) text += "\t";
      else text += pick(controls);
    }
    return text;
  });
};

const times = (count, op) => Array.from({ length: count }, () => op);

test("capture input", async () => {
  const { createInput } = await import("@ts/tui/input");
  const { escapeControls } = await import("@ts/tui/markdown");
  const pc = (await import("picocolors")).default;
  expect(pc.isColorSupported).toBe(true);

  const apply = (input, op) => {
    const [name, ...args] = op;
    if (name === "insert") return input.insert(args[0]);
    if (name === "backspace") return input.backspace();
    if (name === "delete") return input.delete();
    if (name === "left") return input.left();
    if (name === "right") return input.right();
    if (name === "up") return input.up(args[0], args[1]);
    if (name === "down") return input.down(args[0], args[1]);
    if (name === "selectLeft") return input.selectLeft();
    if (name === "selectRight") return input.selectRight();
    if (name === "clear") return input.clear();
    if (name === "take") return input.take();
    if (name === "previous") return input.previous();
    if (name === "next") return input.next();
    throw new Error(`unknown op ${name}`);
  };

  const sequence = (name, width, max, ops) => {
    const input = createInput();
    const steps = ops.map((op) => {
      const returned = apply(input, op);
      const view = input.view(width, max);
      return { op, ...(returned === undefined ? {} : { returned }), text: input.text, rows: view.rows, row: view.row, col: view.col };
    });
    return { name, width, max, steps };
  };

  const longLines = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join("\n");
  const sequences = [
    sequence("left-right-over-wide-combining-and-skin-tone", 40, 8, [["insert", "a字e\u0301👍🏽b"], ...times(7, ["left"]), ...times(7, ["right"])]),
    sequence("left-right-over-flag-zwj-and-vs16", 40, 8, [["insert", "x🇯🇵👨‍👩‍👧❤️y"], ...times(6, ["left"]), ...times(6, ["right"])]),
    sequence("up-down-keep-the-wanted-column", 40, 8, [
      ["insert", "short\nmuch longer line here\nx\nanother long line"],
      ...times(4, ["up", 40, false]),
      ...times(4, ["down", 40, false]),
      ...times(2, ["up", 40, false]),
      ["insert", "z"],
      ["up", 40, false],
      ["down", 40, false],
    ]),
    sequence("up-down-over-wrapped-rows-with-wide-characters", 14, 8, [["insert", "abcdefghijkl字字字字字字mnop"], ...times(3, ["up", 14, false]), ...times(3, ["down", 14, false]), ["left"], ["up", 14, false], ["down", 14, false]]),
    sequence("cursor-on-a-wrap-boundary-belongs-to-the-later-row", 12, 8, [["insert", "abcdefghijKLM"], ...times(3, ["left"]), ["left"], ["right"]]),
    sequence("row-exactly-window-wide-adds-an-empty-row", 12, 8, [["insert", "abcdefghij"], ["left"], ["right"], ["backspace"], ["insert", "j"], ["insert", "\n"]]),
    sequence("wide-character-that-does-not-fit-moves-whole", 12, 8, [["insert", "abcdefghi字"], ["left"], ["left"], ["insert", "字"]]),
    sequence("selection-across-rows-and-a-selected-newline", 14, 8, [
      ["insert", "line one\nline two"],
      ...times(5, ["selectLeft"]),
      ["up", 14, true],
      ["selectLeft"],
      ["selectRight"],
      ["down", 14, true],
      ["left"],
      ...times(10, ["selectRight"]),
      ["right"],
    ]),
    sequence("selection-across-a-wrap", 12, 8, [["insert", "abcdefghijklmnopq"], ...times(9, ["selectLeft"]), ["selectRight"]]),
    sequence("an-edit-with-a-selection-removes-it-first", 40, 8, [
      ["insert", "hello wide 字 world"],
      ...times(3, ["selectLeft"]),
      ["insert", "X"],
      ...times(2, ["selectLeft"]),
      ["backspace"],
      ...times(2, ["selectLeft"]),
      ["delete"],
      ["left"],
      ["left"],
      ...times(2, ["selectRight"]),
      ["insert", "\n"],
      ["selectLeft"],
      ["up", 40, false],
      ["selectRight"],
      ["right"],
    ]),
    sequence("up-and-down-return-false-on-the-first-and-last-row", 40, 8, [["insert", "one line"], ["up", 40, false], ["down", 40, false], ["insert", "\nsecond"], ["down", 40, false], ["up", 40, false], ["up", 40, false], ["up", 40, true], ["down", 40, true], ["down", 40, true]]),
    sequence("history-recall-puts-the-cursor-at-the-end", 40, 8, [
      ["insert", "first entry"],
      ["take"],
      ["insert", "second\nentry"],
      ["take"],
      ["insert", "draft"],
      ["left"],
      ["previous"],
      ["previous"],
      ["previous"],
      ["next"],
      ["next"],
      ["next"],
      ["insert", "!"],
      ["clear"],
      ["previous"],
    ]),
    sequence("the-eight-row-window-follows-the-cursor", 40, 8, [["insert", longLines], ...times(10, ["up", 40, false]), ...times(6, ["up", 40, false]), ...times(9, ["down", 40, false])]),
    sequence("controls-and-tabs-show-as-carets-and-spaces", 20, 8, [["insert", "a\tb\u0001c\u007fd\u001be"], ...times(4, ["left"]), ["selectLeft"], ["selectLeft"]]),
    sequence("skin-tone-text-at-80-columns", 80, 8, [["insert", "thanks, that looks great 👍🏽 please also add a test for the empty case and run it all again before you stop"]]),
    sequence("selection-of-several-characters-across-two-rows-goes-with-one-backspace", 40, 8, [["insert", "0123456789".repeat(4)], ...times(4, ["selectLeft"]), ["backspace"]]),
    sequence("narrow-window", 3, 8, [["insert", "ab字c"], ["left"], ["up", 3, false]]),
  ];
  expect(sequences.at(-2).steps.at(-1).text).toBe("0123456789".repeat(4).slice(0, 36));

  const genCursor = generateCursorTexts().map((text) => {
    const input = createInput();
    input.insert(text);
    const count = Array.from(new Intl.Segmenter().segment(text)).length;
    const typed = input.view(40, 8);
    const lefts = [];
    for (let i = 0; i < count; i++) {
      input.left();
      const { row, col } = input.view(40, 8);
      lefts.push([row, col]);
    }
    const rights = [];
    for (let i = 0; i < count; i++) {
      input.right();
      const { row, col } = input.view(40, 8);
      rights.push([row, col]);
    }
    return { text, rows: typed.rows, row: typed.row, col: typed.col, lefts, rights };
  });

  const escapeCases = ["plain", "a\tb", "\x00\x01\x07\x08\x0b\x0c\x0d\x1b\x1f\x7f", "keep\nnewline", "é字👍🏽", "\x1b[7mX"].map((text) => ({ text, out: escapeControls(text) }));

  writeGolden("input", { sequences, genCursor, escapeControls: escapeCases });
});
