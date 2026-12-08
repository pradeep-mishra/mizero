import stringWidth from "string-width";
import { expect, test } from "vitest";
import { createRenderer } from "../src/tui/renderer";
import { screen } from "./pty";

const fake = (columns: number, rows: number) => {
  const out = { bytes: "", columns, rows, write: (s: string) => void (out.bytes += s) };
  return out;
};

const view = (out: ReturnType<typeof fake>) => {
  const s = screen(out.bytes.replace(/\r?\n/g, "\r\n"), out.columns, out.rows);
  while (s.lines.length && s.lines[s.lines.length - 1] === "") s.lines.pop();
  return s;
};

const pieces = (bytes: string) =>
  bytes
    .replace(/\x1b\[[?\d;]*[A-Za-z]/g, "")
    .split(/\r?\n|\r/)
    .filter((p) => p !== "");

test("setLive shows its lines with the cursor after the input", () => {
  const out = fake(80, 24);
  createRenderer(out).setLive(["s", "> ab"]);
  const s = view(out);
  expect(s.lines).toEqual(["s", "> ab"]);
  expect(s.cursor).toEqual({ row: 1, col: 4 });
});

test("commit puts lines above the live region, which is redrawn below", () => {
  const out = fake(80, 24);
  const r = createRenderer(out);
  r.setLive(["s", "> ab"]);
  r.commit(["one", "two"]);
  const s = view(out);
  expect(s.lines).toEqual(["one", "two", "s", "> ab"]);
  expect(s.cursor).toEqual({ row: 3, col: 4 });
});

test("repeated setLive keeps committed lines and draws the live region once", () => {
  const out = fake(80, 24);
  const r = createRenderer(out);
  r.setLive(["s", "> "]);
  r.commit(["one", "two"]);
  for (let i = 0; i < 10; i++) r.setLive(["s", "> " + "x".repeat(i)]);
  const s = view(out);
  expect(s.lines).toEqual(["one", "two", "s", "> xxxxxxxxx"]);
  expect(s.lines.filter((l) => l === "s").length).toBe(1);
  expect(s.cursor).toEqual({ row: 3, col: 11 });
});

test("a 25-character line wraps to 3 rows at 10 columns and redraws cleanly", () => {
  const out = fake(10, 24);
  const r = createRenderer(out);
  r.setLive(["a".repeat(25)]);
  const p = pieces(out.bytes);
  expect(p.length).toBe(3);
  expect(p.every((x) => stringWidth(x) <= 10)).toBe(true);
  expect(view(out).lines).toEqual(["aaaaaaaaaa", "aaaaaaaaaa", "aaaaa"]);
  expect(view(out).cursor).toEqual({ row: 2, col: 5 });
  r.setLive(["x"]);
  expect(view(out).lines).toEqual(["x"]);
});

test("six wide characters wrap 5 per row at 10 columns", () => {
  const out = fake(10, 24);
  const r = createRenderer(out);
  r.setLive(["字".repeat(6)]);
  const p = pieces(out.bytes);
  expect(p.length).toBe(2);
  expect(p.every((x) => stringWidth(x) <= 10)).toBe(true);
  expect(view(out).lines).toEqual(["字字字字字", "字"]);
  r.setLive(["x"]);
  expect(view(out).lines).toEqual(["x"]);
});

test("a styled line wraps on its visible width and keeps its text and codes whole", () => {
  const bold = (t: string) => "\x1b[1m" + t + "\x1b[22m";
  const out = fake(10, 24);
  const r = createRenderer(out);
  r.setLive([bold("abcdefgh")]);
  expect(pieces(out.bytes)).toEqual(["abcdefgh"]);
  r.setLive([bold("b".repeat(25))]);
  expect(view(out).lines).toEqual(["bbbbbbbbbb", "bbbbbbbbbb", "bbbbb"]);
  const rest = out.bytes.replace(/\x1b\[[?\d;]*[A-Za-z]/g, "");
  expect(rest.includes("\x1b")).toBe(false);
  expect(/\[\d*m/.test(rest)).toBe(false);
  expect(out.bytes.includes("\x1b[1m")).toBe(true);
  r.setLive(["x"]);
  expect(view(out).lines).toEqual(["x"]);
});

test("a live region taller than the terminal shows its last rows", () => {
  const out = fake(20, 5);
  const r = createRenderer(out);
  r.setLive(Array.from({ length: 8 }, (_, i) => "l" + i));
  expect(view(out).lines).toEqual(["l3", "l4", "l5", "l6", "l7"]);
  r.setLive(["x"]);
  expect(view(out).lines).toEqual(["x"]);
});

test("clear leaves only the committed lines with the cursor visible", () => {
  const out = fake(80, 24);
  const r = createRenderer(out);
  r.setLive(["s", "> ab"]);
  r.commit(["one", "two"]);
  r.clear();
  const s = view(out);
  expect(s.lines).toEqual(["one", "two"]);
  expect(s.cursorVisible).toBe(true);
});

test("critic: wrap breaks at the last space and keeps the line's indent on continuation rows", async () => {
  const { wrap } = await import("../src/tui/renderer");
  expect(wrap("  alpha beta gamma delta", 12)).toEqual(["  alpha beta", "  gamma", "  delta"]);
  expect(wrap("abcdefghijklmno", 10)).toEqual(["abcdefghij", "klmno"]);
  expect(wrap("one two three", 7)).toEqual(["one two", "three"]);
});
