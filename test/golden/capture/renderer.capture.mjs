import stringWidth from "string-width";
import { expect, test } from "vitest";
import { writeGolden } from "./support.mjs";

process.env.FORCE_COLOR = "1";
delete process.env.NO_COLOR;

const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const bold = (text) => "\x1b[1m" + text + "\x1b[22m";
const dim = (text) => "\x1b[2m" + text + "\x1b[22m";

const live = (lines, cursor) => ({ op: "live", lines, ...(cursor ? { cursor } : {}) });
const commit = (lines, next, cursor) => ({ op: "commit", lines, live: next, ...(cursor ? { cursor } : {}) });
const clear = () => ({ op: "clear" });
const size = (cols, rows) => ({ op: "size", cols, rows });
const resizeOnWrite = (cols) => ({ op: "resizeOnWrite", cols });

const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const raceLine = (n, len = 71) => `  r${String(n).padStart(2, "0")} ${"x".repeat(len)}`;
const raceStrip = (cols, content, total = 30) => [...content, ...Array(total - content.length - 8).fill(""), "spin", "─".repeat(cols), "❯ a1", "  a2", "  a3", "─".repeat(cols), "status"];
const stripRows = ["─".repeat(20), "❯ ", "─".repeat(20), "status"];
const pinnedLive = (rows, onScreen, part) => [...Array.from({ length: Math.max(0, rows - onScreen - part.length - 4) }, () => ""), ...part, ...stripRows];

