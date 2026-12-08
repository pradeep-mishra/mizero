import { expect, test } from "vitest";

process.env.FORCE_COLOR = "1";
delete process.env.NO_COLOR;

const make = async () => (await import("../src/tui/markdown")).createMarkdown();

const read = (s: string) => {
  const on = new Set<string>();
  const cells: { ch: string; on: string }[] = [];
  for (const part of s.split(/(\x1b\[[\d;]*m)/)) {
    const m = part.match(/^\x1b\[([\d;]*)m$/);
    if (!m) {
      for (const ch of part) cells.push({ ch, on: [...on].sort().join(",") });
      continue;
    }
    for (const c of (m[1] || "0").split(";")) {
      if (c === "0") on.clear();
      else if (c === "22") (on.delete("1"), on.delete("2"));
      else if (c === "39") on.delete("36");
      else on.add(c);
    }
  }
  return { text: cells.map((c) => c.ch).join(""), cells, end: [...on].join(",") };
};

const styleOf = (r: ReturnType<typeof read>, word: string) => {
  const i = r.text.indexOf(word);
  expect(i).toBeGreaterThanOrEqual(0);
  return [...new Set(r.cells.slice(i, i + word.length).map((c) => c.on))];
};

for (const [src, word] of [
  ["# Title", "Title"],
  ["## Sub", "Sub"],
]) {
  test(`heading ${src} gives the text bold`, async () => {
    const out = (await make())(src);
    const r = read(out);
    expect(r.text.replace(/^#+ /, "")).toBe(word);
    expect(styleOf(r, word)).toEqual(["1"]);
    expect(out).toContain("\x1b[1m");
    expect(out).toContain("\x1b[22m");
    expect(r.end).toBe("");
  });
}

test("inline code is cyan and the rest plain", async () => {
  const out = (await make())("use `parse` here");
  const r = read(out);
  expect(r.text.replace(/`/g, "")).toBe("use parse here");
  expect(styleOf(r, "parse")).toEqual(["36"]);
  expect(styleOf(r, "use ")).toEqual([""]);
  expect(styleOf(r, " here")).toEqual([""]);
  expect(out).toContain("\x1b[36m");
  expect(out).toContain("\x1b[39m");
  expect(r.end).toBe("");
});

test("a fence gives three dim lines starting with the gutter, then plain again", async () => {
  const line = await make();
  for (const src of ["```ts", "const a = 1", "```"]) {
    const out = line(src);
    const r = read(out);
    expect(r.text.startsWith("│ ")).toBe(true);
    expect([...new Set(r.cells.map((c) => c.on))]).toEqual(["2"]);
    expect(out).toContain("\x1b[2m");
    expect(r.end).toBe("");
  }
  const after = line("after the fence");
  expect(after).toBe("after the fence");
});

test("fence content line keeps its text", async () => {
  const line = await make();
  line("```ts");
  expect(read(line("const a = 1")).text).toBe("│ const a = 1");
});

test("a heading inside a fence stays dim, not bold", async () => {
  const line = await make();
  line("```");
  const r = read(line("# not a heading"));
  expect(r.text).toContain("# not a heading");
  expect([...new Set(r.cells.map((c) => c.on))]).toEqual(["2"]);
});

test("a bullet stays a plain bullet", async () => {
  expect((await make())("- item")).toBe("- item");
});

test("ANSI bytes in a reply line show as caret text and never run", async () => {
  const out = (await make())("\x1b[31mred\x1b[0m");
  expect(out).toContain("^[[31mred^[[0m");
  expect(out).not.toContain("\x1b");
});

test("a tab becomes two spaces", async () => {
  expect(read((await make())("a\tb")).text).toBe("a  b");
});

test("BEL becomes ^G", async () => {
  const out = (await make())("\x07");
  expect(out).toContain("^G");
  expect(out).not.toContain("\x07");
});
