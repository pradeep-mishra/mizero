import { afterAll, beforeAll, expect, test } from "vitest";
import { codedRows } from "./pty";
import { cyan, green, evidenceDir, magenta, red, runReply, saveRows, yellow } from "./s22-run";

const cols = 100;
const rows = 60;
const reply = [
  "```diff",
  "--- a/x",
  "+++ b/x",
  "@@ -1 +1 @@",
  "-let a = 1",
  "+let b = 2",
  " context",
  "```",
  "",
  "```",
  "@@ -3 +3 @@",
  "+added line",
  "-removed line",
  "plain line",
  "```",
  "",
  "```",
  "--- a/y",
  "+1",
  "```",
  "",
  "```rust",
  "+ let x",
  "-1",
  "```",
].join("\n");

type Run = Awaited<ReturnType<typeof runReply>>;
let run: Run;
const dir = evidenceDir("diff");

beforeAll(async () => {
  run = await runReply("diff", reply, { cols, rows });
}, 120000);

afterAll(async () => {
  if (!run) return;
  saveRows(dir, "rows", codedRows(run.out, cols, rows));
  await run.h.cleanup(dir);
}, 60000);

test("the run finished and exited 0", () => {
  expect(run.r.exit).toBe(0);
});

test("a block with the info word diff gives green, red and cyan whole lines and a plain context line", () => {
  for (const bytes of [red("--- a/x"), green("+++ b/x"), cyan("@@ -1 +1 @@"), red("-let a = 1"), green("+let b = 2"), "\u2502 \x1b[22m context"]) expect(run.out.includes(bytes), JSON.stringify(bytes)).toBe(true);
});

test("a block with no info word whose first line is '@@ ' gives green, red and cyan whole lines and a plain line", () => {
  for (const bytes of [cyan("@@ -3 +3 @@"), green("+added line"), red("-removed line"), "\x1b[22mplain line"]) expect(run.out.includes(bytes), JSON.stringify(bytes)).toBe(true);
});

test("a block whose first line is '--- a/x' and has no info word gets token colours and no diff colours", () => {
  expect(run.out.includes(red("--- a/y"))).toBe(false);
  expect(run.out.includes(`+${yellow("1")}`)).toBe(true);
  expect(run.out.includes(green("+1"))).toBe(false);
});

test("a Rust block holding '+' and '-' lines gets none of the diff colours", () => {
  expect(run.out.includes(`+ ${magenta("let")} x`)).toBe(true);
  expect(run.out.includes(`-${yellow("1")}`)).toBe(true);
  expect(run.out.includes(green("+ let x"))).toBe(false);
  expect(run.out.includes(red("-1"))).toBe(false);
});