const buildScripts = (createInput) => {
  const scripts = [];
  const script = (name, cols, rows, steps) => scripts.push({ name, cols, rows, steps });

  script("live-cursor-after-input", 80, 24, [live(["s", "> ab"])]);
  script("commit-above-live", 80, 24, [live(["s", "> ab"]), commit(["one", "two"], ["s", "> ab"])]);
  script("repeated-live", 80, 24, [live(["s", "> "]), commit(["one", "two"], ["s", "> "]), ...Array.from({ length: 10 }, (_, i) => live(["s", "> " + "x".repeat(i)]))]);
  script("wrap-25-at-10", 10, 24, [live(["a".repeat(25)]), live(["x"])]);
  script("six-wide-at-10", 10, 24, [live(["字".repeat(6)]), live(["x"])]);
  script("styled-wrap", 10, 24, [live([bold("abcdefgh")]), live([bold("b".repeat(25))]), live(["x"])]);
  script("taller-than-window", 20, 5, [live(Array.from({ length: 8 }, (_, i) => "l" + i)), live(["x"])]);
  script("clear-keeps-committed", 80, 24, [live(["s", "> ab"]), commit(["one", "two"], ["s", "> ab"]), clear()]);
  script("commit-once", 40, 12, [
    live(["status"]),
    commit(["unique-committed-row"], ["status"]),
    ...Array.from({ length: 5 }, (_, i) => live(["status " + i])),
    commit(["second-committed-row"], ["status 4"]),
    ...Array.from({ length: 5 }, (_, i) => live(["status again " + i])),
  ]);
  script("one-row-changed", 40, 12, [live(["top", "middle", "bottom"]), live(["top", "MIDDLE", "bottom"])]);
  script("grow-inserts", 40, 12, [live(["top", "rule", "input", "status"]), live(["top", "new", "rule", "input", "status"])]);
  script("grow-at-bottom-of-full-screen", 40, 6, [commit(["c1", "c2", "c3", "c4"], []), live(["top", "rule", "input", "status"]), live(["top", "new", "rule", "input", "status"])]);
  script("shrink-deletes", 40, 12, [live(["top", "gone", "rule", "input", "status"]), live(["top", "rule", "input", "status"])]);
  script("taller-block-rewrites-from-first-change", 20, 5, [live(["r0", "r1", "r2", "r3"]), live(["r0", "r1", "new", "r2", "r3", "r4"])]);
  script("cursor-spots", 40, 12, [
    live(["rule", "❯ ab", "rule", "status"], { row: 1, col: 4 }),
    live(["rule", "❯ abc", "rule", "status"], { row: 1, col: 5 }),
    live(["rule", "❯ abc", "rule", "status"], { row: 0, col: 2 }),
  ]);
  script("frames-with-narrowing", 30, 8, [live(["a", "b"], { row: 1, col: 1 }), live(["a", "bb", "c"]), commit(["x", "y"], ["a", "bb", "c"]), size(20, 8), live(["a", "bb", "c"]), live(["z"]), live([])]);
  const styled = (text) => "\x1b[100m\x1b[97m" + text + "\x1b[49m\x1b[39m";
  script("no-clear-screen-no-reset", 30, 8, [live([styled("bar"), "rule", "input"]), commit([styled("bar two"), "plain"], [styled("bar"), "rule", "input"]), live(["rule", "input x"]), size(12, 8), live(["rule", "input x"]), live(["rule"]), clear()]);
  script("width-change-rewraps", 20, 12, [commit(["committed"], []), live(["a".repeat(20), "b".repeat(20), "status"]), size(10, 12), live(["a".repeat(20), "b".repeat(20), "status"])]);
  for (const columns of [100, 300]) {
    const strip = ["─".repeat(columns), "❯ ", "─".repeat(columns), "status"];
    let text = "";
    const steps = [live(strip)];
    for (let i = 0; i < 80; i++) {
      text += (text ? " " : "") + "word" + i;
      steps.push(live(["● " + text, "", ...strip]));
    }
    script(`paragraph-tokens-${columns}`, columns, 46, steps);
  }
  script("rewritten-bold-row", 10, 12, [live([bold("a".repeat(25)), "status"]), live([bold("a".repeat(24) + "b"), "status"])]);
  script("rewritten-row-style-not-carried", 10, 12, [live([bold("a".repeat(15)), "status"]), live([bold("b" + "a".repeat(14)), "status2"])]);
  const growing = [];
  for (let n = 5; n < 40; n += 3) growing.push(live([bold("a".repeat(n)), "status " + n]));
  script("growing-styled-line", 10, 12, [...growing, live([bold("c".repeat(30)), "status"]), live([bold("c".repeat(12)), "status"])]);
  script("cursor-after-wide", 10, 12, [live(["a" + "字".repeat(5), "rule"], { row: 0, col: 11 })]);
  script("cursor-on-window-wide-row", 10, 12, [live(["❯ " + "x".repeat(8), "rule", "status"], { row: 0, col: 10 })]);
  script("window-wide-row-rewritten", 10, 12, [live(["x".repeat(10), "status"]), live(["y".repeat(10), "status"])]);
  script("hidden-cursor-toggle", 40, 12, [live(["ask", "rule"], { row: 0, col: 3, hidden: true }), live(["ask", "rule"], { row: 0, col: 3 }), live(["ask", "rule"])]);
  for (const columns of [100, 300]) {
    const rule = dim("─".repeat(columns));
    const strip = [rule, "❯ ", rule, "status"];
    script(`commit-unchanged-strip-${columns}`, columns, 46, [live(["● partial", "", ...strip]), commit(["● finished line"], ["● next", "", ...strip])]);
  }
  script("commit-nothing", 40, 12, [live(["top", "rule", "status"]), commit([], ["top", "rule", "status"])]);
  const spans = [[36, 39], ...[30, 31, 32, 33, 34, 35, 36, 37, 90, 91, 92, 93, 94, 95, 96, 97].map((c) => [c, 39]), ...[40, 41, 42, 43, 44, 45, 46, 47, 100, 101, 102, 103, 104, 105, 106, 107].map((c) => [c, 49])];
  for (const [code, closer] of spans) script(`settle-span-${code}`, 10, 24, [commit([`\x1b[${code}m${"x".repeat(25)}\x1b[${closer}m`], [])]);
  script("settle-256-foreground", 10, 24, [commit([`\x1b[38;5;63m${"x".repeat(25)}\x1b[39m`], [])]);
  script("settle-foreground-replaced", 10, 24, [commit([`\x1b[38;5;63m${"a".repeat(6)}\x1b[31m${"b".repeat(12)}\x1b[39m`], [])]);
  script("settle-all-slots", 10, 24, [commit([`\x1b[1m\x1b[3m\x1b[4m\x1b[36m\x1b[102m${"y".repeat(25)}\x1b[49m\x1b[39m\x1b[24m\x1b[23m\x1b[22m`], [])]);
  script("settle-closed-span", 10, 24, [commit([`\x1b[36m${"a".repeat(10)}\x1b[39m${"b".repeat(10)}`], [])]);
  const pinRows = 12;
  script("pinning-live-height", 20, pinRows, [live(pinnedLive(pinRows, 0, [])), ...[["p1"], ["p1", "p2", "p3"], [], ["p1", "p2"], ["x"], []].map((part) => live(pinnedLive(pinRows, 0, part)))]);
  script("pinning-commit-takes-blank", 20, pinRows, [live(pinnedLive(pinRows, 0, ["live"])), commit(["c1"], pinnedLive(pinRows, 1, ["live"]))]);
  const pinSteps = [live(pinnedLive(pinRows, 0, []))];
  let committed = 0;
  for (const count of [1, 2, 3, 1, 3, 2, 1, 3, 3, 2]) {
    const added = Array.from({ length: count }, () => "c" + String(++committed).padStart(2, "0"));
    pinSteps.push(commit(added, pinnedLive(pinRows, committed, [])));
  }
  script("pinning-commit-past-reserve", 20, pinRows, pinSteps);
  script("narrowing-during-commit-write", 140, 30, [
    commit([raceLine(1), raceLine(2)], raceStrip(140, [raceLine(3, 33)], 28), { row: 22, col: 4 }),
    resizeOnWrite(60),
    commit([raceLine(3), raceLine(4), raceLine(5)], raceStrip(140, [raceLine(6, 33)], 25), { row: 19, col: 4 }),
    live(raceStrip(60, [raceLine(6, 33)], 25), { row: 19, col: 4 }),
  ]);
  script("narrowing-after-commits", 140, 30, [
    commit([raceLine(1), raceLine(2)], raceStrip(140, [raceLine(3, 33)], 28), { row: 22, col: 4 }),
    commit([raceLine(3), raceLine(4), raceLine(5)], raceStrip(140, [raceLine(6, 33)], 25), { row: 19, col: 4 }),
    size(60, 30),
    live(raceStrip(60, [raceLine(6, 33)], 25), { row: 19, col: 4 }),
  ]);
  const streamLive = (cols) => ["", "  ⠹ writing…", "─".repeat(cols), "❯ a1", "  a2", "  a3", "─".repeat(cols), "status"];
  script("narrowing-while-streaming", 160, 30, [...Array.from({ length: 40 }, (_, i) => commit([raceLine(i + 1)], streamLive(160), { row: 3, col: 4 })), size(50, 30), live(streamLive(50), { row: 3, col: 4 })]);
  script("taller-and-shorter-window", 30, 10, [live(["a", "b", "rule", "input", "status"], { row: 3, col: 2 }), size(30, 14), live(["a", "b", "rule", "input", "status"], { row: 3, col: 2 }), size(30, 4), live(["a", "b", "rule", "input", "status"], { row: 3, col: 2 }), size(30, 10), live(["rule", "input", "status"], { row: 1, col: 2 })]);

  const emojiText = "thanks, that looks great 👍🏽 please also add a test for the empty case and run it all again before you stop";
  const emojiInput = createInput();
  emojiInput.insert(emojiText);
  script("input-rows-skin-tone-80", 80, 24, [live(emojiInput.view(80, 8).rows)]);
  const random = seeded(1313);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const letters = "abcdefghijklmnopqrstuvwxyz0123456789";
  const wide = "字漢語日本文你好世界";
  const multi = ["👍🏽", "🇮🇳", "👨‍👩‍👧", "❤️"];
  const widths = [16, 24, 40, 60, 80, 100];
  for (let i = 0; i < 60; i++) {
    const length = 10 + Math.floor(random() * 70);
    let text = "";
    for (let k = 0; k < length; k++) {
      const roll = random();
      if (roll < 0.4) text += pick(letters);
      else if (roll < 0.55) text += " ";
      else if (roll < 0.65) text += pick(wide);
      else if (roll < 0.7) text += "\t";
      else if (roll < 0.75) text += "\n";
      else text += pick(multi);
    }
    const width = widths[i % widths.length];
    const input = createInput();
    input.insert(text);
    script(`input-rows-generated-${i}-full`, width, 1000, [live(input.view(width, 1000).rows)]);
    script(`input-rows-generated-${i}-shown`, width, 24, [live(input.view(width, 8).rows)]);
  }
  return scripts;
};

