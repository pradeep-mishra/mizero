import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cellStyles, codedRows } from "./pty";
import { ESC, END, evidenceDir, green, hasForeground, magenta, light, openColourAtEnd, runReply, saveRows, segmentsOf, colourBeforeGutter } from "./s22-run";

const words = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
const comment = "a long comment that wraps over more than one row at forty columns";
const wrapped = ["Intro.", "", "```", `let s = "${words}";`, `x = 1 // ${comment}`, "```"].join("\n");
const line = `"aaa bbb ccc ddd eee fff ggg hhh`;
const resizeReply = ["Intro.", "", "```", `let s = ${line}"`, `let t = ${line} iii`, "```"].join("\n");

type Run = Awaited<ReturnType<typeof runReply>>;
let narrow: Run;
let resized: Run;
const dir = evidenceDir("narrow");
const split = (resizeReply.indexOf("iii") + 3);

beforeAll(async () => {
  const steps = [
    { until: "\u276f ", after: 300 },
    { after: 300, send: light },
    { after: 120, send: "go" },
    { after: 120, send: "\r" },
    { until: "iii" },
    { cols: 100, rows: 40 },
    { until: "iii" },
    { until: END, after: 900 },
    { after: 300, send: "/exit" },
    { after: 300, send: "\r" },
  ];
  [narrow, resized] = await Promise.all([
    runReply("wrapped at 40", wrapped, { cols: 40, rows: 40 }),
    runReply("widened", resizeReply, { cols: 40, rows: 40, cuts: [[...resizeReply.slice(0, split)].length], gapMs: 8000, steps: () => steps, timeoutMs: 60000 }),
  ]);
}, 240000);

afterAll(async () => {
  if (narrow) {
    saveRows(dir, "wrapped-at-40", codedRows(narrow.out, 40, 40));
    await narrow.h.cleanup(dir);
  }
  if (resized) {
    saveRows(dir, "widened-before", codedRows(Buffer.from(resized.out).subarray(0, resized.r.marks[4]).toString(), 40, 40));
    saveRows(dir, "widened-after", Buffer.from(resized.out).subarray(resized.r.marks[5]).toString().split(/[\r\n]/).map((s) => JSON.stringify(s)));
    await resized.h.cleanup(dir);
  }
}, 60000);

describe("S22: at 40 columns", () => {
  const rowsHolding = (grid: ReturnType<typeof cellStyles>, from: (text: string) => boolean, to: (text: string) => boolean) => {
    const texts = grid.map((cells) => cells.map((c) => c.text).join(""));
    const start = texts.findIndex(from);
    const end = texts.findIndex((text, i) => i >= start && to(text));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThanOrEqual(start);
    return grid.slice(start, end + 1);
  };

  test("a long string wraps with the gutter on every row and the colour on every wrapped row", () => {
    const grid = cellStyles(narrow.out, 40, 40);
    const stringRows = rowsHolding(grid, (t) => t.includes("let s = "), (t) => t.includes('kappa";'));
    expect(stringRows.length).toBeGreaterThanOrEqual(2);
    stringRows.forEach((cells, i) => {
      expect(cells.slice(0, 4).map((c) => c.text).join("")).toBe("  \u2502 ");
      expect([cells[2]!.style, cells[3]!.style]).toEqual(["2", "2"]);
      const content = cells.slice(i === 0 ? 12 : 4).filter((c) => c.text.trim() && !(i === stringRows.length - 1 && c.text === ";"));
      expect(content.length).toBeGreaterThan(0);
      for (const c of content) expect(c.style, `row ${i} ${c.text}`).toBe("32");
    });
  });

  test("a long comment wraps with the gutter on every row and the grey on every wrapped row", () => {
    const grid = cellStyles(narrow.out, 40, 40);
    const commentRows = rowsHolding(grid, (t) => t.includes("x = 1 //"), (t) => t.endsWith("columns"));
    expect(commentRows.length).toBeGreaterThanOrEqual(3);
    commentRows.forEach((cells, i) => {
      expect(cells.slice(0, 4).map((c) => c.text).join("")).toBe("  \u2502 ");
      expect([cells[2]!.style, cells[3]!.style]).toEqual(["2", "2"]);
      const text = cells.map((c) => c.text).join("");
      const from = i === 0 ? text.indexOf("//") : 4;
      for (const c of cells.slice(from).filter((c) => c.text.trim())) expect(c.style, `row ${i} ${c.text}`).toBe("90");
    });
  });

  test("every wrapped row closes its colour before the row ends and no colour opens before a gutter", () => {
    expect(narrow.r.exit).toBe(0);
    for (const segment of segmentsOf(narrow.out)) {
      expect(openColourAtEnd(segment), JSON.stringify(segment)).toBe(false);
      expect(colourBeforeGutter(segment), JSON.stringify(segment)).toBe(false);
    }
  });
});

describe("S22: widened from 40 to 100 columns while a block is live", () => {
  const before = () => Buffer.from(resized.out).subarray(0, resized.r.marks[4]).toString();
  const after = () => Buffer.from(resized.out).subarray(resized.r.marks[5]).toString();
  const redraw = () => Buffer.from(resized.out).subarray(resized.r.marks[5], resized.r.marks[6]).toString();

  test("every step fired in order and the run exited 0", () => {
    expect([resized.r.marks.length, resized.r.exit]).toEqual([10, 0]);
  });

  test("before the resize the committed row is wrapped at 40 columns, each row carrying and closing its colour", () => {
    const gutter = `${ESC}[2m\u2502 ${ESC}[22m`;
    expect(before().includes(`${magenta("let")} s = ${green('"aaa bbb ccc ddd eee fff ggg')}`)).toBe(true);
    expect(before().includes(`${gutter}${green('hhh"')}`)).toBe(true);
  });

  test("after the resize the live code row is one row at 100 columns with the same text and colour", () => {
    const row = redraw().split(/[\r\n]/).find((segment) => segment.includes("let") && segment.includes(" t = "));
    expect(row).toBeDefined();
    expect(row!.includes(`${magenta("let")} t = ${green('"aaa bbb ccc ddd eee fff ggg hhh iii')}`)).toBe(true);
    expect(openColourAtEnd(row!)).toBe(false);
  });

  test("the committed rows keep their 40-column wrap: nothing after the resize writes them again", () => {
    expect(after().includes("let s")).toBe(false);
    expect(after().includes('hhh"')).toBe(false);
  });

  test("the rows that arrive after the resize are balanced and the strip is clean", () => {
    for (const segment of segmentsOf(after())) {
      expect(openColourAtEnd(segment), JSON.stringify(segment)).toBe(false);
      expect(colourBeforeGutter(segment), JSON.stringify(segment)).toBe(false);
    }
    const grid = cellStyles(Buffer.from(resized.out).subarray(0, resized.r.marks[7]).toString(), 100, 40);
    const strip = grid.slice(grid.findLastIndex((cells) => /^\u2500+$/.test(cells.map((c) => c.text).join(""))) - 2);
    for (const cells of strip) expect(cells.some((c) => hasForeground(c.style))).toBe(false);
  });
});
