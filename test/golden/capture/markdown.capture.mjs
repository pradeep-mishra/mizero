import stringWidth from "string-width";
import { expect, test } from "vitest";
import { writeGolden } from "./support.mjs";

process.env.FORCE_COLOR = "1";
delete process.env.NO_COLOR;

const WIDTHS = [20, 40, 100, 300];

const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const lexicon = ["alpha", "beta", "gamma", "delta", "omega", "tree", "lambda", "x", "mizero", "row"];
const pick = (r) => lexicon[Math.floor(r() * lexicon.length)];

const cell200 = Array.from({ length: 40 }, (_, i) => `cw${i}`).join(" ").slice(0, 200);
const code14 = `let total = ${Array.from({ length: 14 }, (_, i) => `n${String(i).padStart(2, "0")}xx`).join(" + ")};`;
const splitReply = [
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
  code14,
  "```",
  "",
  "| Name | Role | Notes |",
  "|---|---|---|",
  `| ada | dev | ${cell200} |`,
  "| bob | ops | short |",
  "",
  `Long word: ${"Z".repeat(150)} end.`,
  "",
  "a **bold to the end",
  "",
].join("\n");

const wideCell = Array.from({ length: 40 }, (_, i) => `w${i}xyz`).join(" ").slice(0, 200);
const longWords = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");

