import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";
import { runnableBlocks } from "./readme-blocks";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NO_KEY = "error: no API key: set apiKey in ~/.mizero/config.json or MIZERO_API_KEY\n";
const cargoBin = join(process.env.CARGO_HOME || join(homedir(), ".cargo"), "bin");

const listing = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort().join("\n") : "");

function sections(readme: string, wanted: string) {
  const out: string[] = [];
  let inside = false;
  let fence: string[] | undefined;
  for (const line of readme.split("\n")) {
    if (fence) {
      if (line.startsWith("```")) {
        out.push(fence.join("\n"));
        fence = undefined;
      } else fence.push(line);
      continue;
    }
    const heading = /^#{1,6}\s+(.*?)\s*$/.exec(line);
    if (heading) inside = heading[1] === wanted;
    else if (inside && /^```(?:sh|bash)\s*$/.test(line)) fence = [];
  }
  return out;
}

let clone = "";
let scratch = "";
let readme = "";
let build: string[] = [];
let install: string[] = [];
let installed = "";
let cargoBefore = "";
const failures: string[] = [];

function runBlock(block: string, label: string, cwd: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("MIZERO_")));
  return new Promise<boolean>((done) => {
    const child = spawn("sh", ["-c", `set -e\n${block}`], { cwd, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 570000);
    child.on("close", (status) => {
      clearTimeout(timer);
      if (status !== 0) failures.push(`${label} failed (${status}): ${stderr.slice(-600)}`);
      done(status === 0);
    });
  });
}

beforeAll(async () => {
  cargoBefore = listing(cargoBin);
  scratch = mkdtempSync(join(tmpdir(), "mizero-readme-"));
  clone = join(scratch, "clone");
  installed = join(scratch, "installed");
  mkdirSync(installed);
  execFileSync("git", ["clone", "--quiet", repo, clone], { stdio: "pipe" });
  readme = readFileSync(join(clone, "README.md"), "utf8");
  build = sections(readme, "Build");
  install = sections(readme, "Install");
  if (!build.length || !install.length) return;
  for (const [i, block] of build.entries()) if (!(await runBlock(block, `Build block ${i + 1}`, clone))) return;
  for (const [i, block] of install.entries()) {
    const rooted = block.replace(/--root\s+\S+/g, `--root '${installed}'`);
    if (!(await runBlock(rooted, `Install block ${i + 1}`, clone))) return;
  }
}, 590000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

const binary = () => join(installed, "bin", "mizero");

describe("the README alone builds, installs and runs", () => {
  test("the README has fenced sh commands under Build and Install", () => {
    expect(build.length).toBeGreaterThan(0);
    expect(install.length).toBeGreaterThan(0);
    expect(build.join("\n")).toContain("cargo build --release");
    expect(install.join("\n")).toMatch(/cargo install --path \. --root \S+/);
  });

  test("every Build and Install command ran verbatim, and ~/.cargo/bin is untouched", () => {
    expect(build.length + install.length).toBeGreaterThan(1);
    expect(existsSync(binary())).toBe(true);
    expect(failures).toEqual([]);
    expect(listing(cargoBin)).toBe(cargoBefore);
  });

  test("the installed mizero --version prints 0.1.0", () => {
    expect(existsSync(binary())).toBe(true);
    const r = spawnSync(binary(), ["--version"], { encoding: "utf8" });
    expect({ stdout: r.stdout, status: r.status }).toEqual({ stdout: "0.1.0\n", status: 0 });
  });

  test("mizero -p hi prints the scripted answer with a throwaway HOME and the fake server", async () => {
    const script: Step[] = [{ text: "Hello from the fake server." }];
    const h = await createHarness(script);
    try {
      const r = await h.run(["-p", "hi"], { bin: binary(), timeoutMs: 20000 });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "Hello from the fake server.\n", stderr: "", status: 0 });
      expect(h.server.requests).toHaveLength(1);
    } finally {
      await h.cleanup(join(repo, ".ril", "evidence", "S14", process.env.EVIDENCE_VERSION || "local", "T8", "answer"));
    }
  }, 40000);

  test("with no key it prints the no-key line and exits 1", async () => {
    const h = await createHarness([]);
    try {
      writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url }));
      const wrapper = join(h.root, "no-key.sh");
      writeFileSync(wrapper, `#!/bin/sh\nunset MIZERO_API_KEY\nexec '${binary()}' "$@"\n`);
      chmodSync(wrapper, 0o755);
      const r = await h.run(["-p", "hi"], { bin: wrapper, timeoutMs: 20000 });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "", stderr: NO_KEY, status: 1 });
      expect(h.server.requests).toHaveLength(0);
    } finally {
      await h.cleanup(join(repo, ".ril", "evidence", "S14", process.env.EVIDENCE_VERSION || "local", "T8", "no-key"));
    }
  }, 40000);

  test("the README names Rust and cargo and says Node is only for the test suite", () => {
    expect(readme).toMatch(/\bRust\b/);
    expect(readme).toMatch(/\bcargo\b/);
    expect(readme).toMatch(/Node[^\n]*\bonly\b[^\n]*(?:test|verify)|\bonly\b[^\n]*Node[^\n]*(?:test|verify)/i);
    expect(readme).toContain("npm run verify");
  });
});

