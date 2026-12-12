import stringWidth from "string-width";
import { expect, test } from "vitest";

process.env.FORCE_COLOR = "1";
delete process.env.NO_COLOR;

type Out = { commit: string[]; live: string[] };

const run = async (src: string, width = 40, cuts: number[] = []) => {
  const { createMarkdown } = await import("../src/tui/markdown");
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
const gutterRow = /^ {2}│ /;

const cellsOf = (row: string) => {
  const on = new Set<number>();
  const out: { ch: string; on: string }[] = [];
  for (const part of row.split(/(\x1b\[[\d;]*m)/)) {
    const m = part.match(/^\x1b\[([\d;]*)m$/);
    if (!m) {
      for (const ch of part) out.push({ ch, on: [...on].sort((a, b) => a - b).join(",") });
      continue;
    }
    for (const code of (m[1] || "0").split(";").map(Number)) {
      if (code === 0) on.clear();
      else if (code === 22) (on.delete(1), on.delete(2));
      else if (code === 23) on.delete(3);
      else if (code === 24) on.delete(4);
      else if (code === 39) [...on].filter((c) => (c >= 30 && c <= 37) || (c >= 90 && c <= 97)).forEach((c) => on.delete(c));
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

const codes = (rows: string[]) => [...rows.join("").matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => (m[1] || "0").split(";"));
const allowed = new Set(["1", "2", "3", "4", "22", "23", "24", "34", "39"]);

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

test("**bold** is SGR 1, *it* is SGR 3, `code` is SGR 34 and the markers are gone", async () => {
  const { rows } = await run("x **bold** y *it* z `code` w\n");
  expect(plains(rows)).toEqual(["● x bold y it z code w"]);
  expect(styleOf(rows, "bold")).toEqual(["1"]);
  expect(styleOf(rows, "it")).toEqual(["3"]);
  expect(styleOf(rows, "code")).toEqual(["34"]);
  expect(styleOf(rows, "x ")).toEqual([""]);
  expect(cellsOf(rows[0]!).end).toBe("");
});

test("no SGR 36 and no SGR 0 anywhere in styled output", async () => {
  const { rows } = await run("# Head\n\nuse `parse` and [docs](https://example.com/docs) and **b** *i*\n\n```\ncode\n```\n", 60);
  expect(codes(rows).filter((c) => !allowed.has(c))).toEqual([]);
  expect(codes(rows)).toContain("34");
});

test("[docs](https://example.com/docs) is blue underlined text then the dim ' (https://example.com/docs)'", async () => {
  const { rows } = await run("see [docs](https://example.com/docs) now\n", 80);
  expect(plains(rows)).toEqual(["● see docs (https://example.com/docs) now"]);
  expect(styleOf(rows, "docs")).toEqual(["4,34"]);
  expect(styleOf(rows, " (https://example.com/docs)")).toEqual(["2"]);
  expect(styleOf(rows, "see ")).toEqual([""]);
  expect(styleOf(rows, " now")).toEqual([""]);
  expect(cellsOf(rows[0]!).end).toBe("");
});

test("a link whose text equals its address shows the address once", async () => {
  const { rows } = await run("go [https://example.com](https://example.com) now\n", 80);
  const text = plains(rows).join("\n");
  expect(text.split("https://example.com").length).toBe(2);
  expect(styleOf(rows, "https://example.com")).toEqual(["4,34"]);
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
  const { createMarkdown } = await import("../src/tui/markdown");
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
  expect(styleOf(code.rows, "half code")).toEqual(["34"]);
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
  const { createMarkdown } = await import("../src/tui/markdown");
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
  const { createMarkdown } = await import("../src/tui/markdown");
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

test("escapeControls keeps its job: tab to two spaces, control bytes as carets", async () => {
  const { escapeControls } = await import("../src/tui/markdown");
  expect(escapeControls("a\tb")).toBe("a  b");
  expect(escapeControls("\x1b[31mred\x1b[0m")).toBe("^[[31mred^[[0m");
  expect(escapeControls("\x07\r")).toBe("^G^M");
});