const play = (createRenderer, script) => {
  const out = {
    columns: script.cols,
    rows: script.rows,
    pending: undefined,
    written: "",
    writes: 0,
    write(text) {
      if (out.pending !== undefined) {
        out.columns = out.pending;
        out.pending = undefined;
      }
      out.written += text;
      out.writes++;
    },
  };
  const renderer = createRenderer(out);
  let cursor;
  for (const step of script.steps) {
    out.written = "";
    out.writes = 0;
    if (step.op === "live") {
      renderer.setLive(step.lines, step.cursor);
      cursor = step.cursor;
    } else if (step.op === "commit") {
      expect(step.cursor === undefined && cursor !== undefined, `${script.name}: a commit without a cursor after one with a cursor`).toBe(false);
      renderer.commit(step.lines, step.live, step.cursor);
      cursor = step.cursor;
    } else if (step.op === "clear") {
      renderer.clear();
      cursor = undefined;
    } else if (step.op === "size") {
      out.columns = step.cols;
      out.rows = step.rows;
    } else out.pending = step.cols;
    expect(out.writes, script.name).toBeLessThanOrEqual(1);
    if (out.written) {
      expect(out.written.startsWith(SYNC_BEGIN) && out.written.endsWith(SYNC_END), script.name).toBe(true);
      expect(out.written.split(SYNC_BEGIN).length + out.written.split(SYNC_END).length, script.name).toBe(4);
      expect(out.written.includes("\x1b[2J") || /\x1b\[0?m/.test(out.written), script.name).toBe(false);
    }
    step.out = out.written;
  }
  return script;
};

test("capture renderer", async () => {
  const { createRenderer, look, setBackground, wrap, wrapWords, settle } = await import("@ts/tui/renderer");
  const { createInput } = await import("@ts/tui/input");
  const pc = (await import("picocolors")).default;
  expect(pc.isColorSupported).toBe(true);

  const wrapCases = [
    ["a".repeat(25), 10],
    ["字".repeat(6), 10],
    [bold("b".repeat(25)), 10],
    [bold("abcdefgh"), 10],
    [dim("─".repeat(25)), 10],
    ["👍🏽".repeat(7), 5],
    ["e\u0301".repeat(12), 5],
    ["ab字cd字", 3],
    ["a字", 2],
    ["", 10],
    ["exactly10!", 10],
    ["🇯🇵🇺🇸🇬🇧", 3],
    ["x👨‍👩‍👧y", 3],
    ["tab\there\tand\tthere", 4],
    ["\x1b[38;5;63m" + "z".repeat(12) + "\x1b[39m", 5],
    ["mixed 字 and 👍🏽 text wrapping", 7],
  ].map(([line, cols]) => ({ line, cols, rows: wrap(line, cols) }));

  const wrapWordsCases = [
    ["the quick brown fox jumps over the lazy dog", 10, false],
    ["a  b   c", 3, false],
    ["supercalifragilistic word", 5, false],
    ["see /usr/local/share/very/long/path here", 10, true],
    ["see /usr/local/share/very/long/path here", 10, false],
    [bold("") + " word", 8, false],
    ["字字字字字字 字", 5, false],
    [" leading and trailing ", 8, false],
    ["", 5, false],
    ["x", 1, false],
    ["👍🏽 👍🏽 👍🏽", 4, false],
    ["a\tb c", 3, false],
    ["word" + bold("x") + " next", 6, false],
    ["one two  three   four", 9, false],
    ["a/b c/d e", 3, true],
    ["fits exactly", 12, false],
    ["the text is " + bold("bold here") + " and plain", 11, false],
  ].map(([text, width, keepPaths]) => ({ text, width, keepPaths, rows: wrapWords(text, width, keepPaths) }));

  const settleInputs = [
    wrap(`\x1b[36m${"x".repeat(25)}\x1b[39m`, 10),
    wrap(`\x1b[38;5;63m${"x".repeat(25)}\x1b[39m`, 10),
    wrap(`\x1b[38;5;63m${"a".repeat(6)}\x1b[31m${"b".repeat(12)}\x1b[39m`, 10),
    wrap(`\x1b[1m\x1b[3m\x1b[4m\x1b[36m\x1b[102m${"y".repeat(25)}\x1b[49m\x1b[39m\x1b[24m\x1b[23m\x1b[22m`, 10),
    wrap(`\x1b[36m${"a".repeat(10)}\x1b[39m${"b".repeat(10)}`, 10),
    ["\x1b[1mab", "cd\x1b[22m"],
    ["\x1b[1m\x1b[2ma", "b\x1b[22m", "c"],
    ["\x1b[2ma\x1b[22m\x1b[1mb", "c", "d\x1b[22m"],
    ["\x1b[100m\x1b[97mbar", "more", "end\x1b[49m\x1b[39m"],
    ["plain", "rows"],
    [],
    ["\x1b[7msel", "ected\x1b[27m"],
  ];
  const settleCases = settleInputs.map((rows) => ({ rows, settled: settle(rows) }));

  const samples = ["x", "two words", "a\x1b[22mb", "\x1b[22mstart", "a\x1b[39mb", "a\x1b[24mb", "a\x1b[49m\x1b[39mb", ""];
  const styles = {};
  for (const name of ["bar", "bold", "reverse", "dim", "italic", "underline", "red", "yellow", "heading"]) styles[name] = samples.map((text) => ({ text, out: look[name](text) }));
  styles.tableBorder = samples.map((text) => ({ text, out: look.table.border(text) }));
  const accents = [0, 0.25, 0.4999, 0.5, 0.75, 1].map((luminance) => {
    setBackground(luminance);
    return { luminance, code: samples.map((text) => ({ text, out: look.code(text) })), link: samples.map((text) => ({ text, out: look.link(text) })) };
  });
  setBackground(1);
  const lookGolden = {
    glyphs: {
      assistant: look.assistant,
      prompt: look.prompt,
      bullet: look.bullet,
      nested: look.nested,
      corner: look.corner,
      shellMark: look.shellMark,
      ellipsis: look.ellipsis,
      spinner: look.spinner,
      hang: look.hang,
      table: Object.fromEntries(Object.entries(look.table).filter(([, value]) => typeof value === "string")),
    },
    gutter: look.gutter,
    wrapped: look.wrapped,
    rules: [0, 1, 5, 40].map((columns) => ({ columns, out: look.rule(columns) })),
    styles,
    accents,
    keys: Object.keys(look),
  };

  const reproStrip = (cols) => ["─".repeat(cols), "❯ ", "─".repeat(cols), "0/400k · model · in 0 out 0 · cwd"];
  const reproPinned = (rows, onScreen, cols) => [...Array.from({ length: Math.max(0, rows - onScreen - 4) }, () => ""), ...reproStrip(cols)];
  const shownAfter = (cols, rows, steps, next) => {
    const out = { columns: cols, rows, write() {} };
    const renderer = createRenderer(out);
    for (const step of steps) step.op === "live" ? renderer.setLive(step.lines) : renderer.commit(step.lines, step.live);
    Object.assign(out, next);
    return renderer.shown();
  };
  const reproA = [live(reproPinned(46, 0, 40)), commit(Array.from({ length: 10 }, (_, i) => `c${i}`), reproPinned(46, 10, 40))];
  const reproB = [live(reproPinned(12, 0, 100)), commit(["a".repeat(100), "b".repeat(100)], reproPinned(12, 2, 100))];
  const repros = [
    { name: "repro-a-resize-to-fewer-rows-with-committed-lines", cols: 40, rows: 46, steps: [...reproA, size(40, 40), live(reproPinned(40, shownAfter(40, 46, reproA, { rows: 40 }), 40))] },
    { name: "repro-b-narrow-with-committed-window-wide-lines", cols: 100, rows: 12, steps: [...reproB, size(50, 12), live(reproPinned(12, shownAfter(100, 12, reproB, { columns: 50 }), 50))] },
  ];
  const scripts = [...buildScripts(createInput), ...repros].map((script) => play(createRenderer, script));
  for (const s of scripts.filter((s) => s.name.startsWith("paragraph-tokens"))) expect(Math.max(...s.steps.slice(1).map((step) => Buffer.byteLength(step.out)))).toBeLessThan(1024);
  expect(scripts.find((s) => s.name === "commit-nothing").steps[1].out).toBe("");
  expect(scripts.find((s) => s.name === "window-wide-row-rewritten").steps[1].out).toContain("\r\x1b[2K" + "y".repeat(10));
  expect(stringWidth("字")).toBe(2);

  writeGolden("renderer", {
    markers: { syncBegin: SYNC_BEGIN, syncEnd: SYNC_END, forbidden: ["\x1b[2J", "\x1b[0m", "\x1b[m"] },
    wrap: wrapCases,
    wrapWords: wrapWordsCases,
    settle: settleCases,
    look: lookGolden,
    scripts,
  });
});