const replies = [
  ["paragraph-wraps", "alpha beta gamma delta epsilon zeta eta theta iota kappa\n"],
  ["words-wrap-at-spaces", "aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj"],
  ["word-400-chars", `${"x".repeat(400)}\n`],
  ["long-word-after-short-words", `ab ${"y".repeat(30)} cd\n`],
  ["only-spaces", "   \n   \n"],
  ["blank-row-between-blocks", "a\n\nb\n"],
  ["many-blank-lines", "a\n\n\n\nb\n"],
  ["whitespace-blank-lines", "a\n   \n\t\nb\n"],
  ["leading-and-trailing-blanks", "\n\nintro\n\n\n- one\n- two\n\n\n```\ncode\n```\n\n\n"],
  ["bold-italic-code", "x **bold** y *it* z `code` w\n"],
  ["styled-everything", "# Head\n\nuse `parse` and [docs](https://example.com/docs) and **b** *i*\n\n```\ncode\n```\n"],
  ["link-with-address", "see [docs](https://example.com/docs) now\n"],
  ["link-text-is-address", "go [https://example.com](https://example.com) now\n"],
  ["headings", "# Title\n\ntext\n"],
  ["heading-mid", "intro\n\n## Sub\n\nafter\n"],
  ["heading-tight", "intro\n### Deep\nafter\n"],
  ["lists-nested", "intro\n\n- one\n- two\n  - nested\n    - deeper\n- three\n"],
  ["list-ordered", "intro\n\n3. three\n4. four\n  - sub\n"],
  ["list-wrapped", "intro\n\n- aaa bbb ccc ddd eee fff\n  - ggg hhh iii jjj kkk lll\n1. mmm nnn ooo ppp qqq rrr\n"],
  ["list-paren-ordered", "1) one\n2) two\n"],
  ["list-star-and-plus", "* star\n+ plus\n"],
  ["fence-with-language", "intro\n\n```ts\nconst a = **1**;\n# not a heading `x`\n```\n\nafter\n"],
  ["fence-wrapped", `\`\`\`\n${"alpha beta gamma ".repeat(4)}\n\`\`\`\n`],
  ["fence-open", "intro\n\n```\nopen line\nlast bit"],
  ["fence-open-with-newline", "intro\n\n```\nopen line\nlast bit\n"],
  ["fence-first", "```\ncode\n```\n\ntext\n"],
  ["fence-only", "```\ncode only\n```\n"],
  ["fence-indented-code", "```\n  indented\n    deeper\n```\n"],
  ["fence-long-word", `\`\`\`\n${"q".repeat(120)}\n\`\`\`\n`],
  ["marker-open-bold", "a **bold to the end\n"],
  ["marker-open-code", "see `half code\n"],
  ["marker-star-arithmetic", "2 * 3 = 6\n"],
  ["marker-orphan-closer", "**starts here\n** and ends\n"],
  ["marker-open-em-orphan", "*starts here\n* and ends\n"],
  ["marker-code-across-lines", "a `code start\nend` b\n"],
  ["marker-glob", "run *.rs and src/*.ts files\n"],
  ["marker-escaped-stars", "a \\*b\\* c\n"],
  ["marker-intraword", "a*b*c and 2*3 = 6\n"],
  ["marker-three-lines", "**one\ntwo\nthree** four\n"],
  ["marker-bullet-with-star", "- a*b item\n- plain\n"],
  ["marker-www-autolink", "visit www.example.com or mail me@example.com now\n"],
  ["marker-u2e3a", "a \u2e3a b\n"],
  ["pipe-in-paragraph", "a | b | c\nnext\n"],
  ["controls-esc-cr", "a\x1b[31mb\x1b[0m c\rd\n"],
  ["controls-crlf", "one\r\ntwo\r\n"],
  ["controls-tab-bel", "a\tb\x07\n"],
  ["controls-in-fence", "```\na\tb\x01c\n```\n"],
  ["controls-in-heading", "# a\tb\x1bc\n"],
  ["controls-in-list", "- a\tb\x07\n"],
  ["controls-in-table", "| a\tb | c\x01 |\n|---|---|\n| 1 | 2 |\n"],
  ["commit-rule-text", "# Plan\n\nuse `parse` now and **bold** text that wraps around the window edge\n\n- one\n  - two\n\n```\nlet x = 1\n```\n"],
  ["live-width-text", `${"word ".repeat(40)}\n${"z".repeat(90)}\n- item ${"q ".repeat(30)}\n`],
  ["table-small", "intro\n\n| Name | Qty |\n|---|---|\n| banana | 3 |\n| fig | 12 |\n"],
  ["table-styled-cells", "| h |\n|---|\n| **b** |\n| `c` |\n"],
  ["table-one-column", "intro\n\n| h |\n|---|\n| v |\n"],
  ["table-only", "| a | b |\n|---|---|\n| 1 | 2 |\n"],
  ["table-shrinks", `intro\n\n| Alpha | Beta | Cee |\n|---|---|---|\n| ${Array(10).fill("aaa").join(" ")} | bbbbbbbb | ccccc |\n`],
  ["table-wrapped-cell", "| Item | Memo |\n|---|---|\n| x | aaa bbb ccc ddd |\n"],
  ["table-wide-cell", `| One | Two | Three |\n|---|---|---|\n| a | ${wideCell} | c |\n| d | e | f |\n`],
  ["table-longest-word", `| A | B |\n|---|---|\n| supercalifragilistic and some more words in this cell | other words here SUPERCALIFRAGILISTIC then more |\n`],
  ["table-forced-narrow", "| aaaaaaaaaa | bbbbbbbbbb | cccccccccc |\n|---|---|---|\n| dddddddddd | eeeeeeeeee | ffffffffff |\n"],
  ["table-between-blocks", "intro\n\n| a |\n|---|\n| 1 |\n\nafter\n"],
  ["table-then-text-no-gap", "| a | b |\n|---|---|\n| 1 | 2 |\nafter\n"],
  ["table-aligned-delimiters", "| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |\n"],
  ["table-delimiter-no-edge-pipes", "| a | b |\n--|--\n| 1 | 2 |\n"],
  ["table-short-row", "| a | b | c |\n|---|---|---|\n| 1 |\n"],
  ["table-long-row", "| a | b |\n|---|---|\n| 1 | 2 | 3 |\n"],
  ["table-cjk", "| 名前 | 数 |\n|---|---|\n| 字漢語 | 12 |\n"],
  ["table-two-tables", "| a |\n|---|\n| 1 |\n\n| bbbb |\n|---|\n| 2 |\n"],
  ["table-header-only", "| a | b |\n"],
  ["table-header-only-then-text", "| a | b |\n| c | d |\nnext\n"],
  ["table-header-only-styled", "| **a** | `b` |\nnext\n"],
  ["table-without-leading-pipes", "a | b\n--|--\n1 | 2\n"],
  ["table-indented", "  | h1 | h2 |\n  |---|---|\n  | a | b |\n\nafter\n"],
  ["table-half-sent-last-row", "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | "],
  ["table-half-sent-no-trailing-pipe", "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4"],
  ["table-in-fence", "```\n| a | b |\n|---|---|\n```\n"],
  ["split-reply", splitReply],
  ["emoji-and-cjk", "字字字 alpha 😀😀 beta 字漢語 **字** `😀`\n"],
  ["emoji-wrap", `${"😀 ".repeat(30)}\n`],
  ["cjk-wrap", `${"字".repeat(70)}\n`],
  ["combining-and-zwj", "e\u0301 e\u0301 👨\u200d👩\u200d👧 🇯🇵 ❤\ufe0f text\n"],
  ["long-link-address", `[x](https://example.com/${"p".repeat(120)})\n`],
  ["long-bold-run", `**${"bold ".repeat(40)}**\n`],
  ["long-code-run", `\`${"code ".repeat(40)}\`\n`],
  ["heading-wrapped", `## ${"head ".repeat(30)}\n`],
  ["nested-three-deep-list", "- a\n  - b\n    - c\n      - d\n        - e\n"],
  ["list-with-inline", "- **a** and `b`\n  - [c](https://x.y)\n1. *d*\n"],
  ["blank-between-list-items", "- a\n\n- b\n\n\n- c\n"],
  ["paragraph-then-list-then-paragraph", "text\n- item\nmore text\n"],
  ["fence-then-text-tight", "```\ncode\n```\ntext\n"],
  ["no-trailing-newline", "alpha beta gamma delta epsilon zeta eta theta iota kappa"],
  ["single-newline", "\n"],
  ["empty", ""],
];

