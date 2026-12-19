import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runnableBlocks } from "./readme-blocks";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readme = readFileSync(join(repo, "README.md"), "utf8");
const blocks = runnableBlocks(readme);
const runs = blocks.filter((block) => block.kind === "run");
const tuis = blocks.filter((block) => block.kind === "tui");
const lines = (list: typeof blocks) => list.flatMap((block) => block.text.split("\n"));

describe("the README's words", () => {
  test("git grep finds no node bin/mizero and no npm link in README.md", () => {
    const r = spawnSync("git", ["grep", "-n", "node bin/mizero\\|npm link", "--", "README.md"], { cwd: repo, encoding: "utf8" });
    expect({ status: r.status, stdout: r.stdout }).toEqual({ status: 1, stdout: "" });
  });

  test("git grep finds no npm install -g and no tsup in README.md", () => {
    const r = spawnSync("git", ["grep", "-n", "npm install -g\\|tsup", "--", "README.md"], { cwd: repo, encoding: "utf8" });
    expect({ status: r.status, stdout: r.stdout }).toEqual({ status: 1, stdout: "" });
  });

  test("it says to run with cargo", () => {
    expect(readme).toMatch(/\bRust\b/);
    expect(readme).toContain("cargo build --release");
    expect(readme).toContain("target/release/mizero");
  });

  test("it says Node is only for npm run verify, and names no retired script", () => {
    expect(readme).toMatch(/Node[^\n]*\bonly\b[^\n]*`npm run verify`/);
    expect(readme).not.toContain("verify:rust");
  });
});

describe("the README holds a runnable command for each start", () => {
  test("S16 headless: a run block with mizero -p and a prompt", () => {
    expect(lines(runs).some((line) => /^mizero -p "[^"]+"\s*$/.test(line))).toBe(true);
  });

  test("S16 headless --json: a run block with mizero -p and --json", () => {
    expect(lines(runs).some((line) => /^mizero -p "[^"]+" --json\b/.test(line))).toBe(true);
  });

  test("S16 faults: a run block that exits 1 with an unknown flag, one with no prompt and one with no model name", () => {
    const failing = lines(runs.filter((block) => block.exit === 1));
    expect(failing.some((line) => /^mizero -p "[^"]+" --nope\s*$/.test(line))).toBe(true);
    expect(failing.some((line) => /^mizero -p\s*$/.test(line))).toBe(true);
    expect(failing.some((line) => /^mizero --model\s*$/.test(line))).toBe(true);
  });

  test("S16 faults: the README says each fault run prints one error: line and exits 1", () => {
    expect(readme).toMatch(/error:/);
    expect(readme).toMatch(/exit(?:s|ed)? (?:code )?1|`1` error/i);
  });

  test("S17 session resume: a run block with mizero -p and --resume", () => {
    expect(lines(runs).some((line) => /^mizero -p "[^"]+" --resume\s*$/.test(line))).toBe(true);
  });

  test("S17 session resume: a tui block with mizero --resume", () => {
    expect(lines(tuis).some((line) => /^mizero --resume\s*$/.test(line))).toBe(true);
  });

  test("S17 /compact: the README documents /compact and its compacted the conversation message", () => {
    expect(readme).toContain("`/compact`");
    expect(readme).toContain("compacted the conversation");
  });

  test("S17 config: a run block that shows ~/.mizero/config.json", () => {
    expect(lines(runs).some((line) => /^cat ~\/\.mizero\/config\.json\s*$/.test(line))).toBe(true);
  });

  test("S17 AGENTS.md: a run block that writes AGENTS.md and runs mizero -p", () => {
    const block = runs.find((candidate) => /AGENTS\.md/.test(candidate.text) && /^mizero -p /m.test(candidate.text));
    expect(block).toBeDefined();
  });

  test("S18 TUI start: tui blocks with mizero and mizero --confirm", () => {
    expect(lines(tuis).some((line) => /^mizero\s*$/.test(line))).toBe(true);
    expect(lines(tuis).some((line) => /^mizero --confirm\s*$/.test(line))).toBe(true);
  });

  test("S18 keys, tool lines, markdown, confirm and Ctrl+O are each described", () => {
    expect(readme).toMatch(/Ctrl\+O/);
    expect(readme).toMatch(/run this command\? \[y\/N\]/);
    expect(readme).toMatch(/tool line|one dim line/i);
    expect(readme).toMatch(/markdown/i);
    expect(readme).toMatch(/\| Esc \|/);
  });

  test("S19 long replies, resize and input editing are each described", () => {
    expect(readme).toMatch(/scrollback/i);
    expect(readme).toMatch(/resiz/i);
    expect(readme).toMatch(/Shift\+Left/);
    expect(readme).toMatch(/Alt\+Enter/);
  });
});

describe("the runnable blocks are well formed", () => {
  test("every run and tui block has at least one command line", () => {
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.filter((block) => !/\S/.test(block.text))).toEqual([]);
  });

  test("every tui block is one mizero command", () => {
    expect(tuis.length).toBeGreaterThan(0);
    expect(tuis.filter((block) => !/^mizero(?: [^\n]*)?$/.test(block.text))).toEqual([]);
  });
});
