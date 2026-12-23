import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import { isForeground, label, tokens } from "./sgr";
import { createHarness } from "./harness";
import { drive } from "./pty";
import { removeCodeColourText } from "./golden/normalise";

type H = Awaited<ReturnType<typeof createHarness>>;
type Cell = { t: string; s: string };

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "blocks");
const cols = 100;
const rowsN = 46;
const longWord = "Z".repeat(150);
const code = `let total = ${Array.from({ length: 14 }, (_, i) => `n${String(i).padStart(2, "0")}xx`).join(" + ")};`;
const cellText = Array.from({ length: 40 }, (_, i) => `cw${i}`).join(" ").slice(0, 200);
const cjk = "漢字かな交じり文".repeat(10);
const reply = [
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
  code,
  "```",
  "",
  "| Name | Role | Notes |",
  "|---|---|---|",
  `| ada | dev | ${cellText} |`,
  "",
  `Long word: ${longWord} end.`,
  "",
  cjk,
  "",
  "a **bold to the end",
  "",
].join("\n");

let h: H;
let out = "";

beforeAll(async () => {
  h = await createHarness([{ text: reply, usage: { prompt_tokens: 100, completion_tokens: 5 } }]);
  const r = await drive(h, {
    bin: "env",
    args: ["TERM=xterm-256color", process.env.MIZERO_BIN!],
    cols,
    rows: rowsN,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }, { until: "bold to the end", after: 800 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }],
  });
  out = r.stdout;
}, 60000);

afterAll(async () => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  if (dir) {
    mkdirSync(base, { recursive: true });
    for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, f));
  }
  await h?.cleanup(base);
}, 30000);

const styled = (bytes: string) => {
  const buf: Cell[][] = [[]];
  let top = 0;
  let y = 0;
  let x = 0;
  let on = new Set<number>();
  const down = () => {
    y++;
    buf[y] ??= [];
    if (y - top >= rowsN) top++;
  };
  const sgr = (params: string) => {
    for (const code of tokens(params)) {
      if (code === 0) on = new Set();
      else if (code === 22) (on.delete(1), on.delete(2));
      else if (code === 23) on.delete(3);
      else if (code === 24) on.delete(4);
      else if (code === 39) on = new Set([...on].filter((c) => !isForeground(c)));
      else if (code === 49) on = new Set([...on].filter((c) => !((c >= 40 && c <= 47) || (c >= 100 && c <= 107))));
      else on.add(code);
    }
  };
  for (const [t, params = "", cmd] of bytes.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])|[\s\S]/gu)) {
    const n = Number(params) || 1;
    if (cmd && !["m", "h", "l"].includes(cmd)) x = Math.min(x, cols - 1);
    if (cmd === "m" && !params.startsWith(">")) sgr(params);
    else if (cmd === "A") y = Math.max(top, y - n);
    else if (cmd === "B") for (let i = 0; i < n && y < top + rowsN - 1; i++) down();
    else if (cmd === "C") x = Math.min(cols - 1, x + n);
    else if (cmd === "D") x = Math.max(0, x - n);
    else if (cmd === "G") x = Math.min(cols - 1, n - 1);
    else if (cmd === "K") buf[y]!.length = params === "2" ? 0 : Math.min(x, buf[y]!.length);
    else if (cmd === "J") {
      buf[y]!.length = Math.min(x, buf[y]!.length);
      buf.length = y + 1;
    } else if (cmd === "L") {
      for (let i = 0; i < n; i++) buf.splice(y, 0, []);
      if (buf.length > top + rowsN) buf.length = top + rowsN;
    } else if (cmd === "M") {
      buf.splice(y, n);
      buf[y] ??= [];
    } else if (cmd) continue;
    else if (t === "\r") x = 0;
    else if (t === "\n") down();
    else if (t === "\b") x = Math.max(0, x - 1);
    else {
      const w = stringWidth(t);
      if (!w) continue;
      if (x + w > cols) {
        x = 0;
        down();
      }
      buf[y]![x] = { t, s: label(on) };
      if (w === 2) buf[y]![x + 1] = { t: "", s: "" };
      x += w;
    }
  }
  return buf.map((row) => Array.from(row, (c) => c ?? { t: " ", s: "" }));
};