describe("every runnable README command runs verbatim in a fresh clone", () => {
  const evidence = (name: string) => join(repo, ".ril", "evidence", "S14", process.env.EVIDENCE_VERSION || "local", "T3", name);
  const fakeReplies = (): Step[] => Array.from({ length: 60 }, (_, i) => ({ text: `fake reply ${i + 1}`, usage: { prompt_tokens: 100, completion_tokens: 5 } }));
  const withInstalled = (path: string | undefined) => `${join(installed, "bin")}:${path ?? ""}`;
  let h: Awaited<ReturnType<typeof createHarness>>;
  const results: { label: string; expected: number; status: number | null; stderr: string }[] = [];
  const screens: { label: string; exit: number; lines: string[] }[] = [];

  beforeAll(async () => {
    h = await createHarness(fakeReplies());
    const blocks = runnableBlocks(readme);
    if (!existsSync(binary())) return;
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("MIZERO_") && k !== "NO_COLOR" && k !== "FORCE_COLOR")),
      HOME: h.home,
      PATH: withInstalled(process.env.PATH),
    };
    for (const [i, block] of blocks.entries()) {
      const label = `block ${i + 1} (${block.kind}): ${block.text.split("\n")[0]}`;
      if (block.kind === "run") {
        const r = await new Promise<{ status: number | null; stderr: string }>((done) => {
          const child = spawn("sh", ["-c", `set -e\n${block.text}`], { cwd: h.work, env, stdio: ["ignore", "pipe", "pipe"] });
          let stderr = "";
          child.stdout.resume();
          child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
          const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
          child.on("close", (status) => {
            clearTimeout(timer);
            done({ status, stderr });
          });
        });
        results.push({ label, expected: block.exit, status: r.status, stderr: r.stderr });
      } else {
        const r = await drive(h, {
          bin: "env",
          args: ["TERM=xterm-256color", `PATH=${withInstalled(process.env.PATH)}`, "sh", "-c", block.text],
          cols: 100,
          rows: 30,
          timeoutMs: 20000,
          steps: [{ until: "❯ ", after: 400 }, { send: "/exit" }, { after: 300, send: "\r" }, { after: 600 }],
        });
        const bytes = Buffer.from(r.stdout).subarray(0, r.marks[0]).toString();
        const v = screen(bytes, 100, 30);
        while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
        screens.push({ label, exit: r.exit, lines: v.lines });
      }
    }
  }, 600000);

  afterAll(async () => {
    await h?.cleanup(evidence("blocks"));
  }, 30000);

  test("the README has runnable blocks at all", () => {
    expect(runnableBlocks(readme).length).toBeGreaterThan(0);
  });

  test("every sh run block exits as the README tags it", () => {
    expect(results.length).toBeGreaterThan(0);
    expect(results.filter((r) => r.status !== r.expected).map((r) => `${r.label}: exit ${r.status}, wanted ${r.expected}: ${r.stderr.slice(-300)}`)).toEqual([]);
  });

  test("every exit=1 block prints an error: line and nothing else on stderr", () => {
    const failing = results.filter((r) => r.expected === 1);
    expect(failing.length).toBeGreaterThan(0);
    expect(failing.filter((r) => !/^error: [^\n]+\n$/.test(r.stderr)).map((r) => r.label)).toEqual([]);
  });

  test("every tui block starts with the strip as its last rows and exits 0 on /exit", () => {
    expect(screens.length).toBeGreaterThan(0);
    for (const s of screens) {
      const n = s.lines.length;
      expect(s.exit, s.label).toBe(0);
      expect(s.lines[n - 4], s.label).toMatch(/^─+$/);
      expect(s.lines[n - 3]!.startsWith("❯"), s.label).toBe(true);
      expect(s.lines[n - 2], s.label).toMatch(/^─+$/);
      expect(s.lines[n - 1]!.trim().length, s.label).toBeGreaterThan(0);
    }
  });

  test("the tui block with --resume opens the earlier session", () => {
    const resumed = screens.filter((s) => /--resume/.test(s.label));
    expect(resumed.length).toBeGreaterThan(0);
    for (const s of resumed) expect(s.lines.join("\n"), s.label).toMatch(/resumed session \S+ · \d+ turns? · /);
  });

  test("the model was asked by the run blocks only and every request was a chat completion", () => {
    expect(h.server.requests.length).toBeGreaterThan(0);
    expect(h.server.requests.filter((r) => r.method !== "POST" || !r.path.endsWith("/chat/completions"))).toEqual([]);
  });
});
