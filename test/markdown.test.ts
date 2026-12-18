import { Lexer, type Token } from "marked";
import stringWidth from "string-width";
import { isForeground, label, name, tokens } from "./sgr";
import { expect, test } from "vitest";

process.env.FORCE_COLOR = "1";
delete process.env.NO_COLOR;

type Out = { commit: string[]; live: string[] };

const run = async (src: string, width = 40, cuts: number[] = []) => {
  const { createMarkdown } = await import("../src-ts/tui/markdown");
  const md = createMarkdown();
  const steps: Out[] = [];
  let at = 0;
  for (const cut of [...cuts, src.length]) {
    steps.push(md.push(src.slice(at, cut), width));
    at = cut;
  }
  steps.push(md.end());
  return { steps, rows: steps.flatMap((s) => s.commit), live: steps.at(-1)!.live };
};

const plain = (row: string) => row.replace(/\x1b\[[\d;]*m/g, "");
const plains = (rows: string[]) => rows.map(plain);
const gutterRow = /^(?:● | {2})│ /;

const cellsOf = (row: string) => {
  const on = new Set<number>();
  const out: { ch: string; on: string }[] = [];
  for (const part of row.split(/(\x1b\[[\d;]*m)/)) {
    const m = part.match(/^\x1b\[([\d;]*)m$/);
    if (!m) {
      for (const ch of part) out.push({ ch, on: label(on) });
      continue;
    }
    for (const code of tokens(m[1]!)) {
      if (code === 0) on.clear();
      else if (code === 22) (on.delete(1), on.delete(2));
      else if (code === 23) on.delete(3);
      else if (code === 24) on.delete(4);
      else if (code === 39) [...on].filter(isForeground).forEach((c) => on.delete(c));
      else if (code === 49) [...on].filter((c) => (c >= 40 && c <= 47) || (c >= 100 && c <= 107)).forEach((c) => on.delete(c));
      else on.add(code);
    }
  }
  return { cells: out, end: [...on].join(",") };
};

const styleOf = (rows: string[], word: string) => {
  for (const row of rows) {
    const { cells } = cellsOf(row);
    const text = cells.map((c) => c.ch).join("");
    const i = text.indexOf(word);
    if (i >= 0) return [...new Set(cells.slice(i, i + word.length).map((c) => c.on))];
  }
  throw new Error(`no row holds ${word}`);
};

const codes = (rows: string[]) => [...rows.join("").matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => tokens(m[1]!).map(name));
const allowed = new Set(["1", "2", "3", "4", "22", "23", "24", "38;5;63", "38;5;111", "39"]);

test("a paragraph's first row is '● ' and every other row starts at column 2, none wider than 20", async () => {
  const { rows } = await run("alpha beta gamma delta epsilon zeta eta theta iota kappa\n", 20);
  const p = plains(rows);
  expect(p.length).toBeGreaterThan(2);
  expect(p[0]!.startsWith("● ")).toBe(true);
  for (const row of p.slice(1)) expect(/^ {2}\S/.test(row), row).toBe(true);
  for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(20);
  expect(p.join(" ").replace(/\s+/g, " ").replace("● ", "")).toBe("alpha beta gamma delta epsilon zeta eta theta iota kappa");
});

test("words wrap at spaces and a word that fits is never split", async () => {
  const src = "aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj";
  const { rows } = await run(src, 12);
  const tokens = plains(rows).flatMap((r) => r.split(/\s+/).filter((t) => t && t !== "●"));
  expect(tokens).toEqual(src.split(" "));
  for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(12);
});

test("a 400-character word at 20 columns breaks mid-word, 18 characters a row, and loses nothing", async () => {
  const { rows } = await run(`${"x".repeat(400)}\n`, 20);
  for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(20);
  const p = plains(rows);
  expect(p[0]).toBe(`● ${"x".repeat(18)}`);
  for (const row of p.slice(1, -1)) expect(row).toBe(`  ${"x".repeat(18)}`);
  expect(p.join("").replace(/[● ]/g, "")).toBe("x".repeat(400));
  expect(p.length).toBe(23);
});

test("a long word after short words moves to its own row before it breaks", async () => {
  const { rows } = await run(`ab ${"y".repeat(30)} cd\n`, 20);
  const p = plains(rows);
  expect(p[0]).toBe("● ab");
  expect(p.join("").replace(/[● ab cd]/g, "")).toBe("y".repeat(30));
});

test("a reply of only spaces commits no row", async () => {
  const { rows, live } = await run("   \n   \n", 40);
  expect(rows).toEqual([]);
  expect(live).toEqual([]);
});

test("one blank row between blocks, and 3 blank source lines give one", async () => {
  const one = (await run("a\n\nb\n")).rows;
  expect(plains(one)).toEqual(["● a", "", "  b"]);
  expect(plains((await run("a\n\n\n\nb\n")).rows)).toEqual(["● a", "", "  b"]);
  expect(plains((await run("a\n   \n\t\nb\n")).rows)).toEqual(["● a", "", "  b"]);
});

test("no leading or trailing blank row and never two blank rows in a row", async () => {
  const { rows } = await run("\n\nintro\n\n\n- one\n- two\n\n\n```\ncode\n```\n\n\n", 30);
  const p = plains(rows);
  expect(p[0]).not.toBe("");
  expect(p.at(-1)).not.toBe("");
  for (let i = 1; i < p.length; i++) expect(p[i] === "" && p[i - 1] === "", `row ${i}`).toBe(false);
});

test("**bold** is SGR 1, *it* is SGR 3, `code` is SGR 38;5;63 and the markers are gone", async () => {
  const { rows } = await run("x **bold** y *it* z `code` w\n");
  expect(plains(rows)).toEqual(["● x bold y it z code w"]);
  expect(styleOf(rows, "bold")).toEqual(["1"]);
  expect(styleOf(rows, "it")).toEqual(["3"]);
  expect(styleOf(rows, "code")).toEqual(["38;5;63"]);
  expect(styleOf(rows, "x ")).toEqual([""]);
  expect(cellsOf(rows[0]!).end).toBe("");
});

test("no SGR 36 and no SGR 0 anywhere in styled output", async () => {
  const { rows } = await run("# Head\n\nuse `parse` and [docs](https://example.com/docs) and **b** *i*\n\n```\ncode\n```\n", 60);
  expect(codes(rows).filter((c) => !allowed.has(c))).toEqual([]);
  expect(codes(rows)).toContain("38;5;63");
});

test("[docs](https://example.com/docs) is blue underlined text then the dim ' (https://example.com/docs)'", async () => {
  const { rows } = await run("see [docs](https://example.com/docs) now\n", 80);
  expect(plains(rows)).toEqual(["● see docs (https://example.com/docs) now"]);
  expect(styleOf(rows, "docs")).toEqual(["4,38;5;63"]);
  expect(styleOf(rows, " (https://example.com/docs)")).toEqual(["2"]);
  expect(styleOf(rows, "see ")).toEqual([""]);
  expect(styleOf(rows, " now")).toEqual([""]);
  expect(cellsOf(rows[0]!).end).toBe("");
});

test("a link whose text equals its address shows the address once", async () => {
  const { rows } = await run("go [https://example.com](https://example.com) now\n", 80);
  const text = plains(rows).join("\n");
  expect(text.split("https://example.com").length).toBe(2);
  expect(styleOf(rows, "https://example.com")).toEqual(["4,38;5;63"]);
});

test("a heading is bold with no '#', on its own row, with a blank row above unless first", async () => {
  const first = (await run("# Title\n\ntext\n")).rows;
  expect(plains(first)).toEqual(["● Title", "", "  text"]);
  expect(styleOf(first, "Title")).toEqual(["1"]);
  const mid = (await run("intro\n\n## Sub\n\nafter\n")).rows;
  expect(plains(mid)).toEqual(["● intro", "", "  Sub", "", "  after"]);
  expect(styleOf(mid, "Sub")).toEqual(["1"]);
  const gap = (await run("intro\n### Deep\nafter\n")).rows;
  expect(plains(gap).slice(0, 3)).toEqual(["● intro", "", "  Deep"]);
  expect(styleOf(gap, "Deep")).toEqual(["1"]);
  expect(plains([...first, ...mid, ...gap]).some((r) => r.includes("#"))).toBe(false);
});

test("lists: '- ' then '◦ ' at 2 columns a level, ordered numbers kept", async () => {
  const flat = await run("intro\n\n- one\n- two\n  - nested\n    - deeper\n- three\n");
  expect(plains(flat.rows)).toEqual(["● intro", "", "  - one", "  - two", "    ◦ nested", "      ◦ deeper", "  - three"]);
  const ordered = await run("intro\n\n3. three\n4. four\n  - sub\n");
  expect(plains(ordered.rows)).toEqual(["● intro", "", "  3. three", "  4. four", "    ◦ sub"]);
});

test("a wrapped list row hangs under the item text", async () => {
  const top = await run("intro\n\n- aaa bbb ccc ddd eee fff\n  - ggg hhh iii jjj kkk lll\n1. mmm nnn ooo ppp qqq rrr\n", 16);
  const p = plains(top.rows);
  const at = (prefix: string) => p.findIndex((r) => r.startsWith(prefix));
  expect(p[at("  - aaa") + 1]).toMatch(/^ {4}\S/);
  expect(p[at("    ◦ ggg") + 1]).toMatch(/^ {6}\S/);
  expect(p[at("  1. mmm") + 1]).toMatch(/^ {5}\S/);
  for (const row of top.rows) expect(stringWidth(row)).toBeLessThanOrEqual(16);
});

test("a fence shows only code rows: dim '│ ' at the hang indent, unstyled code, no language tag", async () => {
  const { rows } = await run("intro\n\n```ts\nconst a = **1**;\n# not a heading `x`\n```\n\nafter\n", 40);
  const p = plains(rows);
  expect(p).toEqual(["● intro", "", "  │ const a = **1**;", "  │ # not a heading `x`", "", "  after"]);
  expect(p.some((r) => r.includes("```") || r.includes("ts"))).toBe(false);
  for (const row of rows.filter((r) => gutterRow.test(plain(r)))) {
    expect(styleOf([row], "│")).toEqual(["2"]);
    expect(styleOf([row], plain(row).slice(4))).toEqual([""]);
  }
});

test("a wrapped fence row repeats the gutter on every row and stays within the width", async () => {
  const { rows } = await run(`\`\`\`\n${"alpha beta gamma ".repeat(4)}\n\`\`\`\n`, 20);
  expect(rows.length).toBeGreaterThan(2);
  for (const row of rows) {
    expect(gutterRow.test(plain(row)), plain(row)).toBe(true);
    expect(stringWidth(row)).toBeLessThanOrEqual(20);
  }
  expect(plains(rows).map((r) => r.slice(4)).join("").replace(/\s/g, "")).toBe("alphabetagamma".repeat(4));
});

test("a fence left open at the end keeps the gutter, live and then committed", async () => {
  const { createMarkdown } = await import("../src-ts/tui/markdown");
  const md = createMarkdown();
  const out = md.push("intro\n\n```\nopen line\nlast bit", 40);
  expect(plains(out.commit).concat(plains(out.live))).toContain("  │ last bit");
  const end = md.end();
  expect(plains(end.commit)).toContain("  │ last bit");
  expect(end.live).toEqual([]);
});

test("a marker left open at the end of a line styles to the end of the line and shows no marker", async () => {
  const { rows } = await run("a **bold to the end\n");
  expect(plains(rows)).toEqual(["● a bold to the end"]);
  expect(styleOf(rows, "bold to the end")).toEqual(["1"]);
  expect(styleOf(rows, "a ")).toEqual([""]);
  const code = await run("see `half code\n");
  expect(plains(code.rows)).toEqual(["● see half code"]);
  expect(styleOf(code.rows, "half code")).toEqual(["38;5;63"]);
  const star = await run("2 * 3 = 6\n");
  expect(plains(star.rows)).toEqual(["● 2 * 3 = 6"]);
});

test("emphasis begun on the previous line drops the leading orphan closer", async () => {
  const { rows } = await run("**starts here\n** and ends\n");
  const p = plains(rows);
  expect(p.some((r) => r.includes("*"))).toBe(false);
  expect(p.join(" ")).toContain("starts here");
  expect(p.join(" ")).toContain("and ends");
  expect(styleOf(rows, "starts here")).toEqual(["1"]);
});

test("a '|' inside a paragraph line is plain text, not a table", async () => {
  const { rows } = await run("a | b | c\nnext\n");
  expect(plains(rows)).toEqual(["● a | b | c", "  next"]);
});

test("ESC and a lone CR in text show as '^[' and '^M', and nothing raw reaches the rows", async () => {
  const { rows } = await run("a\x1b[31mb\x1b[0m c\rd\n", 60);
  const p = plains(rows).join("\n");
  expect(p).toBe("● a^[[31mb^[[0m c^Md");
  expect(rows.join("")).not.toContain("\x1b[31m");
  expect(codes(rows)).toEqual([]);
});

test("CRLF line ends are line breaks, not '^M'", async () => {
  const { rows } = await run("one\r\ntwo\r\n", 40);
  expect(plains(rows)).toEqual(["● one", "  two"]);
});

test("a tab shows as two spaces and BEL as ^G", async () => {
  expect(plains((await run("a\tb\x07\n")).rows)).toEqual(["● a  b^G"]);
});

test("DL 9: a source line commits only after the next source line has begun", async () => {
  const { createMarkdown } = await import("../src-ts/tui/markdown");
  const md = createMarkdown();
  let out = md.push("one", 40);
  expect([plains(out.commit), plains(out.live)]).toEqual([[], ["● one"]]);
  out = md.push("\n", 40);
  expect([plains(out.commit), plains(out.live)]).toEqual([[], ["● one"]]);
  out = md.push("tw", 40);
  expect([plains(out.commit), plains(out.live)]).toEqual([["● one"], ["  tw"]]);
  out = md.push("o\nthree", 40);
  expect([plains(out.commit), plains(out.live)]).toEqual([["  two"], ["  three"]]);
  out = md.end();
  expect([plains(out.commit), plains(out.live)]).toEqual([["  three"], []]);
});

test("a committed row is never repeated and delivery by single characters gives the same rows as whole", async () => {
  const src = "# Plan\n\nuse `parse` now and **bold** text that wraps around the window edge\n\n- one\n  - two\n\n```\nlet x = 1\n```\n";
  const whole = await run(src, 24);
  const cuts = Array.from({ length: src.length - 1 }, (_, i) => i + 1);
  const bits = await run(src, 24, cuts);
  expect(plains(bits.rows)).toEqual(plains(whole.rows));
  expect(bits.rows).toEqual(whole.rows);
});

test("live rows are never wider than the window while text arrives", async () => {
  const src = "word ".repeat(40) + "\n" + "z".repeat(90) + "\n- item " + "q ".repeat(30) + "\n";
  const cuts = Array.from({ length: src.length - 1 }, (_, i) => i + 1);
  const { steps } = await run(src, 20, cuts);
  for (const s of steps) for (const row of [...s.commit, ...s.live]) expect(stringWidth(row)).toBeLessThanOrEqual(20);
});

test("a narrower window on the next delta wraps the live rows to the new width", async () => {
  const { createMarkdown } = await import("../src-ts/tui/markdown");
  const md = createMarkdown();
  md.push("alpha beta gamma delta epsilon zeta", 40);
  const out = md.push(" eta", 14);
  for (const row of [...out.commit, ...out.live]) expect(stringWidth(row)).toBeLessThanOrEqual(14);
  const all = [...out.commit, ...out.live, ...md.end().commit];
  expect(plains(all).join(" ").replace(/\s+/g, " ")).toContain("epsilon zeta eta");
});

const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const lexicon = ["alpha", "beta", "gamma", "delta", "omega", "tree", "lambda", "x", "mizero", "row"];

const decorate = (r: () => number, word: string, width: number, wide: boolean) => {
  const k = r();
  if (wide && k < 0.5) return k < 0.25 ? "字字字" + word : word + "😀😀";
  if (k < 0.08) return `**${word}**`;
  if (k < 0.16) return `*${word}*`;
  if (k < 0.24) return `\`${word}\``;
  if (k < 0.3) return `[${word}](https://e.com/${word})`;
  if (k < 0.36) return "q".repeat(width + Math.floor(r() * 30));
  if (k < 0.4) return "\x1b[31mred\x1b[0m";
  return word;
};

const pick = (r: () => number) => lexicon[Math.floor(r() * lexicon.length)]!;

const line = (r: () => number, width: number, wide: boolean, tail: boolean) => {
  const n = 3 + Math.floor(r() * 10);
  const parts = Array.from({ length: n }, () => decorate(r, pick(r), width, wide));
  if (tail && r() < 0.3) parts.push(`**${pick(r)}`);
  return parts.join(" ");
};

const make = (i: number, wide: boolean) => {
  const r = rng(1000 + i);
  const width = 20 + Math.floor(r() * 281);
  const blocks: string[] = [];
  const fences: string[] = [];
  const count = 2 + Math.floor(r() * 5);
  for (let b = 0; b < count; b++) {
    const k = r();
    if (k < 0.35) blocks.push(Array.from({ length: 1 + Math.floor(r() * 3) }, () => line(r, width, wide, true)).join("\n"));
    else if (k < 0.5) blocks.push(`${"#".repeat(1 + Math.floor(r() * 3))} ${pick(r)} ${pick(r)}`);
    else if (k < 0.75) {
      const ordered = r() < 0.4;
      const items = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, n) => `${r() < 0.3 && n > 0 ? "  " : ""}${ordered ? `${n + 1}. ` : "- "}${line(r, width, wide, false)}`);
      blocks.push(items.join("\n"));
    } else {
      const code = Array.from({ length: 1 + Math.floor(r() * 3) }, () => `${pick(r)} **raw** \`tick\` ${"w".repeat(Math.floor(r() * 40))}`);
      fences.push(code.join(""));
      blocks.push(["```", ...code, "```"].join("\n"));
    }
  }
  return { src: `${blocks.join("\n\n")}\n`, width, fences };
};

const cutsFor = (r: () => number, n: number) => Array.from({ length: 6 }, () => Math.floor(r() * n)).sort((a, b) => a - b);

test("gen-markers: 200 seeded replies show no raw '**', backtick or '|---|' outside code rows and no stray escape or SGR", async () => {
  for (let i = 0; i < 200; i++) {
    const { src, width } = make(i, false);
    const { rows } = await run(src, width, cutsFor(rng(i), src.length));
    for (const row of rows) {
      const p = plain(row);
      if (gutterRow.test(p)) continue;
      expect(/\*\*|`|\|---\|/.test(p), `case ${i} width ${width}: ${p}`).toBe(false);
    }
    expect(codes(rows).filter((c) => !allowed.has(c)), `case ${i}`).toEqual([]);
    expect(rows.join("").includes("\x1b[31m"), `case ${i}`).toBe(false);
  }
}, 60000);

test("gen-markers: code rows show the fence text as written", async () => {
  for (let i = 0; i < 200; i++) {
    const { src, width, fences } = make(i, false);
    if (!fences.length) continue;
    const { rows } = await run(src, width);
    const shown = plains(rows.filter((r) => gutterRow.test(plain(r))))
      .map((r) => r.slice(4))
      .join("")
      .replace(/\s/g, "");
    expect(shown, `case ${i}`).toBe(fences.join("").replace(/\s/g, ""));
  }
}, 60000);

test("gen-wrap: 200 seeded paragraphs have no row wider than the window and no word that fits is split", async () => {
  for (let i = 0; i < 200; i++) {
    const r = rng(5000 + i);
    const width = 20 + Math.floor(r() * 281);
    const words = Array.from({ length: 5 + Math.floor(r() * 40) }, () => (r() < 0.15 ? "k".repeat(width - 1 + Math.floor(r() * 20)) : pick(r) + (r() < 0.3 ? pick(r) : "")));
    const src = `${words.join(" ")}\n`;
    const { rows } = await run(src, width, cutsFor(r, src.length));
    for (const row of rows) expect(stringWidth(row), `case ${i} width ${width}`).toBeLessThanOrEqual(width);
    const tokens = plains(rows).flatMap((p) => p.split(/\s+/).filter((t) => t && t !== "●"));
    expect(tokens.join(""), `case ${i}`).toBe(words.join(""));
    const have = new Map<string, number>();
    for (const t of tokens) have.set(t, (have.get(t) ?? 0) + 1);
    for (const w of words.filter((w) => stringWidth(w) <= width - 2)) {
      expect(have.get(w) ?? 0, `case ${i} word ${w}`).toBeGreaterThan(0);
      have.set(w, have.get(w)! - 1);
    }
  }
}, 60000);

test("gen-width: 200 seeded replies with CJK and emoji keep every row, committed or live, within the window and lose no text", async () => {
  for (let i = 0; i < 200; i++) {
    const r = rng(9000 + i);
    const width = 20 + Math.floor(r() * 281);
    const { src } = make(i + 300, true);
    const { steps, rows } = await run(src, width, cutsFor(r, src.length));
    for (const s of steps) for (const row of [...s.commit, ...s.live]) expect(stringWidth(row), `case ${i} width ${width}: ${plain(row)}`).toBeLessThanOrEqual(width);
    const text = plains(rows).join("");
    for (const ch of ["字", "😀"]) if (src.includes(ch)) expect(text.split(ch).length - 1, `case ${i} ${ch}`).toBe(src.split(ch).length - 1);
  }
}, 60000);

const border = (l: string, m: string, r: string, widths: number[]) => `  ${l}${widths.map((w) => "─".repeat(w + 2)).join(m)}${r}`;
const cell = (text: string, w: number) => ` ${text.padEnd(w)} `;
const rowOf = (cells: string[], widths: number[]) => `  │${cells.map((c, i) => cell(c, widths[i]!)).join("│")}│`;
const tableRows = (p: string[]) => {
  const a = p.findIndex((r) => /^(?:● |  )┌/.test(r));
  const b = p.findIndex((r) => /^ {2}└/.test(r));
  return a >= 0 && b >= a ? p.slice(a, b + 1) : [];
};
const withMarker = (rows: string[]) => rows.map((r, i) => (i === 0 ? `● ${r.slice(2)}` : r));

test("a small table has box borders, a rule between every row, a centred bold header and left-aligned body at the hang indent", async () => {
  const src = "| Name | Qty |\n|---|---|\n| banana | 3 |\n| fig | 12 |\n";
  const { rows } = await run(`intro\n\n${src}`, 40);
  const w = [6, 3];
  expect(plains(rows)).toEqual([
    "● intro",
    "",
    border("┌", "┬", "┐", w),
    rowOf([" Name ", "Qty"], w),
    border("├", "┼", "┤", w),
    rowOf(["banana", "3"], w),
    border("├", "┼", "┤", w),
    rowOf(["fig", "12"], w),
    border("└", "┴", "┘", w),
  ]);
});

test("table style: dim borders, bold header text, plain body text, nothing left open", async () => {
  const { rows } = await run("intro\n\n| Name | Qty |\n|---|---|\n| banana | 3 |\n", 40);
  const t = rows.slice(2);
  expect(styleOf(t, "┌")).toEqual(["2"]);
  expect(styleOf(t, "─")).toEqual(["2"]);
  expect(styleOf([t[1]!], "│")).toEqual(["2"]);
  expect(styleOf(t, "Name")).toEqual(["1"]);
  expect(styleOf(t, "Qty")).toEqual(["1"]);
  expect(styleOf(t, "banana")).toEqual([""]);
  for (const row of t) expect(cellsOf(row).end).toBe("");
  expect(codes(rows).filter((c) => !allowed.has(c))).toEqual([]);
});

test("inline styles work inside table cells", async () => {
  const { rows } = await run("| h |\n|---|\n| **b** |\n| `c` |\n", 40);
  expect(plains(rows).some((r) => /^(● |  )┌/.test(r))).toBe(true);
  expect(styleOf(rows, "b")).toEqual(["1"]);
  expect(styleOf(rows, "c")).toEqual(["38;5;63"]);
  expect(plains(rows).join("")).not.toMatch(/\*\*|`/);
});

test("a one-column table", async () => {
  const { rows } = await run("intro\n\n| h |\n|---|\n| v |\n", 40);
  expect(plains(rows)).toEqual(["● intro", "", border("┌", "┬", "┐", [1]).replace("┬", ""), rowOf(["h"], [1]), border("├", "┼", "┤", [1]).replace("┼", ""), rowOf(["v"], [1]), border("└", "┴", "┘", [1]).replace("┴", "")]);
});

test("a table that is the whole reply commits only the table rows, at the hang indent", async () => {
  const { rows, live } = await run("| a | b |\n|---|---|\n| 1 | 2 |\n", 40);
  const w = [1, 1];
  expect(withMarker(plains(rows).map((r) => `  ${r.slice(2)}`))).toEqual(withMarker([border("┌", "┬", "┐", w), rowOf(["a", "b"], w), border("├", "┼", "┤", w), rowOf(["1", "2"], w), border("└", "┴", "┘", w)]));
  expect(plains(rows)[0]!.startsWith("● ") || plains(rows)[0]!.startsWith("  ")).toBe(true);
  expect(live).toEqual([]);
});

test("columns shrink widest-first, the body wraps in its cell, and the table fills the window exactly", async () => {
  const long = Array(10).fill("aaa").join(" ");
  const { rows } = await run(`intro\n\n| Alpha | Beta | Cee |\n|---|---|---|\n| ${long} | bbbbbbbb | ccccc |\n`, 40);
  const w = [15, 8, 5];
  expect(plains(rows).slice(2)).toEqual([
    border("┌", "┬", "┐", w),
    rowOf([cell("Alpha", 5).slice(1, -1).padStart(10).padEnd(15), "  Beta  ", " Cee "], w),
    border("├", "┼", "┤", w),
    rowOf(["aaa aaa aaa aaa", "bbbbbbbb", "ccccc"], w),
    rowOf(["aaa aaa aaa aaa", "", ""], w),
    rowOf(["aaa aaa", "", ""], w),
    border("└", "┴", "┘", w),
  ]);
  expect(Math.max(...plains(rows).slice(2).map((r) => stringWidth(r)))).toBe(40);
});

test("a wrapped cell keeps its row together between two rules and pads the other cells", async () => {
  const { rows } = await run("| Item | Memo |\n|---|---|\n| x | aaa bbb ccc ddd |\n", 21);
  const w = [4, 8];
  expect(withMarker(plains(rows).map((r) => `  ${r.slice(2)}`))).toEqual(withMarker([border("┌", "┬", "┐", w), rowOf(["Item", "  Memo  "], w), border("├", "┼", "┤", w), rowOf(["x", "aaa bbb"], w), rowOf(["", "ccc ddd"], w), border("└", "┴", "┘", w)]));
});

test("a 3-column table with a 200-character cell fits 100 and 40 columns, filling the window", async () => {
  const cellText = Array.from({ length: 40 }, (_, i) => `w${i}xyz`).join(" ").slice(0, 200);
  const present = Array.from({ length: 40 }, (_, i) => `w${i}xyz`).filter((w) => cellText.includes(`${w} `) || cellText.endsWith(w));
  const src = `| One | Two | Three |\n|---|---|---|\n| a | ${cellText} | c |\n| d | e | f |\n`;
  for (const width of [100, 40]) {
    const { rows } = await run(`intro\n\n${src}`, width);
    const t = tableRows(plains(rows));
    expect(t.length, `width ${width}`).toBeGreaterThan(6);
    expect(Math.max(...t.map((r) => stringWidth(r))), `width ${width}`).toBe(width);
    expect(new Set(t.map((r) => stringWidth(r))).size, `width ${width}`).toBe(1);
    expect(t.slice(1, -1).every((r) => /^ {2}[│├]/.test(r) && /[│┤]$/.test(r))).toBe(true);
    const body = t.filter((r) => r.startsWith("  │")).join(" ").replace(/[│\s]+/g, " ");
    for (const w of present) expect(body, `width ${width} word ${w}`).toContain(w);
  }
});

test("a column never shrinks below its longest word while the window allows it", async () => {
  const word = "supercalifragilistic";
  const a = `${word} and some more words in this cell`;
  const b = `other words here ${word.toUpperCase()} then more`;
  const { rows } = await run(`| A | B |\n|---|---|\n| ${a} | ${b} |\n`, 60);
  const t = tableRows(plains(rows));
  expect(t.length).toBeGreaterThan(5);
  const text = t.join("\n");
  expect(text).toContain(word);
  expect(text).toContain(word.toUpperCase());
  expect(new Set(t.map((r) => stringWidth(r))).size).toBe(1);
  expect(Math.max(...t.map((r) => stringWidth(r)))).toBeLessThanOrEqual(60);
});

test("when the window forces it a table still fits, with no crash and no row wider than the window", async () => {
  const { rows } = await run("| aaaaaaaaaa | bbbbbbbbbb | cccccccccc |\n|---|---|---|\n| dddddddddd | eeeeeeeeee | ffffffffff |\n", 20);
  const t = tableRows(plains(rows));
  expect(t.length).toBeGreaterThan(4);
  for (const r of rows) expect(stringWidth(r)).toBeLessThanOrEqual(20);
});

test("a table is separated from the blocks around it by exactly one blank row", async () => {
  const { rows } = await run("intro\n\n| a |\n|---|\n| 1 |\n\nafter\n", 40);
  const p = plains(rows);
  const w = [1];
  expect(p).toEqual(["● intro", "", border("┌", "", "┐", w), rowOf(["a"], w), border("├", "", "┤", w), rowOf(["1"], w), border("└", "", "┘", w), "", "  after"]);
});

test("DL 9: table lines stay live until the line after the table has begun, then the whole table commits once", async () => {
  const { createMarkdown } = await import("../src-ts/tui/markdown");
  const md = createMarkdown();
  const box = /[┌┬┐├┼┤└┴┘]/;
  const committed: string[][] = [];
  const feed = (d: string) => {
    const out = md.push(d, 40);
    committed.push(plains(out.commit));
    return out;
  };
  feed("intro\n\n");
  let out = feed("| a | b |\n");
  expect(plains(out.live).join("\n")).toContain("| a | b |");
  expect(plains(out.live).join("\n")).not.toMatch(box);
  out = feed("|---|---|\n");
  out = feed("| 1 | 2 |\n| 3 | ");
  expect(plains(out.live).join("\n")).toMatch(/┌/);
  expect(plains(out.live).join("\n")).toContain("1");
  expect(committed.flat().join("\n")).not.toMatch(box);
  out = feed("4 |\n");
  expect(committed.flat().join("\n")).not.toMatch(box);
  out = feed("af");
  const table = tableRows(committed.at(-1)!);
  expect(table.length).toBe(7);
  expect(committed.slice(0, -1).flat().join("\n")).not.toMatch(box);
  expect(plains(out.live)).toEqual(["", "  af"]);
  const end = md.end();
  expect(plains(end.commit).join("\n")).not.toMatch(box);
});

test("header lines before a delimiter row stay raw while live and commit as paragraph text when the table ends", async () => {
  const { createMarkdown } = await import("../src-ts/tui/markdown");
  const md = createMarkdown();
  const first = md.push("| a | b |\n| c | d |\n", 40);
  expect(first.commit).toEqual([]);
  expect(plains(first.live).join("\n")).toContain("| a | b |");
  const next = md.push("next", 40);
  expect(plains(next.commit)).toEqual(["● | a | b |", "  | c | d |"]);
  expect(plains(next.commit).join("")).not.toContain("|---");
  expect(plains(next.commit).join("")).not.toMatch(/[┌┬┐├┼┤└┴┘]/);
});

test("header lines before a delimiter row commit as paragraph text when end() is called first", async () => {
  const { rows, live } = await run("| a | b |\n", 40);
  expect(plains(rows)).toEqual(["● | a | b |"]);
  expect(live).toEqual([]);
});

test("inline markers in header-only lines are styled as paragraph text and leave no raw marker", async () => {
  const { rows } = await run("| **a** | `b` |\nnext\n", 40);
  expect(plains(rows)).toEqual(["● | a | b |", "  next"]);
  expect(styleOf(rows, "a")).toEqual(["1"]);
});

test("only lines starting with '|' are table lines: a table without leading pipes stays paragraphs", async () => {
  const { rows } = await run("a | b\n--|--\n1 | 2\n", 40);
  expect(plains(rows)).toEqual(["● a | b", "  --|--", "  1 | 2"]);
});

test("a table after a table is laid out on its own widths", async () => {
  const { rows } = await run("| a |\n|---|\n| 1 |\n\n| bbbb |\n|---|\n| 2 |\n", 40);
  const p = plains(rows);
  const tops = p.filter((r) => /┌/.test(r));
  expect(tops.length).toBe(2);
  expect(stringWidth(tops[0]!)).toBeLessThan(stringWidth(tops[1]!));
  expect(p.filter((r) => r === "").length).toBe(1);
});

test("the table fits the width of the push that ends it", async () => {
  const { createMarkdown } = await import("../src-ts/tui/markdown");
  const md = createMarkdown();
  const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
  const first = md.push(`| A | B |\n|---|---|\n| ${long} | ${long} |\n`, 100);
  expect(first.commit).toEqual([]);
  const next = md.push("after\n", 60);
  const t = tableRows(plains(next.commit));
  expect(t.length).toBeGreaterThan(5);
  expect(Math.max(...t.map((r) => stringWidth(r)))).toBe(60);
});

const cumulative = (chunks: string[]) => chunks.slice(0, -1).reduce<number[]>((acc, c) => [...acc, (acc.at(-1) ?? 0) + c.length], []);

test("an indented table split right after each indent gives the same rows as sent whole, with no '|---|'", async () => {
  const chunks = ["  | h1 | h2 |\n", "  ", "|---|---|\n", "  ", "| a | b |\n", "\nafter\n"];
  const src = chunks.join("");
  const whole = await run(src, 60);
  const split = await run(src, 60, cumulative(chunks));
  expect(plains(whole.rows).some((r) => /┌/.test(r))).toBe(true);
  expect(plains(split.rows).join("\n")).not.toContain("|---");
  expect(split.rows).toEqual(whole.rows);
  expect(split.live).toEqual([]);
});

test("gen-split-indent: 200 seeded indented tables cut right after their indents give the rows of the whole reply", async () => {
  for (let i = 0; i < 200; i++) {
    const r = rng(12000 + i);
    const width = 20 + Math.floor(r() * 281);
    const indent = " ".repeat(1 + Math.floor(r() * 3));
    const ncols = 1 + Math.floor(r() * 3);
    const rowOf = () => `${indent}| ${Array.from({ length: ncols }, () => `${pick(r)}${r() < 0.3 ? ` ${pick(r)}` : ""}`).join(" | ")} |\n`;
    const lines = [rowOf(), `${indent}|${Array(ncols).fill("---").join("|")}|\n`, ...Array.from({ length: 1 + Math.floor(r() * 3) }, rowOf)];
    const head = r() < 0.5 ? `${pick(r)} ${pick(r)}\n\n` : "";
    const src = `${head}${lines.join("")}\nafter\n`;
    const cuts: number[] = [];
    let at = head.length;
    for (const l of lines) {
      if (r() < 0.8) cuts.push(at + indent.length);
      if (r() < 0.3) cuts.push(at + Math.floor(r() * l.length));
      at += l.length;
    }
    cuts.sort((a, b) => a - b);
    const whole = await run(src, width);
    const split = await run(src, width, cuts);
    expect(split.live, `case ${i}`).toEqual([]);
    expect(split.rows, `case ${i} width ${width} indent ${indent.length} cuts ${cuts}`).toEqual(whole.rows);
    expect(plains(split.rows).filter((row) => !gutterRow.test(row)).join("\n"), `case ${i}`).not.toContain("|---");
  }
}, 60000);

test("escapeControls keeps its job: tab to two spaces, control bytes as carets", async () => {
  const { escapeControls } = await import("../src-ts/tui/markdown");
  expect(escapeControls("a\tb")).toBe("a  b");
  expect(escapeControls("\x1b[31mred\x1b[0m")).toBe("^[[31mred^[[0m");
  expect(escapeControls("\x07\r")).toBe("^G^M");
});

const flat = (rows: string[]) => plains(rows).join("").replace(/●/g, "").replace(/\s+/g, "");

test("a marker opened mid-line and closed at the next line's start or middle leaves no raw marker and no extra marker", async () => {
  for (const [src, text] of [
    ["this is *italic\nstill* and more\n", "thisisitalicstillandmore"],
    ["**Note: this spans\ntwo lines** and more\n", "Note:thisspanstwolinesandmore"],
  ] as const) {
    const { rows } = await run(src, 40);
    expect(plains(rows).join("\n"), src).not.toContain("*");
    expect(flat(rows), src).toBe(text);
  }
});

test("the marker pass keeps the reply's own text: a glob, a spaced '**', escaped stars and a bullet with 'a*b'", async () => {
  for (const [src, text] of [
    ["use glob src/*.ts here\n", "useglobsrc/*.tshere"],
    ["x ** 2 is square\n", "x**2issquare"],
    ["a \\*not\\* b\n", "a*not*b"],
    ["* a*b\n", "-a*b"],
  ] as const) {
    const { rows } = await run(src, 40);
    expect(flat(rows), src).toBe(text);
  }
});

test("gen-literal: 200 seeded replies of lone stars, globs, escaped stars, intraword stars, bullets and cross-line closers keep their text and show no marker that closed", async () => {
  for (let i = 0; i < 200; i++) {
    const r = rng(20000 + i);
    const width = 20 + Math.floor(r() * 281);
    const w = () => pick(r);
    const paragraphs: string[] = [];
    const wanted: string[] = [];
    const closed: boolean[] = [];
    for (let b = 0; b < 2 + Math.floor(r() * 5); b++) {
      const [a, c, d, e, f] = [w(), w(), w(), w(), w()];
      const k = Math.floor(r() * 8);
      if (k === 0) (paragraphs.push(`${a} * ${c} ** ${d}`), wanted.push(`${a}*${c}**${d}`), closed.push(false));
      else if (k === 1) (paragraphs.push(`use ${a} src/*.${c} ${d}`), wanted.push(`use${a}src/*.${c}${d}`), closed.push(false));
      else if (k === 2) (paragraphs.push(`${a} \\*${c}\\* ${d}`), wanted.push(`${a}*${c}*${d}`), closed.push(false));
      else if (k === 3) (paragraphs.push(`${a} ${c}*${d} ${e}`), wanted.push(`${a}${c}*${d}${e}`), closed.push(false));
      else if (k === 4) (paragraphs.push(`${a} *${c} ${d}\n${e} ${f}* ${a}`), wanted.push(`${a}${c}${d}${e}${f}${a}`), closed.push(true));
      else if (k === 5) (paragraphs.push(`${a} **${c} ${d}\n${e} ${f}** ${a}`), wanted.push(`${a}${c}${d}${e}${f}${a}`), closed.push(true));
      else if (k === 6) (paragraphs.push(`* ${a}*${c}`), wanted.push(`-${a}*${c}`), closed.push(false));
      else (paragraphs.push(`${a} *${c}\n${d}* ${e}`), wanted.push(`${a}${c}${d}${e}`), closed.push(true));
    }
    const src = `${paragraphs.join("\n\n")}\n`;
    const { rows } = await run(src, width, cutsFor(r, src.length));
    expect(flat(rows), `case ${i} width ${width}: ${JSON.stringify(src)}`).toBe(wanted.join(""));
  }
}, 60000);

test("a wrapped table cell keeps its style inside the cell: borders stay dim, no colour or bold leaks into other cells", async () => {
  const { rows } = await run("| a | b |\n|---|---|\n| `alpha beta gamma delta` | plain text here |\n", 30);
  const body = rows.filter((row) => /alpha|beta|gamma|delta|plain|text|here/.test(plain(row)));
  expect(body.length).toBeGreaterThan(1);
  for (const row of rows.filter((r) => /[│┌├└]/.test(plain(r)))) {
    const { cells, end } = cellsOf(row);
    expect(end, plain(row)).toBe("");
    for (const c of cells) if (/[│─┌┬┐├┼┤└┴┘]/.test(c.ch)) expect(c.on, `${plain(row)} border ${c.ch}`).toBe("2");
  }
  for (const word of ["alpha", "beta", "gamma", "delta"]) expect(styleOf(rows, word), word).toEqual(["38;5;63"]);
  for (const word of ["plain", "text", "here"]) expect(styleOf(rows, word), word).toEqual([""]);
});

test("bold body text in a wrapped table cell stays bold on every wrapped row", async () => {
  const { rows } = await run("| a | b |\n|---|---|\n| **alpha beta gamma delta** | plain text here |\n", 30);
  for (const word of ["alpha", "beta", "gamma", "delta"]) expect(styleOf(rows, word), word).toEqual(["1"]);
  for (const word of ["plain", "text", "here"]) expect(styleOf(rows, word), word).toEqual([""]);
});

test("fence code wraps at word boundaries at width 30 and every row keeps the gutter", async () => {
  const code = "const message = 'hello wonderful world of code';";
  const { rows } = await run(`\`\`\`\n${code}\n\`\`\`\n`, 30);
  const p = plains(rows).filter((r) => gutterRow.test(r));
  expect(p.length).toBeGreaterThan(1);
  for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(30);
  for (const word of code.split(" ")) expect(p.some((r) => r.slice(4).split(" ").includes(word)), word).toBe(true);
  expect(p.map((r) => r.slice(4)).join(" ").replace(/\s+/g, " ").trim()).toBe(code);
});

test("a reply opening with a fence has the first row '● │ code' and the later block hangs at column 2", async () => {
  const { rows } = await run("```ts\nlet a = 1\n```\nthen text\n", 40);
  expect(plains(rows)).toEqual(["● │ let a = 1", "", "  then text"]);
});

test("a reply of only code has '●' on its first row", async () => {
  const { rows } = await run("```\nlet a = 1\nlet b = 2\n```\n", 40);
  expect(plains(rows)).toEqual(["● │ let a = 1", "  │ let b = 2"]);
});

const visible = (tokens: Token[]): string =>
  tokens
    .map((t) => {
      if (t.type === "escape" || t.type === "codespan") return (t as { text: string }).text;
      const inner = (t as { tokens?: Token[] }).tokens;
      if (inner) return visible(inner);
      return (t as { text?: string }).text ?? t.raw;
    })
    .join("");
const oracle = (src: string) => visible(new Lexer().lex(src)).replace(/\s+/g, "");

test("a marker that spans two lines resolves with no raw marker, whatever sits next to it", async () => {
  for (const src of ["这是**重要的\n内容**结束\n", "中文*强调\n文本*结束\n", "***x\ny*** end\n", '*"quoted\nend"* x\n', "foo**bar\nbaz** qux\n"]) {
    const { rows } = await run(src, 40);
    expect(plains(rows).join("\n"), src).not.toContain("*");
    expect(flat(rows), src).toBe(oracle(src));
  }
});

test("gen-cross: 300 seeded markers across one or two line breaks, or left open with a line after, with CJK, punctuation and 3-star neighbours show the text marked itself renders and move no marker", async () => {
  let used = 0;
  for (let i = 0; i < 5000 && used < 300; i++) {
    const r = rng(30000 + i);
    const stars = "*".repeat(1 + Math.floor(r() * 3));
    const before = ["", " ", "字", "(", '"'][Math.floor(r() * 5)]!;
    const open = ["x", "字", '"', "(", ".", "-", "$", "#", "@"][Math.floor(r() * 9)]!;
    const close = ["y", "字", '"', ")"][Math.floor(r() * 4)]!;
    const after = ["", " ", "字", ".", ")"][Math.floor(r() * 5)]!;
    const cjk = r() < 0.4;
    const shape = Math.floor(r() * 3);
    const w = () => (cjk ? "文本" : pick(r));
    const first = `${w()}${before}${stars}${open}${w()}`;
    const middle = shape === 1 ? `${w()} ${w()}\n` : "";
    const last = shape === 2 ? `${w()} ${w()}` : `${w()}${close}${stars}${after}${w()}`;
    const src = `${first}\n${middle}${last}\n`;
    const want = oracle(src);
    const width = 20 + Math.floor(r() * 281);
    if (shape === 2) {
      used++;
      const { rows } = await run(src, width, cutsFor(r, src.length));
      const alone = flat((await run(`${first}\n`, width)).rows);
      expect(flat(rows), `case ${i} width ${width}: ${JSON.stringify(src)}`).toBe(alone + last.replace(/\s/g, ""));
      continue;
    }
    if (want.includes("*") || (stars === "*" && ".-$#@".includes(open)) || /[A-Za-z0-9]\*[A-Za-z0-9]/.test(first.replace(/\*\*+/g, ""))) continue;
    used++;
    const { rows } = await run(src, width, cutsFor(r, src.length));
    expect(flat(rows), `case ${i} width ${width}: ${JSON.stringify(src)}`).toBe(want);
  }
  expect(used).toBe(300);
}, 60000);

test("a carried marker never crosses a block boundary: the user's '*' survives in the next block", async () => {
  const rowOf = async (src: string, row: string) => expect(plains((await run(src, 40)).rows), src).toContain(row);
  await rowOf("Use *args\n\nthen the kwargs* rule\n", "  then the kwargs* rule");
  await rowOf("# Head *x\nfoo* bar\n", "  foo* bar");
  await rowOf("*open\n```\ncode*\n```\ntext* here\n", "  text* here");
  await rowOf("*open\n```\ncode*\n```\ntext* here\n", "  │ code*");
});

test("a '*' with punctuation after it keeps the line as written and gains no closer", async () => {
  for (const src of ["Terms apply*. See below\n", "Prices may vary*, see notes\n", "footnote*: text\n"]) {
    const { rows } = await run(src, 40);
    expect(flat(rows), src).toBe(src.replace(/\s+/g, ""));
  }
});

test("a '*' between brackets or quotes is kept", async () => {
  for (const src of ["the star (*) means any\n", 'glob "*" matches\n']) {
    const { rows } = await run(src, 40);
    expect(flat(rows), src).toBe(src.replace(/\s+/g, ""));
  }
});

test("an opener right before a code span or link, closed on the next line, leaves no raw marker", async () => {
  for (const [src, text] of [
    ["**`npm`\ninstall** it\n", "npminstallit"],
    ["*`x`\ny* z\n", "xyz"],
    ["**[a](http://x) b\nc** d\n", "a(http://x)bcd"],
  ] as const) {
    const { rows } = await run(src, 40);
    expect(plains(rows).join("\n"), src).not.toContain("*");
    expect(flat(rows), src).toBe(text);
  }
  expect(styleOf((await run("**`npm`\ninstall** it\n", 40)).rows, "install")).toEqual(["1"]);
});

test("a backtick at the end of a line opens a code span closed on the next line", async () => {
  const src = "end with `\ncode` here\n";
  const { rows } = await run(src, 40);
  expect(plains(rows).join("\n")).not.toContain("`");
  expect(flat(rows)).toBe(oracle(src));
  expect(styleOf(rows, "code")).toEqual(["38;5;63"]);
  const star = await run("`a *b\nc` d\n", 40);
  expect(flat(star.rows)).toBe(oracle("`a *b\nc` d\n"));
  expect(styleOf(star.rows, "a *b")).toEqual(["38;5;63"]);
});

test("U+2E3A in the reply's text is shown", async () => {
  const { rows } = await run("a ⸺ b dash\n", 40);
  expect(plains(rows)).toEqual(["● a ⸺ b dash"]);
  expect(flat((await run("*a ⸺\nb ⸺ c* d\n", 40)).rows)).toBe("a⸺b⸺cd");
});

test("'2*3 = 6' keeps its '*' whether or not another line follows", async () => {
  expect(plains((await run("2*3 = 6\nmore text\n", 40)).rows)).toEqual(["● 2*3 = 6", "  more text"]);
  expect(plains((await run("2*3 = 6\n", 40)).rows)).toEqual(["● 2*3 = 6"]);
});

test("gen-kept: 300 seeded paragraphs whose '*' marked keeps literal on the whole paragraph show every one and add none", async () => {
  const pieces = [" * ", "2*3", "(*)", '"*"', "apply*.", "vary*,", "src/*.ts", "x ** 2", "\\*x\\*", "end*", "**", "note*:", "[*]", "* *", "a*b", "char*p", " *.ts ", " **/*.ts ", "/* c */", " *= ", " *-1 "];
  let used = 0;
  for (let i = 0; i < 5000 && used < 300; i++) {
    const r = rng(40000 + i);
    const lines = Array.from({ length: 1 + Math.floor(r() * 3) }, () =>
      Array.from({ length: 1 + Math.floor(r() * 3) }, () => `${pick(r)} ${pieces[Math.floor(r() * pieces.length)]!} ${pick(r)}`).join(" "),
    );
    const src = `${pick(r)} ${lines.join("\n")}\n`;
    const want = oracle(src);
    if (want.split("*").length !== src.replace(/\\\*/g, "*").split("*").length) continue;
    used++;
    const width = 20 + Math.floor(r() * 281);
    const { rows } = await run(src, width, cutsFor(r, src.length));
    expect(flat(rows), `case ${i} width ${width}: ${JSON.stringify(src)}`).toBe(want);
  }
  expect(used).toBe(300);
}, 60000);

test("an opener followed by punctuation and closed on the next line leaves no raw marker", async () => {
  for (const src of ["Set **.env\nfile** first\n", "Pass **--force\nflag** now\n", "Fix **#12\nissue** today\n", "Ping **@bob\nnow** ok\n"]) {
    const { rows } = await run(src, 40);
    expect(plains(rows).join("\n"), src).not.toContain("*");
    expect(flat(rows), src).toBe(oracle(src));
  }
});

test("a '*' inside a word stays as written whether or not another line follows", async () => {
  expect(plains((await run("glob a*b and\nnext line\n", 40)).rows)).toEqual(["● glob a*b and", "  next line"]);
  expect(plains((await run("Use char*buf for the\nbuffer here\n", 40)).rows)).toEqual(["● Use char*buf for the", "  buffer here"]);
  expect(flat((await run("lambda*xomega\nlambda字*.delta\n", 40)).rows)).toBe("lambda*xomegalambda字*.delta");
});

test("a lone '*' before punctuation in globs, operators and comments stays as written", async () => {
  for (const src of ["match *.ts files\n", "run on **/*.ts files\n", "/* comment */ here\n", "/* comment\nmore */ here\n", "glob (*.ts) here\n", "x = *-1 here\n", "use x *= 2\n"]) {
    const { rows } = await run(src, 40);
    expect(flat(rows), src).toBe(src.replace(/\s+/g, ""));
  }
  expect(flat((await run("Price *$5\nonly* ok\n", 40)).rows)).toBe("Price*$5only*ok");
});

test("a marker left open at a line end is never shown at the start of the next line, and a 3-line span matches marked", async () => {
  expect(plains((await run("Use *args here\nand more text\n", 40)).rows)[1]).toBe("  and more text");
  expect(flat((await run("*open\nmid\nclose* end\n", 40)).rows)).toBe(oracle("*open\nmid\nclose* end\n"));
  for (const [src, row] of [
    ["int *p = &x;\nint *q;\n", "  int q;"],
    ["def f(*args,\n**kwargs):\n", "  kwargs):"],
    ["This *is\nan *em* here\n", "  an em here"],
    ["a *b\n.c\n", "  .c"],
    ["a *b\n123\n", "  123"],
    ["f(*a, **b)\nnext line\n", "  next line"],
    ["Use *args and **kwargs\nin your call\n", "  in your call"],
    ["def f(*args, **kw):\n    pass\n", "  pass"],
    ["a *b **c\nd* e\n", "  d e"],
  ] as const) {
    expect(plains((await run(src, 40)).rows)[1], src).toBe(row);
  }
  expect(flat((await run("a *b\nc **d\ne** f* g\n", 40)).rows)).toBe(oracle("a *b\nc **d\ne** f* g\n"));
  for (const [src, rows] of [
    ["a *b\nc *d\ne* f\n", ["● a b", "  c d", "  e f"]],
    ["*open\n*mid\nclose* end\n", ["● open", "  mid", "  close end"]],
    ["a **b\n*c\nd** e\n", ["● a b", "  c", "  d e"]],
  ] as const) {
    expect(plains((await run(src, 40)).rows), src).toEqual(rows);
  }
});

test("a carried marker next to a code span or before the user's own lone '*' leaves row 2 as the user wrote it, markers removed only", async () => {
  for (const [src, row] of [
    ["**Run `npm\ninstall` now\n", "  install now"],
    ["Call *f with `x\ny` now\n", "  y now"],
    ["Use **bold and `code\nmore text\n", "  more text"],
    ["a ***b `c\nd` e\n", "  d e"],
    ["**Note\nmatch *.ts files\n", "  match *.ts files"],
    ["*Tip\nglob *.md here\n", "  glob *.md here"],
    ["Bold *start\nglob **/*.ts\n", "  glob **/*.ts"],
    ["Use *args\nx = a *.5\n", "  x = a *.5"],
    ["**Note\nrun a *\n", "  run a *"],
    ["a `b\n*c*\n", "  c"],
  ] as const) {
    expect(plains((await run(src, 60)).rows)[1], src).toBe(row);
  }
});

const inOrder = (shown: string, source: string) => {
  let at = 0;
  for (const ch of shown) {
    at = source.indexOf(ch, at) + 1;
    if (!at) return false;
  }
  return true;
};

test("gen-order: 400 seeded paragraphs, with or without a marker carried over a line break and with marker-only lines, show each row as its source line with characters only removed, in order", async () => {
  const lone = [" * ", " *.ts ", " **/*.ts ", " `x` ", " ` ", " *a* ", " **b** ", " a *b ", " *", " `c ", "****b** ", "*****a* ", " ***x ", " www.x.com ", " a@b.co "];
  for (let i = 0; i < 400; i++) {
    const r = rng(50000 + i);
    const open = ["", "*", "**", "***", "`", "*`", "**`"][Math.floor(r() * 7)]!;
    const piece = () => lone[Math.floor(r() * lone.length)]!;
    const lines = [
      `${pick(r)} ${open}${pick(r)}${piece()}${pick(r)}`,
      ...Array.from({ length: 1 + Math.floor(r() * 2) }, () =>
        r() < 0.25 ? ["**`", "*`", "****`", "`"][Math.floor(r() * 4)]! : `${pick(r)}${piece()}${pick(r)}${piece()}${pick(r)}`,
      ),
    ];
    const src = `${lines.join("\n")}\n`;
    const { rows } = await run(src, 300, cutsFor(r, src.length));
    const shown = plains(rows).map((row) => row.slice(2));
    const own = shown.map((row) => row.replace(/ \((?:https?:\/\/|mailto:)[^\s)]*\)/g, ""));
    let k = 0;
    for (const line of lines) {
      if (k < own.length && inOrder(own[k]!, line)) k++;
      else expect(line, `case ${i}: ${JSON.stringify(src)} -> ${JSON.stringify(shown)}`).toBe("`");
    }
    expect(k, `case ${i}: ${JSON.stringify(src)} -> ${JSON.stringify(shown)}`).toBe(own.length);
  }
}, 60000);

test("a line with nothing carried keeps the user's stars in place, and a line of only markers stays visible", async () => {
  for (const [src, rows] of [
    ["a****beta** text\n", ["● a****beta** text"]],
    ["word*****a* rest\n", ["● word*****a* rest"]],
    ["***x [y *z](http://u)\n", ["● ***x y *z (http://u)"]],
    ["**Note** ***[a *b](http://u)\n", ["● Note ***a *b (http://u)"]],
    ["./ . ~ 中文beta****b** .ts\n", ["● ./ . ~ 中文beta****b** .ts"]],
    ["**`\nnext line\n", ["● **", "  next line"]],
    ["*`\n", ["● *"]],
    ["1. ****`\n", ["● 1. ****"]],
    ["a *b\n****`\n", ["● a b", "  ****"]],
    ["a **b\n**\n", ["● a b"]],
  ] as const) {
    expect(plains((await run(src, 60)).rows), src).toEqual(rows);
  }
});

test("a www or email autolink keeps the closing pass, and a lone backtick that closes a carried code span leaves no row", async () => {
  for (const [src, rows] of [
    ["Visit www.x.com for **details\n", ["● Visit www.x.com (http://www.x.com) for details"]],
    ["**Note: visit www.x.com\nfor more** info\n", ["● Note: visit www.x.com (http://www.x.com)", "  for more info"]],
    ["Email a@b.co for *help\nnow* ok\n", ["● Email a@b.co (mailto:a@b.co) for help", "  now ok"]],
    ["a **b\nsee www.x.com now** ok\n", ["● a b", "  see www.x.com (http://www.x.com) now ok"]],
    ["a `b\n`\n", ["● a b"]],
  ] as const) {
    expect(plains((await run(src, 80)).rows), src).toEqual(rows);
  }
  const { createMarkdown } = await import("../src-ts/tui/markdown");
  expect(plains(createMarkdown().push("see a@b.co and `cod", 80).live)).toEqual(["● see a@b.co (mailto:a@b.co) and cod"]);
});

test("inline code and link text are 256-colour blue (SGR 38;5;63) and no SGR 34 or 94 appears anywhere", async () => {
  const { rows } = await run("Use `code` and [docs](https://example.com/docs) and `more`.\n", 60);
  expect(styleOf(rows, "code")).toEqual(["38;5;63"]);
  expect(styleOf(rows, "more")).toEqual(["38;5;63"]);
  expect(styleOf(rows, "docs")).toEqual(["4,38;5;63"]);
  expect(rows.join("")).toContain("\x1b[38;5;63m");
  expect(rows.join("")).not.toContain("\x1b[34m");
  expect(rows.join("")).not.toContain("\x1b[94m");
  expect(codes(rows)).not.toContain("34");
  expect(codes(rows)).not.toContain("94");
});

test("every character of a link's text is colour 63 and underlined, also after an inner code span closes its colour", async () => {
  const { rows } = await run("see [a `b` c](https://e.co) now\n", 80);
  const { cells } = cellsOf(rows.find((row) => plain(row).includes("a b c"))!);
  const at = cells.map((x) => x.ch).join("").indexOf("a b c");
  expect(at).toBeGreaterThan(0);
  for (let k = 0; k < 5; k++) {
    expect(cells[at + k]!.on, `char ${k}`).toContain("38;5;63");
    expect(cells[at + k]!.on, `char ${k}`).toContain("4");
  }
  expect(cells[at + 4]!.on).toBe("4,38;5;63");
});
