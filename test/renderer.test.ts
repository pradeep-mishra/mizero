import stringWidth from "string-width";
import { expect, test, vi } from "vitest";
import { createRenderer, look } from "../src/tui/renderer";
import { frames, screen } from "./pty";
import { isForeground, tokens } from "./sgr";

vi.hoisted(() => {
  delete process.env.NO_COLOR;
  process.env.FORCE_COLOR = "1";
});

const fake = (columns: number, rows: number) => {
  const out = { bytes: "", writes: [] as string[], columns, rows, write: (s: string) => void ((out.bytes += s), out.writes.push(s)) };
  return out;
};

const view = (out: ReturnType<typeof fake>) => {
  const s = screen(out.bytes.replace(/\r?\n/g, "\r\n"), out.columns, out.rows);
  while (s.lines.length && s.lines[s.lines.length - 1] === "") s.lines.pop();
  return s;
};

const pieces = (bytes: string) =>
  bytes
    .replace(/\x1b\[[?>\d;]*[A-Za-z]/g, "")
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
  const rest = out.bytes.replace(/\x1b\[[?>\d;]*[A-Za-z]/g, "");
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

const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const bare = (frame: string) => frame.replace(/\x1b\[\?2026[hl]|\x1b\[\?25[hl]|\x1b\[\d*[ABCDG]/g, "");
const lastFrame = (out: ReturnType<typeof fake>) => out.writes[out.writes.length - 1]!;
const freshView = (columns: number, rows: number, lines: string[]) => {
  const out = fake(columns, rows);
  createRenderer(out).setLive(lines);
  return view(out);
};

const flatten = (value: unknown, found: string[] = []): string[] => {
  if (typeof value === "string") found.push(value);
  else if (typeof value === "function") found.push(String((value as (t: string) => unknown)("t")));
  else if (Array.isArray(value)) value.forEach((v) => flatten(v, found));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => flatten(v, found));
  return found;
};

test("look exports every glyph and style of the design language values", () => {
  expect(look).toBeDefined();
  const all = flatten(look).join("");
  for (const glyph of ["●", "❯", "◦", "─", "┌", "┬", "┐", "├", "┼", "┤", "└", "┴", "┘", "│", "…", "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"]) expect(all).toContain(glyph);
  for (const code of [1, 2, 3, 4, 31, 33, 97, 100]) expect(all).toContain(`\x1b[${code}m`);
  for (const code of [22, 23, 24, 39, 49]) expect(all).toContain(`\x1b[${code}m`);
  expect(all).toContain("\x1b[38;5;63m");
  expect(all).not.toContain("\x1b[34m");
  expect(all).not.toContain("\x1b[94m");
});

test("commit writes its rows once and never again", () => {
  const out = fake(40, 12);
  const r = createRenderer(out);
  r.setLive(["status"]);
  r.commit(["unique-committed-row"]);
  for (let i = 0; i < 5; i++) r.setLive(["status " + i]);
  r.commit(["second-committed-row"]);
  for (let i = 0; i < 5; i++) r.setLive(["status again " + i]);
  expect(out.bytes.split("unique-committed-row")).toHaveLength(2);
  expect(out.bytes.split("second-committed-row")).toHaveLength(2);
  expect(view(out).lines).toEqual(["unique-committed-row", "second-committed-row", "status again 4"]);
});

test("setLive with one row changed writes only that row", () => {
  const out = fake(40, 12);
  const r = createRenderer(out);
  r.setLive(["top", "middle", "bottom"]);
  r.setLive(["top", "MIDDLE", "bottom"]);
  expect(bare(lastFrame(out))).toBe("\r\x1b[2KMIDDLE");
  expect(view(out).lines).toEqual(["top", "MIDDLE", "bottom"]);
});

test("growing the row list with the rows below unchanged inserts a line instead of rewriting them", () => {
  const out = fake(40, 12);
  const r = createRenderer(out);
  r.setLive(["top", "rule", "input", "status"]);
  r.setLive(["top", "new", "rule", "input", "status"]);
  const frame = lastFrame(out);
  expect(frame).toMatch(/\r\n/);
  expect(frame).toMatch(/\x1b\[1?L/);
  for (const below of ["rule", "input", "status"]) expect(frame).not.toContain(below);
  expect(view(out).lines).toEqual(freshView(40, 12, ["top", "new", "rule", "input", "status"]).lines);
});

test("growing at the bottom of a full screen scrolls and still equals a full redraw", () => {
  const out = fake(40, 6);
  const r = createRenderer(out);
  r.commit(["c1", "c2", "c3", "c4"]);
  r.setLive(["top", "rule", "input", "status"]);
  r.setLive(["top", "new", "rule", "input", "status"]);
  const s = view(out);
  expect(s.lines).toEqual(["c1", "c2", "c3", "c4", "top", "new", "rule", "input", "status"]);
  expect(s.scrollback).toBe(3);
  expect(lastFrame(out)).not.toContain("status");
});

test("shrinking the row list deletes a line instead of rewriting the rows below", () => {
  const out = fake(40, 12);
  const r = createRenderer(out);
  r.setLive(["top", "gone", "rule", "input", "status"]);
  r.setLive(["top", "rule", "input", "status"]);
  const frame = lastFrame(out);
  expect(frame).toMatch(/\x1b\[1?M/);
  for (const below of ["rule", "input", "status"]) expect(frame).not.toContain(below);
  expect(view(out).lines).toEqual(freshView(40, 12, ["top", "rule", "input", "status"]).lines);
});

test("a row list that does not fit the window is rewritten from the first changed row", () => {
  const out = fake(20, 5);
  const r = createRenderer(out);
  r.setLive(["r0", "r1", "r2", "r3"]);
  r.setLive(["r0", "r1", "new", "r2", "r3", "r4"]);
  expect(lastFrame(out)).not.toMatch(/\x1b\[\d*L/);
  expect(lastFrame(out)).not.toContain("r0");
  expect(view(out).lines.slice(-5)).toEqual(["r1", "new", "r2", "r3", "r4"]);
});

test("the cursor lands on the given row and column of the live rows", () => {
  const out = fake(40, 12);
  const r = createRenderer(out);
  r.setLive(["rule", "❯ ab", "rule", "status"], { row: 1, col: 4 });
  expect(view(out).cursor).toEqual({ row: 1, col: 4 });
  r.setLive(["rule", "❯ abc", "rule", "status"], { row: 1, col: 5 });
  expect(view(out).cursor).toEqual({ row: 1, col: 5 });
  r.setLive(["rule", "❯ abc", "rule", "status"], { row: 0, col: 2 });
  expect(view(out).cursor).toEqual({ row: 0, col: 2 });
});

test("every write is exactly one frame inside the synchronized output markers", () => {
  const out = fake(30, 8);
  const r = createRenderer(out);
  r.setLive(["a", "b"], { row: 1, col: 1 });
  r.setLive(["a", "bb", "c"]);
  r.commit(["x", "y"]);
  out.columns = 20;
  r.setLive(["a", "bb", "c"]);
  r.setLive(["z"]);
  r.setLive([]);
  expect(out.writes.length).toBeGreaterThan(0);
  for (const w of out.writes) {
    expect(w.startsWith(SYNC_BEGIN)).toBe(true);
    expect(w.endsWith(SYNC_END)).toBe(true);
    expect(w.split(SYNC_BEGIN)).toHaveLength(2);
    expect(w.split(SYNC_END)).toHaveLength(2);
  }
  expect(frames(out.bytes)).toHaveLength(out.writes.length);
});

test("no write clears the whole screen or resets all styles", () => {
  const out = fake(30, 8);
  const r = createRenderer(out);
  const styled = (t: string) => "\x1b[100m\x1b[97m" + t + "\x1b[49m\x1b[39m";
  r.setLive([styled("bar"), "rule", "input"]);
  r.commit([styled("bar two"), "plain"]);
  r.setLive(["rule", "input x"]);
  out.columns = 12;
  r.setLive(["rule", "input x"]);
  r.setLive(["rule"]);
  r.clear();
  for (const w of out.writes) {
    expect(w).not.toContain("\x1b[2J");
    expect(w).not.toMatch(/\x1b\[0?m/);
  }
});

test("on a width change the old live rows are rewrapped, erased and redrawn with no duplicate or leftover row", () => {
  const out = fake(20, 12);
  const r = createRenderer(out);
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  try {
    r.commit(["committed"]);
    r.setLive(["a".repeat(20), "b".repeat(20), "status"]);
    vi.advanceTimersByTime(100);
    out.columns = 10;
    r.setLive(["a".repeat(20), "b".repeat(20), "status"]);
  } finally {
    vi.useRealTimers();
  }
  expect(view(out).lines).toEqual(["committed", "aaaaaaaaaa", "aaaaaaaaaa", "bbbbbbbbbb", "bbbbbbbbbb", "status"]);
});

test("a paragraph token frame stays under 1 KB at 100 and 300 columns", () => {
  for (const columns of [100, 300]) {
    const out = fake(columns, 46);
    const r = createRenderer(out);
    const strip = ["─".repeat(columns), "❯ ", "─".repeat(columns), "status"];
    const words = Array.from({ length: 250 }, (_, i) => "word" + i);
    let largest = 0;
    let text = "";
    r.setLive(strip);
    for (const word of words) {
      text += (text ? " " : "") + word;
      const before = out.bytes.length;
      r.setLive(["● " + text, "", ...strip]);
      largest = Math.max(largest, out.bytes.length - before);
    }
    expect(largest).toBeLessThan(1024);
  }
});

const generator = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test("scrollback at every frame boundary is a prefix of the final scrollback (200 generated cases)", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const random = generator(seed);
    const pick = (n: number) => Math.floor(random() * n);
    const widths = [20 + pick(281), 20 + pick(281), 20 + pick(281)];
    const narrowest = Math.min(...widths);
    const rows = 8 + pick(13);
    const out = fake(widths[0]!, rows);
    const r = createRenderer(out);
    const row = (tag: string) => tag + "x".repeat(pick(narrowest - tag.length - 1) + 1);
    const strip = ["─".repeat(narrowest), "❯ " + "i".repeat(1 + pick(narrowest - 4)), "─".repeat(narrowest), "status"];
    const committed: string[] = [];
    let current = strip;
    r.setLive(current);
    for (let step = 0; step < 16; step++) {
      const op = pick(4);
      if (op === 0) {
        const added = Array.from({ length: 1 + pick(4) }, () => row("c" + committed.length + "-"));
        committed.push(...added);
        r.commit(added);
      } else if (op === 1) {
        current = [...Array.from({ length: pick(4) }, () => row("l")), ...strip];
        r.setLive(current);
      } else if (op === 2) {
        out.columns = widths[pick(3)]!;
        r.setLive(current);
      } else {
        current = [...current.slice(0, -4), ...strip];
        r.setLive(current);
      }
    }
    let cumulative = "";
    const boundaries: number[] = [];
    for (const w of out.writes) boundaries.push((cumulative += w).length);
    const final = screen(out.bytes, narrowest, rows);
    const finalScrollback = final.lines.slice(0, final.scrollback);
    for (const end of boundaries) {
      const early = screen(out.bytes.slice(0, end), narrowest, rows);
      expect(early.lines.slice(0, early.scrollback)).toEqual(finalScrollback.slice(0, early.scrollback));
      expect(early.scrollback).toBeLessThanOrEqual(final.scrollback);
    }
    const shown = final.lines.slice();
    while (shown.length && shown[shown.length - 1] === "") shown.pop();
    expect(shown).toEqual([...committed, ...current]);
  }
}, 120000);

const closers: Record<number, number[]> = { 22: [1, 2], 23: [3], 24: [4], 39: [31, 33, 97, 38063], 49: [100] };
const styledSegments = (frame: string) => {
  const open = new Set<number>();
  const segments: { text: string; open: number[] }[] = [];
  for (const piece of frame.split(/(\x1b\[[\d;?]*[A-Za-z]|\r|\n)/)) {
    const sgr = /^\x1b\[([\d;]*)m$/.exec(piece);
    if (sgr) {
      for (const code of tokens(sgr[1]!)) {
        if (closers[code]) closers[code]!.forEach((c) => open.delete(c));
        else open.add(code);
      }
    } else if (piece && !piece.startsWith("\x1b") && piece !== "\r" && piece !== "\n") segments.push({ text: piece, open: [...open] });
  }
  return { segments, stillOpen: [...open] };
};
const bold = (t: string) => "\x1b[1m" + t + "\x1b[22m";

test("a rewritten row of a wrapped bold line is drawn bold and leaves no style open", () => {
  const out = fake(10, 12);
  const r = createRenderer(out);
  r.setLive([bold("a".repeat(25)), "status"]);
  r.setLive([bold("a".repeat(24) + "b"), "status"]);
  const { segments, stillOpen } = styledSegments(lastFrame(out));
  expect(segments.find((x) => x.text.includes("aaaab"))?.open).toEqual([1]);
  expect(stillOpen).toEqual([]);
});

test("a rewritten row does not carry its style into the next row written in the frame", () => {
  const out = fake(10, 12);
  const r = createRenderer(out);
  r.setLive([bold("a".repeat(15)), "status"]);
  r.setLive([bold("b" + "a".repeat(14)), "status2"]);
  const { segments, stillOpen } = styledSegments(lastFrame(out));
  expect(segments.find((x) => x.text.includes("status2"))?.open).toEqual([]);
  expect(stillOpen).toEqual([]);
});

test("no frame leaves a style open while a wrapped styled line grows and changes", () => {
  const out = fake(10, 12);
  const r = createRenderer(out);
  for (let n = 5; n < 40; n += 3) r.setLive([bold("a".repeat(n)), "status " + n]);
  r.setLive([bold("c".repeat(30)), "status"]);
  r.setLive([bold("c".repeat(12)), "status"]);
  for (const w of out.writes) expect(styledSegments(w).stillOpen).toEqual([]);
});

test("the cursor sits right after the last typed wide character", () => {
  const out = fake(10, 12);
  createRenderer(out).setLive(["a" + "字".repeat(5), "rule"], { row: 0, col: 11 });
  expect(view(out).cursor).toEqual({ row: 1, col: 2 });
});

test("the cursor stays on the input row when it is exactly window wide", () => {
  const out = fake(10, 12);
  createRenderer(out).setLive(["❯ " + "x".repeat(8), "rule", "status"], { row: 0, col: 10 });
  expect(view(out).cursor).toEqual({ row: 0, col: 9 });
});

test("a commit with an unchanged strip writes under 400 bytes at 100 columns and under 1 KB at 300", () => {
  for (const [columns, limit] of [[100, 400], [300, 1024]] as const) {
    const out = fake(columns, 46);
    const r = createRenderer(out);
    const rule = "\x1b[2m" + "─".repeat(columns) + "\x1b[22m";
    const strip = [rule, "❯ ", rule, "status"];
    r.setLive(["● partial", "", ...strip]);
    const writes = out.writes.length;
    r.commit(["● finished line"], ["● next", "", ...strip]);
    expect(Buffer.byteLength(out.writes.slice(writes).join(""))).toBeLessThan(limit);
    expect(view(out).lines.filter((l) => l === "status")).toHaveLength(1);
  }
});

test("commit with no rows and nothing changed writes nothing", () => {
  const out = fake(40, 12);
  const r = createRenderer(out);
  r.setLive(["top", "rule", "status"]);
  const writes = out.writes.length;
  r.commit([]);
  expect(out.writes).toHaveLength(writes);
});

const sgrRows = (bytes: string) =>
  bytes
    .replace(/\x1b\[[?>\d;]*[A-LN-Za-ln-z]/g, "")
    .split(/\r\n|\r|\n/)
    .filter((p) => p !== "");

const stateAt = (row: string) => {
  const on = new Set<number>();
  let first: number[] | undefined;
  for (const part of row.split(/(\x1b\[[\d;]*m)/)) {
    const m = part.match(/^\x1b\[([\d;]*)m$/);
    if (!m) {
      if (part && !first) first = [...on];
      continue;
    }
    for (const code of tokens(m[1]!)) {
      if (code === 22) (on.delete(1), on.delete(2));
      else if (code === 23) on.delete(3);
      else if (code === 24) on.delete(4);
      else if (code === 39) [...on].filter(isForeground).forEach((c) => on.delete(c));
      else if (code === 49) [...on].filter((c) => (c >= 40 && c <= 47) || (c >= 100 && c <= 107)).forEach((c) => on.delete(c));
      else on.add(code);
    }
  }
  return { first: first ?? [], last: [...on] };
};

const leaks = (code: number, closer: number) => {
  const out = fake(10, 24);
  createRenderer(out).commit([`\x1b[${code}m${"x".repeat(25)}\x1b[${closer}m`]);
  const rows = sgrRows(out.bytes);
  const problems: string[] = [];
  if (rows.length !== 3) problems.push(`rows ${rows.length}`);
  rows.forEach((row, i) => {
    const s = stateAt(row);
    if (!s.first.includes(code)) problems.push(`row ${i} starts without ${code}`);
    if (s.last.includes(code)) problems.push(`row ${i} ends inside ${code}`);
  });
  return problems;
};

test("settle: a wrapped SGR 36 span is closed at the end of each row and re-opened on the next", () => {
  expect(leaks(36, 39)).toEqual([]);
});

test("settle: a wrapped SGR 38;5;63 span is the foreground slot: closed by 39 at each row end and re-opened on the next row", () => {
  const out = fake(10, 24);
  createRenderer(out).commit([`\x1b[38;5;63m${"x".repeat(25)}\x1b[39m`]);
  const rows = sgrRows(out.bytes);
  expect(rows).toHaveLength(3);
  rows.forEach((row, i) => {
    const s = stateAt(row);
    expect(s.first, `row ${i} start`).toContain(38063);
    expect(s.last, `row ${i} end`).not.toContain(38063);
  });
});

test("settle: a foreground 38;5;n replaced by another foreground colour mid-row leaves one foreground open and none at the row end", () => {
  const out = fake(10, 24);
  createRenderer(out).commit([`\x1b[38;5;63m${"a".repeat(6)}\x1b[31m${"b".repeat(12)}\x1b[39m`]);
  const rows = sgrRows(out.bytes);
  rows.forEach((row, i) => {
    const s = stateAt(row);
    expect(s.last, `row ${i} end`).toEqual([]);
    expect(s.first.filter((c) => c === 31 || c === 38063).length, `row ${i} start`).toBeLessThanOrEqual(1 + Number(i === 0));
  });
});

test("settle: every foreground 30 to 37 and 90 to 97 and background 40 to 47 and 100 to 107 span leaks nothing across wrapped rows", () => {
  const found: string[] = [];
  for (const c of [...Array.from({ length: 8 }, (_, i) => 30 + i), ...Array.from({ length: 8 }, (_, i) => 90 + i)]) found.push(...leaks(c, 39).map((p) => `fg ${c}: ${p}`));
  for (const c of [...Array.from({ length: 8 }, (_, i) => 40 + i), ...Array.from({ length: 8 }, (_, i) => 100 + i)]) found.push(...leaks(c, 49).map((p) => `bg ${c}: ${p}`));
  expect(found).toEqual([]);
});

test("settle: foreground, background, bold, italic and underline open together all close at each wrapped row end and re-open", () => {
  const out = fake(10, 24);
  createRenderer(out).commit([`\x1b[1m\x1b[3m\x1b[4m\x1b[36m\x1b[102m${"y".repeat(25)}\x1b[49m\x1b[39m\x1b[24m\x1b[23m\x1b[22m`]);
  const rows = sgrRows(out.bytes);
  expect(rows).toHaveLength(3);
  rows.forEach((row, i) => {
    const s = stateAt(row);
    expect(s.last, `row ${i} ends open`).toEqual([]);
    expect([...s.first].sort((a, b) => a - b), `row ${i} starts`).toEqual([1, 3, 4, 36, 102]);
  });
});

test("settle: a row that ends after a span closed carries no re-opened colour into the next row", () => {
  const out = fake(10, 24);
  createRenderer(out).commit([`\x1b[36m${"a".repeat(10)}\x1b[39m${"b".repeat(10)}`]);
  const rows = sgrRows(out.bytes);
  expect(rows).toHaveLength(2);
  expect(stateAt(rows[1]!).first).toEqual([]);
  expect(stateAt(rows[0]!).last).toEqual([]);
});

test("look holds the fence gutter and the assistant marker as the design language values", () => {
  expect(look.assistant).toBe("● ");
  expect(look.gutter).toBe("\x1b[2m│ \x1b[22m");
  expect(look.bullet).toBe("- ");
  expect(look.nested).toBe("◦ ");
  expect(look.hang).toBe(2);
  expect(look.code("c")).toBe("\x1b[38;5;63mc\x1b[39m");
  expect(look.link("l")).toBe("\x1b[38;5;63m\x1b[4ml\x1b[24m\x1b[39m");
  expect(look.heading("h")).toBe("\x1b[1mh\x1b[22m");
});

const stripRows = ["─".repeat(20), "❯ ", "─".repeat(20), "status"];
const pinnedLive = (rows: number, onScreen: number, part: string[]) => [...Array.from({ length: Math.max(0, rows - onScreen - part.length - 4) }, () => ""), ...part, ...stripRows];

test("pinning: reserved blank rows above the live part keep the strip's four rows fixed while the live height changes", () => {
  const rows = 12;
  const out = fake(20, rows);
  const r = createRenderer(out);
  r.setLive(pinnedLive(rows, 0, []));
  for (const part of [["p1"], ["p1", "p2", "p3"], [], ["p1", "p2"], ["x"], []]) {
    const before = out.writes.length;
    r.setLive(pinnedLive(rows, 0, part));
    const s = view(out);
    expect(s.lines).toHaveLength(rows);
    expect(s.lines.slice(-4)).toEqual(stripRows.map((l) => l.trimEnd()));
    expect(s.lines.slice(rows - 4 - part.length, rows - 4)).toEqual(part);
    expect(s.scrollback).toBe(0);
    for (const w of out.writes.slice(before)) for (const strip of ["status", "─".repeat(20)]) expect(w).not.toContain(strip);
  }
});

test("pinning: a committed row takes a reserved blank row, so the committed rows sit at the top and no blank padding row is left behind or scrolled away", () => {
  const rows = 12;
  const out = fake(20, rows);
  const r = createRenderer(out);
  r.setLive(pinnedLive(rows, 0, ["live"]));
  r.commit(["c1"], pinnedLive(rows, 1, ["live"]));
  const s = view(out);
  expect(s.scrollback).toBe(0);
  expect(s.lines).toHaveLength(rows);
  expect(s.lines[0]).toBe("c1");
  expect(s.lines.slice(-5)).toEqual(["live", ...stripRows.map((l) => l.trimEnd())]);
  expect(s.lines.slice(1, rows - 5).every((l) => l === "")).toBe(true);
});

test("pinning: committing past the reserved rows scrolls only committed rows into scrollback, never a blank, and the strip stays last", () => {
  const rows = 12;
  const out = fake(20, rows);
  const r = createRenderer(out);
  const all: string[] = [];
  r.setLive(pinnedLive(rows, 0, []));
  for (const size of [1, 2, 3, 1, 3, 2, 1, 3, 3, 2]) {
    const added = Array.from({ length: size }, () => "c" + String(all.length + 1).padStart(2, "0"));
    all.push(...added);
    r.commit(added, pinnedLive(rows, all.length, []));
    const s = view(out);
    expect(s.lines.slice(0, s.scrollback).every((l) => l !== "")).toBe(true);
    expect(s.lines).toHaveLength(s.scrollback + rows);
    expect(s.lines.slice(-4)).toEqual(stripRows.map((l) => l.trimEnd()));
    expect(s.lines.filter((l) => /^c\d\d$/.test(l))).toEqual(all);
  }
});

type ReflowRow = { c: string[]; soft: boolean };
type ResizeStep = { at: number; cols: number; rows: number };

function emulateResize(raw: string, end: number, sz: ResizeStep[]) {
  let cols = sz[0].cols;
  let rows = sz[0].rows;
  let buf: ReflowRow[] = [{ c: [], soft: false }];
  let top = 0;
  let y = 0;
  let x = 0;
  let next = 1;
  let off = 0;
  const down = (soft: boolean) => {
    y++;
    buf[y] ??= { c: [], soft: false };
    if (soft) buf[y].soft = true;
    if (y - top >= rows) top++;
  };
  const reflow = (nc: number, nr: number) => {
    const lines: { cells: (string | undefined)[]; n: number; cur?: number }[] = [];
    buf.forEach((r, i) => {
      if (!r.soft || !lines.length) lines.push({ cells: [], n: 0 });
      const L = lines.at(-1)!;
      L.cells.length = L.n * cols;
      if (i === y) L.cur = L.n * cols + x;
      L.cells.push(...Array.from({ length: r.c.length }, (_, j) => r.c[j]));
      L.n++;
    });
    const nb: ReflowRow[] = [];
    let ny = 0;
    let nx = 0;
    for (const L of lines) {
      while (L.cells.length > (L.cur ?? 0) && [undefined, " "].includes(L.cells.at(-1))) L.cells.pop();
      while (L.cur !== undefined && L.cells.length < L.cur) L.cells.push(" ");
      nb.push({ c: [], soft: false });
      L.cells.forEach((c, j) => {
        if (c === "") return;
        const w = stringWidth(c ?? " ") || 1;
        if (nb.at(-1)!.c.length + w > nc) nb.push({ c: [], soft: true });
        if (j === L.cur) [ny, nx] = [nb.length - 1, nb.at(-1)!.c.length];
        nb.at(-1)!.c.push(c ?? " ");
        if (w === 2) nb.at(-1)!.c.push("");
      });
      if (L.cur !== undefined && L.cur >= L.cells.length) [ny, nx] = [nb.length - 1, nb.at(-1)!.c.length];
    }
    buf = nb;
    y = ny;
    x = Math.min(nx, nc);
    cols = nc;
    rows = nr;
    top = Math.max(0, Math.min(y, buf.length - rows));
  };
  for (const [t, params = "", cmd] of raw.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])|[\s\S]/gu)) {
    while (next < sz.length && sz[next].at <= off) {
      reflow(sz[next].cols, sz[next].rows);
      next++;
    }
    if (off >= end) break;
    off += Buffer.byteLength(t);
    const n = Number(params) || 1;
    if (cmd && !["m", "h", "l"].includes(cmd)) x = Math.min(x, cols - 1);
    if (cmd === "A") y = Math.max(top, y - n);
    else if (cmd === "B") for (let i = 0; i < n && y < top + rows - 1; i++) down(false);
    else if (cmd === "C") x = Math.min(cols - 1, x + n);
    else if (cmd === "D") x = Math.max(0, x - n);
    else if (cmd === "G") x = Math.min(cols - 1, n - 1);
    else if (cmd === "K") buf[y].c.length = params === "2" ? 0 : Math.min(x, buf[y].c.length);
    else if (cmd === "J") {
      buf[y].c.length = Math.min(x, buf[y].c.length);
      buf.length = y + 1;
    } else if (cmd === "L") {
      for (let i = 0; i < n; i++) buf.splice(y, 0, { c: [], soft: false });
      if (buf.length > top + rows) buf.length = top + rows;
    } else if (cmd === "M") {
      buf.splice(y, n);
      buf[y] ??= { c: [], soft: false };
    } else if (cmd) continue;
    else if (t === "\r") x = 0;
    else if (t === "\n") down(false);
    else if (t === "\b") x = Math.max(0, x - 1);
    else {
      const w = stringWidth(t);
      if (!w) continue;
      if (x + w > cols) {
        x = 0;
        down(true);
      }
      buf[y].c[x] = t;
      if (w === 2) buf[y].c[x + 1] = "";
      x += w;
    }
  }
  for (; next < sz.length; next++) reflow(sz[next].cols, sz[next].rows);
  return { lines: buf.map((r) => Array.from(r.c, (c) => c ?? " ").join("").trimEnd()), cols, rows, top };
}

const raceLine = (n: number, len = 71) => `  r${String(n).padStart(2, "0")} ${"x".repeat(len)}`;
const raceStrip = (cols: number, content: string[], total = 30) => [...content, ...Array(total - content.length - 8).fill(""), "spin", "─".repeat(cols), "❯ a1", "  a2", "  a3", "─".repeat(cols), "status"];
test("a commit frame painted at 140 that lands after a narrowing to 60 does not lose committed rows on the next redraw", () => {
  let columns = 140;
  let raw = "";
  let resizeOnWrite = false;
  const sizes = [{ at: 0, cols: 140, rows: 30 }];
  const out = {
    get columns() { return columns; },
    rows: 30,
    write(text: string) {
      if (resizeOnWrite) {
        resizeOnWrite = false;
        columns = 60;
        sizes.push({ at: Buffer.byteLength(raw), cols: 60, rows: 30 });
      }
      raw += text;
    },
  };
  const r = createRenderer(out);
  r.commit([raceLine(1), raceLine(2)], raceStrip(140, [raceLine(3, 33)], 28), { row: 22, col: 4 });
  resizeOnWrite = true;
  r.commit([raceLine(3), raceLine(4), raceLine(5)], raceStrip(140, [raceLine(6, 33)], 25), { row: 19, col: 4 });
  r.setLive(raceStrip(60, [raceLine(6, 33)], 25), { row: 19, col: 4 });
  const v = emulateResize(raw, Buffer.byteLength(raw), sizes);
  const nums = v.lines.flatMap((l) => (/^  r(\d\d)/.exec(l) ? [Number(/r(\d\d)/.exec(l)![1])] : []));
  expect(nums.filter((k, j) => k !== nums[j - 1])).toEqual([1, 2, 3, 4, 5, 6]);
});

test("a commit frame painted at 140 whose narrowing to 60 mizero only sees after commit returns loses no committed line", () => {
  let columns = 140;
  let raw = "";
  let resizeOnWrite = false;
  const sizes = [{ at: 0, cols: 140, rows: 30 }];
  const out = {
    get columns() { return columns; },
    rows: 30,
    write(text: string) {
      if (resizeOnWrite) {
        resizeOnWrite = false;
        sizes.push({ at: Buffer.byteLength(raw), cols: 60, rows: 30 });
      }
      raw += text;
    },
  };
  const r = createRenderer(out);
  r.commit([raceLine(1), raceLine(2)], raceStrip(140, [raceLine(3, 33)], 28), { row: 22, col: 4 });
  resizeOnWrite = true;
  r.commit([raceLine(3), raceLine(4), raceLine(5)], raceStrip(140, [raceLine(6, 33)], 25), { row: 19, col: 4 });
  columns = 60;
  r.setLive(raceStrip(60, [raceLine(6, 33)], 25), { row: 19, col: 4 });
  const v = emulateResize(raw, Buffer.byteLength(raw), sizes);
  const nums = v.lines.flatMap((l) => (/^  r(\d\d)/.exec(l) ? [Number(/r(\d\d)/.exec(l)![1])] : []));
  expect(nums.filter((k, j) => k !== nums[j - 1])).toEqual([1, 2, 3, 4, 5, 6]);
});

test("a narrowing to 60 well after the last commit leaves every committed line once", () => {
  let columns = 140;
  let raw = "";
  const sizes = [{ at: 0, cols: 140, rows: 30 }];
  const out = {
    get columns() { return columns; },
    rows: 30,
    write(text: string) {
      raw += text;
    },
  };
  const r = createRenderer(out);
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  try {
    r.commit([raceLine(1), raceLine(2)], raceStrip(140, [raceLine(3, 33)], 28), { row: 22, col: 4 });
    r.commit([raceLine(3), raceLine(4), raceLine(5)], raceStrip(140, [raceLine(6, 33)], 25), { row: 19, col: 4 });
    vi.advanceTimersByTime(500);
    sizes.push({ at: Buffer.byteLength(raw), cols: 60, rows: 30 });
    columns = 60;
    r.setLive(raceStrip(60, [raceLine(6, 33)], 25), { row: 19, col: 4 });
  } finally {
    vi.useRealTimers();
  }
  const v = emulateResize(raw, Buffer.byteLength(raw), sizes);
  const nums = v.lines.flatMap((l) => (/^  r(\d\d)/.exec(l) ? [Number(/r(\d\d)/.exec(l)![1])] : []));
  expect(nums).toEqual([1, 2, 3, 4, 5, 6]);
});

const streamNarrowing = (gapMs: number, total = 40, from = 140, to = 60) => {
  let columns = from;
  let raw = "";
  const sizes = [{ at: 0, cols: from, rows: 30 }];
  const out = {
    get columns() { return columns; },
    rows: 30,
    write(text: string) {
      raw += text;
    },
  };
  const live = (cols: number) => ["", "  ⠹ writing…", "─".repeat(cols), "❯ a1", "  a2", "  a3", "─".repeat(cols), "status"];
  const r = createRenderer(out);
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  try {
    for (let n = 1; n <= total; n++) {
      r.commit([raceLine(n)], live(from), { row: 3, col: 4 });
      vi.advanceTimersByTime(gapMs);
    }
    sizes.push({ at: Buffer.byteLength(raw), cols: to, rows: 30 });
    columns = to;
    r.setLive(live(to), { row: 3, col: 4 });
  } finally {
    vi.useRealTimers();
  }
  const v = emulateResize(raw, Buffer.byteLength(raw), sizes);
  const nums = v.lines.flatMap((l) => (/^  r(\d\d)/.exec(l) ? [Number(/r(\d\d)/.exec(l)![1])] : []));
  return { v, nums };
};

const liveRows = (lines: string[]) => ({
  activity: lines.filter((l) => /[⠀-⣿]/u.test(l)).length,
  rules: lines.filter((l) => /^─+$/.test(l)).length,
  blanks: lines.filter((l) => l === "").length,
});

test("a narrowing 15 ms after a commit during fast streaming leaves one activity row, two rules and one blank row in the whole screen and scrollback", () => {
  const { v } = streamNarrowing(15, 40, 160, 50);
  expect(liveRows(v.lines), JSON.stringify(v.lines.slice(-14))).toEqual({ activity: 1, rules: 2, blanks: 1 });
});

test("a narrowing 15 ms after a commit during fast streaming loses no reply line", () => {
  const { nums } = streamNarrowing(15, 40, 160, 50);
  expect(nums.filter((k, j) => k !== nums[j - 1])).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
});

test("a narrowing 100 ms after each commit leaves one activity row, two rules and one blank row in the whole screen and scrollback", () => {
  const { v } = streamNarrowing(100, 40, 160, 50);
  expect(liveRows(v.lines), JSON.stringify(v.lines.slice(-14))).toEqual({ activity: 1, rules: 2, blanks: 1 });
});
