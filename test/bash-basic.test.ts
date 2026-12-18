import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { leftover } from "./harness";

const { capped } = vi.hoisted(() => ({
  capped: (real: any, sizeOf: (p: any) => number) => (p: any, o?: any) => {
    if ((typeof o === "string" || o?.encoding) && sizeOf(p) > 8_000_000) throw new RangeError("Invalid string length");
    return real(p, o);
  },
}));

vi.mock("node:fs/promises", async (orig) => {
  const m: any = await orig();
  const { statSync } = await import("node:fs");
  const read = capped(m.readFile, (p) => (typeof p === "string" ? statSync(p).size : 0));
  return { ...m, readFile: async (p: any, o?: any) => read(p, o), default: { ...m.default, readFile: async (p: any, o?: any) => read(p, o) } };
});

vi.mock("node:fs", async (orig) => {
  const m: any = await orig();
  const read = capped(m.readFileSync, (p) => (typeof p === "string" ? m.statSync(p).size : 0));
  return { ...m, readFileSync: read, default: { ...m.default, readFileSync: read } };
});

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
  const { createSession } = await import("../src-ts/session/store");
  return createSession({ cwd: work, model: "test/model" });
}

async function run(dir: string, args: string, turn = 1, call = 1, extra: { cwd?: string; signal?: AbortSignal; timeoutS?: number } = {}) {
  const { loadConfig } = await import("../src-ts/config");
  const { runBash } = await import("../src-ts/tools/bash");
  const { keyVar } = await loadConfig();
  const r = await runBash(args, { dir, turn, call, cwd: work, timeoutS: 10, maxChars: 30000, keyVar, ...extra });
  expect(typeof r.content).toBe("string");
  expect(r.content.includes(CANARY)).toBe(false);
  for (const f of files(home)) expect(readFileSync(f).includes(CANARY)).toBe(false);
  expect(leftover(marker)).toBe(false);
  return r;
}

async function bash(dir: string, args: string, turn = 1, call = 1) {
  return (await run(dir, args, turn, call)).content;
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
  for (const l of ["PAGER=cat", "CI=1", "TERM=dumb", "NO_COLOR=1", `MIZERO_SESSION=${dir}`]) expect(lines.includes(l)).toBe(true);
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

test("a deleted tracked cwd does not break the next call", async () => {
  const { dir } = await session();
  const gone = join(work, "gone");
  mkdirSync(gone);
  const first = await run(dir, cmd(`cd ${gone}; rmdir ${gone}`));
  expect(first.cwd).toBe(gone);
  const next = await run(dir, cmd("echo still-runs"), 1, 2, { cwd: first.cwd });
  expect(next.content).not.toContain("ENOENT");
  expect(next.content).toContain("still-runs");
  expect(next.content).toMatch(/\[exit 0, \d+(\.\d+)?s\]\s*$/);
  expect(statSync(next.cwd).isDirectory()).toBe(true);
});

test("huge output is head + truncation marker with the outputs path + tail, without reading it whole", async () => {
  const { dir } = await session();
  const r = await run(dir, cmd("printf HEAD-; head -c 20000000 /dev/zero | tr '\\0' a; printf -- -TAIL"), 1, 1, { timeoutS: 60 });
  const path = join(dir, "outputs", "t001_c1.txt");
  expect(statSync(path).size).toBeGreaterThan(20000000);
  expect(r.content.startsWith("HEAD-a")).toBe(true);
  expect(r.content).toContain(`full output: ${path}`);
  expect(r.content).toMatch(/a-TAIL\n\s*\[exit 0, \d+(\.\d+)?s\]\s*$/);
  expect(r.content.length).toBeLessThan(31000);
}, 90000);

test("an already aborted signal: the command does not run and the result says aborted", async () => {
  const { dir } = await session();
  const ac = new AbortController();
  ac.abort();
  const r = await run(dir, cmd("touch ran-anyway"), 1, 1, { signal: ac.signal });
  expect(readdirSync(work)).not.toContain("ran-anyway");
  expect(r.content).toContain("aborted");
});

test("timeout_s above 2147483 does not kill the command at once", async () => {
  const { dir } = await session();
  const content = await bash(dir, JSON.stringify({ command: `: ${marker}; sleep 1; echo survived`, description: "test command", timeout_s: 3000000 }));
  expect(content).toContain("survived");
  expect(content).not.toContain("killed");
  expect(content).toMatch(/\[exit 0, \d+(\.\d+)?s\]\s*$/);
}, 20000);

test("a command killed by a signal shows the signal name", async () => {
  const { dir } = await session();
  const content = await bash(dir, cmd("kill -9 $$"));
  expect(content).toContain("SIGKILL");
  expect(content).not.toContain("exit null");
});

test("a tracked cwd replaced by a file: next calls return text, run in an existing dir, and keep working", async () => {
  const { dir } = await session();
  const x = join(work, "x");
  const first = await run(dir, cmd(`mkdir ${x}; cd ${x}`));
  expect(first.cwd).toBe(x);
  await run(dir, cmd(`rmdir ${x}; touch ${x}`), 1, 2);
  expect(statSync(x).isFile()).toBe(true);
  const next = await run(dir, cmd("pwd; echo still-runs"), 1, 3, { cwd: first.cwd });
  expect(next.content).not.toContain("ENOTDIR");
  expect(next.content).toContain("still-runs");
  expect(next.content).toMatch(/\[exit 0, \d+(\.\d+)?s\]\s*$/);
  expect(statSync(next.content.split("\n")[0]).isDirectory()).toBe(true);
  expect(statSync(next.cwd).isDirectory()).toBe(true);
  const again = await run(dir, cmd("echo again-runs"), 1, 4, { cwd: next.cwd });
  expect(again.content).toContain("again-runs");
  expect(again.content).toMatch(/\[exit 0, \d+(\.\d+)?s\]\s*$/);
});

test("a tracked cwd under a mode 000 folder: two calls in a row return text, never throw", async () => {
  const { dir } = await session();
  const p = join(work, "p");
  const q = join(p, "q");
  mkdirSync(q, { recursive: true });
  chmodSync(p, 0o000);
  try {
    const first = await run(dir, cmd("echo locked-out"), 1, 1, { cwd: q });
    expect(first.content.length).toBeGreaterThan(0);
    const next = await run(dir, cmd("echo locked-out"), 1, 2, { cwd: first.cwd });
    expect(next.content.length).toBeGreaterThan(0);
  } finally {
    chmodSync(p, 0o755);
  }
});

test("no file descriptor leak when the tracked cwd is a file", async () => {
  const { dir } = await session();
  const x = join(work, "x");
  writeFileSync(x, "");
  const { runBash } = await import("../src-ts/tools/bash");
  const call = (n: number) => runBash(cmd("true"), { dir, turn: 1, call: n, cwd: x, timeoutS: 10, maxChars: 30000 }).catch(() => null);
  await call(0);
  const before = readdirSync("/dev/fd").length;
  for (let i = 1; i <= 5; i++) await call(i);
  expect(readdirSync("/dev/fd").length).toBe(before);
});