const text = (row: Cell[]) => row.map((c) => c.t).join("").trimEnd();
const rule = (l: string) => /^─+$/.test(l);

const view = () => {
  const cells = styled(removeCodeColourText(out, reply));
  const lines = cells.map(text);
  const go = lines.indexOf("❯ go");
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end--;
  const stripAt = lines.findLastIndex((l, i) => i < end && rule(l) && lines.slice(i + 1, end).filter(rule).length === 1);
  const first = lines.findIndex((l, i) => i > go && l.startsWith("● "));
  return { cells, lines, go, first, body: lines.slice(first, stripAt >= 0 ? stripAt : end), bodyCells: cells.slice(first, stripAt >= 0 ? stripAt : end) };
};

const styleOf = (row: Cell[], word: string, from = 0) => {
  const t = row.map((c) => c.t).join("");
  const i = t.indexOf(word, from);
  expect(i, `${word} in ${t}`).toBeGreaterThanOrEqual(0);
  return [...new Set(row.slice(i, i + word.length).map((c) => c.s))];
};
const rowWith = (v: ReturnType<typeof view>, word: string) => {
  const i = v.body.findIndex((l) => l.includes(word));
  expect(i, word).toBeGreaterThanOrEqual(0);
  return { i, row: v.bodyCells[i]! };
};

test("the run ended with exit and the reply is on screen", () => {
  const v = view();
  expect(v.go).toBeGreaterThanOrEqual(0);
  expect(v.first).toBe(v.go + 2);
  expect(v.body.length).toBeGreaterThan(30);
});

test("path 1: the first row starts '● ' at column 0 and every other row at column 2, no row wider than 100", () => {
  const v = view();
  expect(v.body.filter((l) => l.startsWith("●")).length).toBe(1);
  expect(v.body[0]!.startsWith("● Intro")).toBe(true);
  for (const l of v.body.slice(1)) expect(l === "" || /^ {2}\S|^ {2,}\S/.test(l), l).toBe(true);
  for (const l of v.lines) expect(stringWidth(l), l).toBeLessThanOrEqual(cols);
});

test("path 1: the 150-character word breaks, nothing else does, and the CJK text loses no character", () => {
  const v = view();
  const zs = v.body.filter((l) => l.includes("Z"));
  expect(zs.length).toBeGreaterThanOrEqual(2);
  expect(zs.join("").replace(/[^Z]/g, "")).toBe(longWord);
  for (const l of zs) expect(l.replace(/[^Z]/g, "").length).toBeLessThanOrEqual(98);
  expect(v.body.join("").split("漢").length - 1).toBe(10);
  expect(v.body.join("\n")).toContain("Intro with bold and italic and code here.");
  expect(v.body.join(" ")).toContain("Heading Two");
});