const narrow = [
  ["wide-char-in-first-column", "| 字 | b | c | d |\n|---|---|---|---|\n", [17, 16, 15, 14, 12, 10]],
  ["wide-char-in-first-column-with-body", "| 字 | b | c | d |\n|---|---|---|---|\n| 字 | 字字 | x | y |\n", [17, 16, 15, 12]],
  ["wide-char-in-last-column", "| a | b | c | 字 |\n|---|---|---|---|\n| 1 | 2 | 3 | 字 |\n", [17, 16, 15, 12]],
  ["wide-char-in-middle-column", "| a | 字字 | c |\n|---|---|---|\n| 1 | 字 | 3 |\n", [17, 14, 12, 10, 8]],
  ["emoji-in-table", "| \ud83d\ude00 | b | c | d |\n|---|---|---|---|\n| \ud83d\udc4d\ud83c\udffd | b | c | d |\n", [17, 16, 14, 12]],
  ["combining-in-table", "| e\u0301 | b | c | d |\n|---|---|---|---|\n| n\u0303 | b | c | d |\n", [17, 14, 12]],
  ["wide-table-with-words", "| \u8868\u793a | word word | \u5e45 |\n|---|---|---|\n| \u8868\u793a\u8868\u793a | a long cell of words | x |\n", [17, 16, 15, 14, 13, 12, 11, 10]],
  ["five-columns-wide-char", "| 字 | b | c | d | e |\n|---|---|---|---|---|\n| 字 | b | c | d | e |\n", [17, 16, 15, 14, 13, 12]],
  ["one-column-wide-char", "| 字字字字字 |\n|---|\n| 字字字字字字 |\n", [17, 12, 8, 5, 4, 3]],
  ["tiny-widths-paragraph", "alpha beta 字字 gamma delta\n", [17, 12, 8, 5, 3, 2, 1]],
  ["tiny-widths-list-and-fence", "- item 字字 here\n  - nested \ud83d\ude00 item\n\n```\ncode 字字 line\n```\n", [17, 12, 8, 5]],
];

const controls = ["a\x1b[31mb\x1b[0m c\rd", "a\tb\x07", "\x1b", "\r", "\x07", "\t", "\x00\x01\x1f\x7f", "plain text", "a\tb\tc", "\x1b[31mred\x1b[0m", "line\nbreak", "e\u0301 字 😀\x07"];

const run = (md, steps) => steps.map((step) => (step[0] === "end" ? md.end() : md.push(step[1], step[2])));
const rowsOf = (outputs) => outputs.flatMap((out) => out.commit);

