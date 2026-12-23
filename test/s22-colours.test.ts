import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cellStyles, codedRows } from "./pty";
import { blue, colourBeforeGutter, cyan, ESC, evidenceDir, grey, green, hasForeground, magenta, openColourAtEnd, runReply, saveRows, segmentsOf, sgrTokens, yellow } from "./s22-run";

const cols = 100;
const rows = 80;
const reply = [
  "Intro Words stay plain here.",
  "",
  "```rust",
  "fn main() {",
  "    let n = 30; // count",
  "    println!(\"hi {}\", Some(n));",
  "}",
  "```",
  "",
  "```python",
  "def add(a, b):",
  "    return a + 1.5 if True else None",
  "```",
  "",
  "```js",
  "const s = `a",
  "b`; /* note",
  "more */ let y = 2;",
  "```",
  "",
  "```sh",
  "# build",
  "echo \"done\" --release",
  "```",
  "",
  "```sql",
  "-- users",
  "SELECT name FROM users WHERE id = 7;",
  "```",
  "",
  "```",
  "Total: 12 items, 'quoted'",
  "```",
  "",
  "After Fence Words stay plain.",
  "",
  "```",
  `${ESC}[31mraw${ESC}[0m`,
  "```",
].join("\n");

type Run = Awaited<ReturnType<typeof runReply>>;
let lightRun: Run;
let darkRun: Run;
const dir = evidenceDir("colours");

beforeAll(async () => {
  [lightRun, darkRun] = await Promise.all([runReply("light", reply, { cols, rows, background: "light" }), runReply("dark", reply, { cols, rows, background: "dark" })]);
}, 240000);

afterAll(async () => {
  for (const run of [lightRun, darkRun]) {
    if (!run) continue;
    saveRows(dir, `${run.name}-rows`, codedRows(run.out, cols, rows));
    await run.h.cleanup(dir);
  }
}, 60000);

describe("S22: every role has its exact bytes on the rows that hold it", () => {
  test("both runs finished and exited 0", () => {
    expect([lightRun.r.exit, darkRun.r.exit]).toEqual([0, 0]);
  });

  test("comment 90, string 32, number 33, keyword 35, Capitalised 36 in all six kinds of fence", () => {
    const out = lightRun.out;
    for (const bytes of [
      `${magenta("fn")} `,
      `    ${magenta("let")} n = ${yellow("30")}; ${grey("// count")}`,
      `println!(${green('"hi {}"')}, ${cyan("Some")}(n));`,
      `${magenta("def")} `,
      `${yellow("1.5")} ${magenta("if")} ${cyan("True")} ${magenta("else")} ${magenta("None")}`,
      `${magenta("const")} s = ${green("`a")}`,
      `${green("b`")}; ${grey("/* note")}`,
      `${grey("more */")} ${magenta("let")} y = ${yellow("2")};`,
      grey("# build"),
      `echo ${green('"done"')} --release`,
      grey("-- users"),
      `SELECT name FROM users WHERE id = ${yellow("7")};`,
      `${cyan("Total")}: ${yellow("12")} items, ${green("'quoted'")}`,
    ])
      expect(out.includes(bytes), JSON.stringify(bytes)).toBe(true);
  });

  test("a call is blue 63 after a light reply to the OSC 11 query and 111 after a dark one", () => {
    expect(lightRun.out.includes(`${magenta("fn")} ${blue("main")}`)).toBe(true);
    expect(lightRun.out.includes(`${magenta("def")} ${blue("add")}(a, b):`)).toBe(true);
    expect(darkRun.out.includes(`${magenta("fn")} ${blue("main", "dark")}`)).toBe(true);
    expect(darkRun.out.includes(`${magenta("def")} ${blue("add", "dark")}(a, b):`)).toBe(true);
    expect(darkRun.out.includes(`${ESC}[38;5;63m${"main"}`)).toBe(false);
  });

  test("the gutter is dim and never coloured, and every code row holds its gutter first", () => {
    const grid = cellStyles(lightRun.out, cols, rows);
    const fenced = ["fn main() {", "    let n = 30; // count", "SELECT name FROM users WHERE id = 7;", "Total: 12 items, 'quoted'"];
    for (const line of fenced) {
      const at = grid.findIndex((cells) => cells.map((c) => c.text).join("") === `  \u2502 ${line}`);
      expect(at, line).toBeGreaterThanOrEqual(0);
      expect([grid[at]![2]!.style, grid[at]![3]!.style]).toEqual(["2", "2"]);
    }
  });

  test("every opener is closed by 39 on its row and no colour opens before a gutter", () => {
    for (const run of [lightRun, darkRun]) for (const segment of segmentsOf(run.out)) {
      expect(openColourAtEnd(segment), JSON.stringify(segment)).toBe(false);
      expect(colourBeforeGutter(segment), JSON.stringify(segment)).toBe(false);
    }
  });

  test("no SGR 0 and no SGR 34 anywhere in either recording", () => {
    for (const run of [lightRun, darkRun]) for (const token of sgrTokens(run.out)) {
      const parts = token === "" ? ["0"] : token.split(";");
      expect(parts.includes("0") && token !== "38;5;0", token).toBe(false);
      expect(token === "34" || token === "94", token).toBe(false);
    }
  });
});

describe("S22: ANSI bytes and words outside code", () => {
  test("a model reply holding ESC bytes shows ^[[ and a yellow 31mraw, with no raw ESC beyond our own sequences", () => {
    expect(lightRun.out.includes(`^[[${yellow("31mraw")}^[[${yellow("0m")}`)).toBe(true);
    expect(lightRun.out.includes(`${ESC}[31m`)).toBe(false);
    const rest = lightRun.out.replace(/\x1b\[[?>\d;]*[A-Za-z]/g, "").replace(/\x1b\]11;\?\x07/g, "");
    expect(rest.includes(ESC)).toBe(false);
  });

  test("a Capitalised word in a paragraph, and text after the closing fence, carry no colour", () => {
    const grid = cellStyles(lightRun.out, cols, rows);
    for (const text of ["Intro Words stay plain here.", "After Fence Words stay plain."]) {
      const at = grid.findIndex((cells) => cells.map((c) => c.text).join("").includes(text));
      expect(at, text).toBeGreaterThanOrEqual(0);
      expect(grid[at]!.some((c) => hasForeground(c.style)), text).toBe(false);
    }
  });
});
