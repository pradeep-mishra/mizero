import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const CANARY = `sk-or-v1-canary-${randomBytes(8).toString("hex")}`;
const KEY_VAR = "BASH_T7_KEY";

let root: string;
let home: string;
let work: string;
let marker: string;

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p) : e.isFile() ? [p] : [];
  });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mizero-t7-"));
  home = join(root, "home");
  work = join(root, "work");
  mkdirSync(join(home, ".mizero"), { recursive: true });
  mkdirSync(work);
  writeFileSync(join(home, ".mizero", "config.json"), JSON.stringify({ apiKey: `$${KEY_VAR}` }));
  marker = `mizero-t7-marker-${randomBytes(6).toString("hex")}`;
  for (const k of Object.keys(process.env)) if (k.startsWith("MIZERO_")) vi.stubEnv(k, undefined);
  vi.stubEnv("HOME", home);
  vi.stubEnv("MIZERO_API_KEY", CANARY);
  vi.stubEnv(KEY_VAR, CANARY);
});

afterEach(() => {
  vi.unstubAllEnvs();
  spawnSync("pkill", ["-f", marker]);
  rmSync(root, { recursive: true, force: true });
});

async function session() {
  const { createSession } = await import("../src/session/store");
  return createSession({ cwd: work, model: "test/model" });
}

async function bash(dir: string, args: string, turn = 1, call = 1) {
  const { loadConfig } = await import("../src/config");
  const { runBash } = await import("../src/tools/bash");
  const { keyVar } = await loadConfig();
  const r = await runBash(args, { dir, turn, call, cwd: work, timeoutS: 10, maxChars: 30000, keyVar });
  expect(typeof r.content).toBe("string");
  expect(r.content).not.toContain(CANARY);
  for (const f of files(home)) expect(readFileSync(f, "utf8")).not.toContain(CANARY);
  expect(spawnSync("pgrep", ["-f", marker]).status).toBe(1);
  return r.content;
}

const cmd = (command: string) => JSON.stringify({ command: `: ${marker}; ${command}`, description: "test command" });

test("session dir is $HOME/.mizero/sessions/<YYYYMMDD-HHMMSS-xxxx>/outputs/", async () => {
  const before = new Date();
  const { id, dir } = await session();
  expect(id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
  const p = (n: number) => String(n).padStart(2, "0");
  expect(id.slice(0, 8)).toBe(`${before.getFullYear()}${p(before.getMonth() + 1)}${p(before.getDate())}`);
  expect(dir).toBe(join(home, ".mizero", "sessions", id));
  expect(statSync(join(dir, "outputs")).isDirectory()).toBe(true);
});

test("output lands in outputs/tNNN_cK.txt with stdout and stderr", async () => {
  const { dir } = await session();
  await bash(dir, cmd("echo out-line; echo err-line >&2"), 3, 2);
  const text = readFileSync(join(dir, "outputs", "t003_c2.txt"), "utf8");
  expect(text).toContain("out-line");
  expect(text).toContain("err-line");
});

test("result is the output plus [exit N, Xs]", async () => {
  const { dir } = await session();
  const content = await bash(dir, cmd("echo hello-t7"));
  expect(content).toMatch(/^hello-t7\n\s*\[exit 0, \d+(\.\d+)?s\]\s*$/);
});

test("a failing command shows its exit code", async () => {
  const { dir } = await session();
  const content = await bash(dir, cmd("echo going-down; exit 3"));
  expect(content).toContain("going-down");
  expect(content).toMatch(/\[exit 3, \d+(\.\d+)?s\]\s*$/);
});

test("env hides the key vars and sets PAGER CI TERM NO_COLOR MIZERO_SESSION", async () => {
  const { dir } = await session();
  const content = await bash(dir, cmd("env"));
  const lines = content.split("\n");
  expect(lines.some((l) => l.startsWith("MIZERO_API_KEY="))).toBe(false);
  expect(lines.some((l) => l.startsWith(`${KEY_VAR}=`))).toBe(false);
  for (const l of ["PAGER=cat", "CI=1", "TERM=dumb", "NO_COLOR=1", `MIZERO_SESSION=${dir}`]) expect(lines).toContain(l);
});

test("bad JSON arguments come back as text, never thrown", async () => {
  const { dir } = await session();
  const content = await bash(dir, `{"command": "echo ${marker}`);
  expect(content.length).toBeGreaterThan(0);
  expect(content).not.toContain("[exit");
});

test("stdin is closed: a command that reads stdin ends", async () => {
  const { dir } = await session();
  const content = await bash(dir, cmd("cat; echo stdin-eof-$?"));
  expect(content).toContain("stdin-eof-0");
  expect(content).toMatch(/\[exit 0, \d+(\.\d+)?s\]\s*$/);
}, 20000);
