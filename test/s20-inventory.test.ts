import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, test } from "vitest";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baseline = "eb77c45";
const callPattern = /^\s*(?:test|it)(?:\.each\([^\n]*?\))?\(/gm;

const sources: { module: string[]; files: string[] }[] = [
  { module: ["tools::bash::tests"], files: ["bash-basic", "bash-kill"] },
  { module: ["llm::providers::chat_completions::tests"], files: ["chat-completions"] },
  { module: ["config::tests"], files: ["config"] },
  { module: ["tui::markdown::tests", "tui::inline::tests"], files: ["markdown"] },
  { module: ["tui::renderer::tests"], files: ["renderer", "s10-split", "s11-strip"] },
  { module: ["llm::retry::tests"], files: ["retry"] },
  { module: ["tui::input::tests"], files: ["s13-wrap", "generated"] },
  { module: ["llm::sse::tests"], files: ["sse"] },
  { module: ["tui::terminal::tests"], files: ["terminal"] },
  { module: ["agent::compact::tests", "agent::status::tests"], files: ["s11-resume"] },
];

const mixed = new Set(["generated", "s10-split", "s11-resume", "s11-strip"]);

const calls = (text: string) => text.match(callPattern)?.length ?? 0;
const baselineCalls = (name: string) => calls(execFileSync("git", ["show", `${baseline}:test/${name}.test.ts`], { cwd: repo, encoding: "utf8" }));
const currentCalls = (name: string) => calls(readFileSync(join(repo, "test", `${name}.test.ts`), "utf8"));
const movedCalls = (name: string) => baselineCalls(name) - (mixed.has(name) ? currentCalls(name) : 0);

let listed: string[] = [];

const shortfalls = (groups: typeof sources, rustTests: string[], needed: (name: string) => number) =>
  groups.flatMap((group) => {
    const have = rustTests.filter((t) => group.module.some((m) => t.startsWith(`${m}::`))).length;
    const want = group.files.reduce((sum, name) => sum + needed(name), 0);
    return have >= want ? [] : [`${group.module.join(" + ")} has ${have} tests, ${group.files.join(" + ")} had ${want} test( calls at ${baseline}`];
  });

const testFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? testFiles(join(dir, e.name)) : e.name === "tests.rs" ? [join(dir, e.name)] : []));

const nonGoldenReads = (file: string, text: string) => {
  const problems: string[] = [];
  for (const [, macro, path] of text.matchAll(/\b(include_str|include_bytes)!\(\s*"([^"]*)"\s*\)/g)) {
    const target = resolve(dirname(file), path!);
    const inGolden = target.startsWith(join(repo, "test", "golden") + sep);
    if (!inGolden || !existsSync(target)) problems.push(`${relative(repo, file)}: ${macro}!("${path}") is not a file under test/golden/`);
  }
  for (const [line] of text.matchAll(/^.*(?:CARGO_MANIFEST_DIR|"(?:src|test|\.ril)\/[^"]*"|"\.\.\/[^"]*").*$/gm)) {
    if (!/include_str!|include_bytes!/.test(line)) problems.push(`${relative(repo, file)}: reads a repo path: ${line.trim()}`);
  }
  return problems;
};

beforeAll(() => {
  const out = execFileSync("cargo", ["test", "--", "--list"], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], timeout: 600_000 });
  listed = out.split("\n").filter((l) => l.endsWith(": test")).map((l) => l.slice(0, -": test".length));
}, 660_000);

describe("each of the 14 in-process TS tests has a Rust module with at least as many tests", () => {
  test("every Rust test is listed and there are some", () => {
    expect(listed.length).toBeGreaterThan(0);
    expect(new Set(listed).size).toBe(listed.length);
  });

  test.each(sources.flatMap((group) => group.files.map((name) => [name, group] as const)))("%s", (name, group) => {
    const need = movedCalls(name);
    const have = listed.filter((t) => group.module.some((m) => t.startsWith(`${m}::`))).length;
    const shared = group.files.reduce((sum, file) => sum + movedCalls(file), 0);
    expect(shortfalls([group], listed, movedCalls), `${name}: ${need} test( calls moved to ${group.module.join(" + ")} which has ${have} tests for ${shared} calls`).toEqual([]);
  });

  test("all 14 TS files are mapped", () => {
    expect(sources.flatMap((g) => g.files).sort()).toEqual(
      ["bash-basic", "bash-kill", "chat-completions", "config", "markdown", "renderer", "retry", "s13-wrap", "sse", "terminal", "generated", "s10-split", "s11-resume", "s11-strip"].sort(),
    );
  });
});

describe("no Rust test file reads an expected value from anything but test/golden/ or a literal", () => {
  test("every include_str and include_bytes in a tests.rs is a file under test/golden/ and no repo path is read", () => {
    const files = testFiles(join(repo, "src"));
    expect(files.length).toBeGreaterThan(0);
    expect(files.flatMap((file) => nonGoldenReads(file, readFileSync(file, "utf8")))).toEqual([]);
  });
});

describe("the check itself", () => {
  test("a module with too few tests fails and is named", () => {
    const planted = shortfalls([{ module: ["fake::module::tests"], files: ["sse"] }], ["fake::module::tests::one"], () => 2);
    expect(planted).toEqual([`fake::module::tests has 1 tests, sse had 2 test( calls at ${baseline}`]);
  });

  test("a module with enough tests passes", () => {
    expect(shortfalls([{ module: ["fake::module::tests"], files: ["sse"] }], ["fake::module::tests::a", "fake::module::tests::b"], () => 2)).toEqual([]);
  });

  test("a read outside test/golden/ is found", () => {
    const file = join(repo, "src", "fake", "tests.rs");
    expect(nonGoldenReads(file, 'const X: &str = include_str!("../../Cargo.toml");')).toHaveLength(1);
    expect(nonGoldenReads(file, `let p = std::path::Path::new("${["src", "main.rs"].join("/")}");`)).toHaveLength(1);
    expect(nonGoldenReads(file, 'const X: &str = include_str!("../../test/golden/sse.json");')).toEqual([]);
  });

  test("the TS side counts come from git show at the baseline", () => {
    expect(baselineCalls("sse")).toBe(9);
    expect(baselineCalls("bash-kill")).toBe(2);
    expect(movedCalls("s11-resume")).toBe(0);
  });
});
