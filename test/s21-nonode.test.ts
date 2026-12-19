import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bin = resolve(process.env.MIZERO_BIN || join(repo, "target", "release", "mizero"));
const tools = ["bash", "sh", "sleep", "cat", "env", "ls", "wc", "uname", "pgrep"];
const answer = "There are 3 files here.";

let root = "";
let nonode = "";

const locate = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
const lookup = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8", env: { PATH: nonode } }).stdout.trim();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "mizero-nonode-"));
  nonode = join(root, "bin");
  mkdirSync(nonode);
  for (const name of tools) symlinkSync(locate(name), join(nonode, name));
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("the throwaway PATH", () => {
  test("it holds links to exactly the nine tools, each one resolving", () => {
    for (const name of tools) expect(existsSync(join(nonode, name)), name).toBe(true);
  });

  test("it finds no node, no npm and no python3", () => {
    for (const name of ["node", "npm", "python3"]) expect(lookup(name), name).toBe("");
  });
});

describe("with no node on PATH the release binary still runs", () => {
  test("--version prints 0.1.0 and exits 0", async () => {
    const h = await createHarness([]);
    try {
      const r = await h.run([`PATH=${nonode}`, bin, "--version"], { bin: "env", timeoutMs: 10000 });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "0.1.0\n", stderr: "", status: 0 });
    } finally {
      await h.cleanup();
    }
  });

  test("a scripted -p task with one ls | wc -l call finishes with its answer", async () => {
    const script: Step[] = [
      { toolCalls: [{ id: "call_ls", name: "bash", arguments: JSON.stringify({ command: "ls | wc -l", description: "Count files in this folder" }) }], usage: { prompt_tokens: 100, completion_tokens: 20 } },
      { text: answer, usage: { prompt_tokens: 120, completion_tokens: 10 } },
    ];
    const h = await createHarness(script);
    try {
      const r = await h.run([`PATH=${nonode}`, bin, "-p", "count files here"], { bin: "env", timeoutMs: 20000 });
      expect({ stdout: r.stdout, status: r.status }).toEqual({ stdout: `${answer}\n`, status: 0 });
      expect(h.server.requests).toHaveLength(2);
    } finally {
      await h.cleanup();
    }
  }, 40000);

  test("the TUI starts in a pty with the strip as the last rows and exits 0 on /exit", async () => {
    const h = await createHarness([]);
    try {
      const r = await drive(h, {
        bin: "env",
        args: ["TERM=xterm-256color", `PATH=${nonode}`, bin],
        cols: 100,
        rows: 30,
        timeoutMs: 20000,
        steps: [{ until: "❯ ", after: 400 }, { send: "/exit" }, { after: 300, send: "\r" }, { after: 600 }],
      });
      const v = screen(Buffer.from(r.stdout).subarray(0, r.marks[0]).toString(), 100, 30);
      while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
      const n = v.lines.length;
      expect(v.lines[n - 4]).toMatch(/^─+$/);
      expect(v.lines[n - 3]!.startsWith("❯")).toBe(true);
      expect(v.lines[n - 2]).toMatch(/^─+$/);
      expect(v.lines[n - 1]!.trim().length).toBeGreaterThan(0);
      expect(r.exit).toBe(0);
    } finally {
      await h.cleanup();
    }
  }, 40000);
});