test("capture markdown", async () => {
  const { createMarkdown, escapeControls } = await import("@ts/tui/markdown");
  const drain = (text, width, cuts) => {
    const md = createMarkdown();
    const pieces = [0, ...cuts, text.length].map((c, i, all) => text.slice(c, all[i + 1] ?? text.length)).slice(0, -1);
    const outputs = pieces.map((piece) => md.push(piece, width));
    outputs.push(md.end());
    return outputs;
  };
  const everyCut = (text) => Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => i + 1);

  const names = replies.map(([name]) => name);
  expect(new Set(names).size).toBe(names.length);
  const replyGolden = replies.map(([name, text]) => ({
    name,
    text,
    widths: WIDTHS.map((width) => {
      const md = createMarkdown();
      const pushed = md.push(text, width);
      const ended = md.end();
      const rows = [...pushed.commit, ...ended.commit];
      const chars = drain(text, width, everyCut(text));
      expect(rowsOf(chars), `${name} ${width} chars`).toEqual(rows);
      for (const at of everyCut(text)) {
        const cut = drain(text, width, [at]);
        expect(rowsOf(cut), `${name} ${width} cut ${at}`).toEqual(rows);
        for (const out of cut.slice(0, -1)) for (const row of [...out.commit, ...out.live]) expect(stringWidth(row), `${name} ${width} cut ${at}`).toBeLessThanOrEqual(width);
      }
      expect(ended.live).toEqual([]);
      for (const out of chars) for (const row of [...out.commit, ...out.live]) expect(stringWidth(row), `${name} ${width} chars`).toBeLessThanOrEqual(width);
      return { width, push: { commit: pushed.commit, live: pushed.live }, end: { commit: ended.commit }, rows };
    }),
  }));

  const tableChunks = ["  | h1 | h2 |\n", "  ", "|---|---|\n", "  ", "| a | b |\n", "\nafter\n"];
  const scripts = [
    ["commit-rule", [["push", "one", 40], ["push", "\n", 40], ["push", "tw", 40], ["push", "o\nthree", 40], ["end"]]],
    ["open-fence", [["push", "intro\n\n```\nopen line\nlast bit", 40], ["end"]]],
    ["narrower-window", [["push", "alpha beta gamma delta epsilon zeta", 40], ["push", " eta", 14], ["end"]]],
    ["table-lines-stay-live", [["push", "intro\n\n", 40], ["push", "| a | b |\n", 40], ["push", "|---|---|\n", 40], ["push", "| 1 | 2 |\n| 3 | ", 40], ["push", "4 |\n", 40], ["push", "af", 40], ["end"]]],
    ["header-before-delimiter", [["push", "| a | b |\n| c | d |\n", 40], ["push", "next", 40], ["end"]]],
    ["header-only-end-first", [["push", "| a | b |\n", 40], ["end"]]],
    ["table-fits-ending-push", [["push", `| A | B |\n|---|---|\n| ${longWords} | ${longWords} |\n`, 100], ["push", "after\n", 60], ["end"]]],
    ["indented-table-chunks", [...tableChunks.map((chunk) => ["push", chunk, 60]), ["end"]]],
    ["orphan-closer", [["push", "**starts here\n", 40], ["push", "** and ends\n", 40], ["end"]]],
    ["bold-open-then-line", [["push", "a **bold\nnext line", 40], ["push", "\nthird", 40], ["end"]]],
    ["fence-open-live", [["push", "```\nco", 30], ["push", "de\n```\nafter", 30], ["end"]]],
    ["width-change-mid-table", [["push", "| a | b |\n|---|---|\n| 1 | 2 |\n", 80], ["push", "\n", 30], ["push", "x", 20], ["end"]]],
    ["blank-line-pending", [["push", "a\n", 40], ["push", "\n", 40], ["push", "b", 40], ["end"]]],
    ["end-twice", [["push", "tail", 40], ["end"], ["end"]]],
  ].map(([name, steps]) => ({ name, steps, outputs: run(createMarkdown(), steps) }));

  const gen = (seed) => {
    const r = seeded(seed);
    const line = () =>
      Array.from({ length: 3 + Math.floor(r() * 9) }, () => {
        const k = r();
        const w = pick(r);
        if (k < 0.1) return `**${w}**`;
        if (k < 0.2) return `*${w}*`;
        if (k < 0.3) return `\`${w}\``;
        if (k < 0.38) return `[${w}](https://e.com/${w})`;
        if (k < 0.42) return "q".repeat(20 + Math.floor(r() * 60));
        if (k < 0.46) return "字字字" + w;
        return w;
      }).join(" ");
    const blocks = [];
    for (let b = 0, n = 2 + Math.floor(r() * 5); b < n; b++) {
      const k = r();
      if (k < 0.3) blocks.push(Array.from({ length: 1 + Math.floor(r() * 3) }, () => (r() < 0.2 ? `${line()} **${pick(r)}` : line())).join("\n"));
      else if (k < 0.4) blocks.push(`${"#".repeat(1 + Math.floor(r() * 3))} ${pick(r)} ${pick(r)}`);
      else if (k < 0.6) blocks.push(Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => `${i > 0 && r() < 0.3 ? "  " : ""}${r() < 0.4 ? `${i + 1}. ` : "- "}${line()}`).join("\n"));
      else if (k < 0.75) blocks.push(["```", ...Array.from({ length: 1 + Math.floor(r() * 3) }, () => `${pick(r)} **raw** \`tick\` ${"w".repeat(Math.floor(r() * 50))}`), "```"].join("\n"));
      else {
        const columns = 1 + Math.floor(r() * 3);
        const rowOf = () => `| ${Array.from({ length: columns }, () => line()).join(" | ")} |`;
        blocks.push([rowOf(), `|${Array(columns).fill("---").join("|")}|`, ...Array.from({ length: 1 + Math.floor(r() * 3) }, rowOf)].join("\n"));
      }
    }
    return `${blocks.join("\n\n")}\n`;
  };
  const genSplit = Array.from({ length: 200 }, (_, i) => {
    const r = seeded(7000 + i);
    const src = gen(3000 + i);
    const width = 20 + Math.floor(r() * 281);
    const cuts = Array.from({ length: 1 + Math.floor(r() * 12) }, () => Math.floor(r() * src.length)).sort((a, b) => a - b);
    const whole = rowsOf(drain(src, width, []));
    const split = drain(src, width, cuts);
    expect(rowsOf(split), `gen-split ${i}`).toEqual(whole);
    expect(split.at(-1).live).toEqual([]);
    return { src, width, cuts, rows: whole };
  });

  const genWrap = Array.from({ length: 200 }, (_, i) => {
    const r = seeded(5000 + i);
    const width = 20 + Math.floor(r() * 281);
    const words = Array.from({ length: 5 + Math.floor(r() * 40) }, () => (r() < 0.15 ? "k".repeat(width - 1 + Math.floor(r() * 20)) : pick(r) + (r() < 0.3 ? pick(r) : "")));
    const src = `${words.join(" ")}\n`;
    const cuts = Array.from({ length: 6 }, () => Math.floor(r() * src.length)).sort((a, b) => a - b);
    const outputs = drain(src, width, cuts);
    for (const out of outputs) for (const row of [...out.commit, ...out.live]) expect(stringWidth(row), `gen-wrap ${i}`).toBeLessThanOrEqual(width);
    expect(rowsOf(outputs), `gen-wrap ${i}`).toEqual(rowsOf(drain(src, width, [])));
    return { src, width, words, cuts, rows: rowsOf(outputs) };
  });

  const narrowGolden = narrow.flatMap(([name, text, widths]) =>
    widths.map((width) => {
      const md = createMarkdown();
      const pushed = md.push(text, width);
      const ended = md.end();
      return { name, text, width, rows: [...pushed.commit, ...ended.commit] };
    }),
  );

  writeGolden("markdown", {
    narrow: narrowGolden,
    widths: WIDTHS,
    replies: replyGolden,
    scripts,
    controls: controls.map((text) => ({ text, out: escapeControls(text) })),
    genSplit,
    genWrap,
  });
}, 600000);