test("path 2: bold SGR 1, italic SGR 3, inline code SGR 38;5;63, and no marker shown", () => {
  const v = view();
  const { row } = rowWith(v, "Intro with");
  expect(styleOf(row, "bold")).toEqual(["1"]);
  expect(styleOf(row, "italic")).toEqual(["3"]);
  expect(styleOf(row, "code")).toEqual(["38;5;63"]);
  expect(styleOf(row, "with ")).toEqual([""]);
  expect(v.body.join("\n")).not.toMatch(/\*\*|`|\|---\|/);
});

test("path 2: the heading text is bold with no '#'", () => {
  const v = view();
  const { row } = rowWith(v, "Heading Two");
  expect(text(row)).toBe("  Heading Two");
  expect(styleOf(row, "Heading Two")).toEqual(["1"]);
  expect(v.body.some((l) => l.includes("#"))).toBe(false);
});

test("path 2: the link text is SGR 38;5;63 and 4 then the address dim in parentheses", () => {
  const { row } = rowWith(view(), "See docs");
  expect(text(row)).toBe("  See docs (https://example.com/docs) now.");
  expect(styleOf(row, "docs")).toEqual(["4,38;5;63"]);
  expect(styleOf(row, " (https://example.com/docs)")).toEqual(["2"]);
  expect(styleOf(row, "See")).toEqual([""]);
});

test("path 2: bullets '- ' then '◦ ' at 2 columns per level and ordered numbers kept", () => {
  const v = view();
  const at = v.body.indexOf("  - top one");
  expect(at).toBeGreaterThan(0);
  expect(v.body.slice(at, at + 3)).toEqual(["  - top one", "    ◦ nested two", "      ◦ deep three"]);
  const n = v.body.indexOf("  1. first");
  expect(v.body.slice(n, n + 2)).toEqual(["  1. first", "  2. second"]);
});

test("path 2: fence rows are dim '│ ' at column 2 on every wrapped row, code plain, no 'ts' tag", () => {
  const v = view();
  const table = v.body.findIndex((l) => /^ {2}┌/.test(l));
  const gutter = v.bodyCells.map((r, i) => ({ r, i })).filter(({ r, i }) => i < table && text(r).startsWith("  │ "));
  expect(gutter.length).toBeGreaterThanOrEqual(2);
  for (const { r } of gutter) {
    expect(styleOf(r, "│")).toEqual(["2"]);
    expect(styleOf(r, text(r).slice(4), 4)).toEqual([""]);
  }
  const shown = gutter.map(({ r }) => text(r).slice(4)).join("").replace(/\s/g, "");
  expect(shown).toBe(code.replace(/\s/g, ""));
  expect(v.body.some((l) => l.includes("```") || /│ ts\b/.test(l))).toBe(false);
});

test("path 6: 'a **bold to the end' shows 'bold to the end' bold with no '**'", () => {
  const { row } = rowWith(view(), "bold to the end");
  expect(text(row)).toBe("  a bold to the end");
  expect(styleOf(row, "bold to the end")).toEqual(["1"]);
  expect(styleOf(row, "a ")).toEqual([""]);
});

test("path 7: blocks are separated by exactly one blank row", () => {
  const v = view();
  for (let i = 1; i < v.body.length; i++) expect(v.body[i] === "" && v.body[i - 1] === "", `row ${i}`).toBe(false);
  for (const start of ["  Heading Two", "  - top one", "  1. first", "  See docs", "  │ ", "  Long word:", "  漢字", "  a bold to the end"]) {
    const i = v.body.findIndex((l) => l.startsWith(start));
    expect(i, start).toBeGreaterThan(0);
    expect(v.body[i - 1], `above ${start}`).toBe("");
  }
  const table = v.body.findIndex((l) => /^ {2}┌/.test(l));
  expect(table).toBeGreaterThan(0);
  expect(v.body[table - 1]).toBe("");
  const end = v.body.findIndex((l, i) => i > table && /^ {2}└/.test(l));
  expect(v.body[end + 1]).toBe("");
});

test("path 3 and 1: the table sits at column 2 with every row within 100", () => {
  const v = view();
  const a = v.body.findIndex((l) => /^ {2}┌/.test(l));
  const b = v.body.findIndex((l) => /^ {2}└/.test(l));
  expect(b).toBeGreaterThan(a + 4);
  for (const l of v.body.slice(a, b + 1)) expect(stringWidth(l)).toBeLessThanOrEqual(100);
  const words = v.body.slice(a, b + 1).join(" ").match(/cw\d+/g) ?? [];
  expect(words.slice(0, 5)).toEqual(["cw0", "cw1", "cw2", "cw3", "cw4"]);
});

test("path 2: inline code and link text are 256-colour blue on the wire, never SGR 34 or 94", () => {
  expect(out.includes("\x1b[38;5;63mcode\x1b[39m")).toBe(true);
  expect(out.includes("\x1b[38;5;63m\x1b[4mdocs\x1b[24m\x1b[39m")).toBe(true);
  expect(out.includes("\x1b[34m")).toBe(false);
  expect(out.includes("\x1b[94m")).toBe(false);
});
