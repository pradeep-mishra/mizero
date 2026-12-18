import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { createHarness } from "./harness";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NO_TTY = 'error: mizero needs an interactive terminal; for a one-shot run use mizero -p "your prompt"\n';
const NEEDS_PROMPT = 'error: -p needs a prompt, for example: mizero -p "count files here"\n';
const NEEDS_MODEL = "error: --model needs a model name\n";
const NEEDS_TERMINAL = "error: --confirm needs the interactive terminal\n";
const NO_KEY = "error: no API key: set apiKey in ~/.mizero/config.json or MIZERO_API_KEY\n";

async function withHarness<T>(body: (h: Awaited<ReturnType<typeof createHarness>>) => Promise<T>, name: string) {
  const h = await createHarness();
  const evidence = join(repo, ".ril", "evidence", "S16", process.env.EVIDENCE_VERSION || "local", "T2", name);
  try {
    return await body(h);
  } finally {
    const sessions = join(h.home, ".mizero", "sessions");
    if (existsSync(sessions))
      for (const id of readdirSync(sessions))
        for (const file of ["transcript.json", "journal.jsonl", "meta.json"])
          if (existsSync(join(sessions, id, file))) {
            mkdirSync(evidence, { recursive: true });
            cpSync(join(sessions, id, file), join(evidence, file));
          }
    await h.cleanup(evidence);
  }
}

describe("--version", () => {
  test("prints 0.1.0 and exits 0", () =>
    withHarness(async (h) => {
      const r = await h.run(["--version"]);
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "0.1.0\n", stderr: "", status: 0 });
      expect(h.server.requests).toHaveLength(0);
    }, "version"));

  test.each([
    [["--version", "extra"]],
    [["--version", "--nope"]],
    [["--nope", "--version"]],
    [["--model", "--version"]],
    [["-p", "--version"]],
    [["-p", "hi", "--confirm", "--version"]],
    [["--version", "-p"]],
  ])("%j prints the version before any usage error", (args) =>
    withHarness(async (h) => {
      const r = await h.run(args);
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "0.1.0\n", stderr: "", status: 0 });
      expect(h.server.requests).toHaveLength(0);
    }, "version-first"));
});

describe("usage errors print one error line, exit 1 and make no request", () => {
  const cases: [string, string[], string][] = [
    ["-p with no prompt", ["-p"], NEEDS_PROMPT],
    ["-p then a flag as the prompt", ["-p", "--json"], NEEDS_PROMPT],
    ["-p then a dash word", ["-p", "-x"], NEEDS_PROMPT],
    ["-p --model", ["-p", "--model"], NEEDS_MODEL],
    ["--model alone", ["--model"], NEEDS_MODEL],
    ["--model with an empty value", ["--model", ""], NEEDS_MODEL],
    ["--model with a dash value", ["--model", "-x"], NEEDS_MODEL],
    ["-p hi --model at the end", ["-p", "hi", "--model"], NEEDS_MODEL],
    ["--model error comes before --confirm", ["-p", "hi", "--confirm", "--model"], NEEDS_MODEL],
    ["-p with --confirm", ["-p", "hi", "--confirm"], NEEDS_TERMINAL],
    ["--confirm before -p", ["--confirm", "-p", "hi"], NEEDS_TERMINAL],
    ["-p with an unknown short flag", ["-p", "hi", "-x"], "error: unknown flag: -x\n"],
    ["-p with an unknown long flag", ["-p", "hi", "--nope"], "error: unknown flag: --nope\n"],
    ["unknown flag named before -p", ["--nope", "-p", "hi"], "error: unknown flag: --nope\n"],
    ["no arguments and no TTY", [], NO_TTY],
    ["--nope without -p is not a flag error", ["--nope"], NO_TTY],
    ["--confirm without -p and no TTY", ["--confirm"], NO_TTY],
    ["--json without -p and no TTY", ["--json"], NO_TTY],
    ["--resume without -p and no TTY", ["--resume"], NO_TTY],
    ["a bare word without -p and no TTY", ["hello"], NO_TTY],
  ];
  test.each(cases)("%s", (name, args, line) =>
    withHarness(async (h) => {
      const r = await h.run(args);
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "", stderr: line, status: 1 });
      expect(h.server.requests).toHaveLength(0);
    }, "usage"));
});

describe("config failures reach the person as one line", () => {
  const withKeylessBin = (h: Awaited<ReturnType<typeof createHarness>>) => {
    const real = process.env.MIZERO_BIN!;
    const wrapper = join(h.root, "keyless.sh");
    writeFileSync(wrapper, `#!/bin/sh\nunset MIZERO_API_KEY\nexec "${real}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    return wrapper;
  };
  const writeConfig = (h: Awaited<ReturnType<typeof createHarness>>, text: string) => writeFileSync(join(h.home, ".mizero", "config.json"), text);

  test("no key anywhere: the no-key line, exit 1, no request", () =>
    withHarness(async (h) => {
      writeConfig(h, JSON.stringify({ baseURL: h.server.url, cacheControl: false }));
      const r = await h.run(["-p", "hi"], { bin: withKeylessBin(h) });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "", stderr: NO_KEY, status: 1 });
      expect(h.server.requests).toHaveLength(0);
    }, "no-key"));

  test("an apiKey reference to an unset variable names it", () =>
    withHarness(async (h) => {
      writeConfig(h, JSON.stringify({ baseURL: h.server.url, apiKey: "$MIZERO_T2_UNSET_KEY", cacheControl: false }));
      const r = await h.run(["-p", "hi"], { bin: withKeylessBin(h) });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({
        stdout: "",
        stderr: "error: no API key: set $MIZERO_T2_UNSET_KEY, apiKey in ~/.mizero/config.json or MIZERO_API_KEY\n",
        status: 1,
      });
      expect(h.server.requests).toHaveLength(0);
    }, "no-key-reference"));

  test("invalid JSON in the config file names the path", () =>
    withHarness(async (h) => {
      writeConfig(h, "{oops");
      const r = await h.run(["-p", "hi"]);
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "", stderr: `error: invalid JSON in ${join(h.home, ".mizero", "config.json")}\n`, status: 1 });
      expect(h.server.requests).toHaveLength(0);
    }, "invalid-json"));

  test("a config file holding an array is invalid JSON too", () =>
    withHarness(async (h) => {
      writeConfig(h, "[]");
      const r = await h.run(["-p", "hi"]);
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "", stderr: `error: invalid JSON in ${join(h.home, ".mizero", "config.json")}\n`, status: 1 });
    }, "invalid-json-array"));

  test("an unknown provider is named", () =>
    withHarness(async (h) => {
      writeConfig(h, JSON.stringify({ baseURL: h.server.url, apiKey: "k", provider: "x" }));
      const r = await h.run(["-p", "hi"]);
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "", stderr: "error: unknown provider: x\n", status: 1 });
      expect(h.server.requests).toHaveLength(0);
    }, "unknown-provider"));

  test("cacheControl that is not a boolean is refused", () =>
    withHarness(async (h) => {
      writeConfig(h, JSON.stringify({ baseURL: h.server.url, apiKey: "k", cacheControl: "yes" }));
      const r = await h.run(["-p", "hi"]);
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "", stderr: "error: cacheControl must be true or false\n", status: 1 });
    }, "cache-control"));

  test("an unreadable config file says it cannot be read", () =>
    withHarness(async (h) => {
      const path = join(h.home, ".mizero", "config.json");
      writeConfig(h, "{}");
      chmodSync(path, 0o000);
      const r = await h.run(["-p", "hi"]);
      chmodSync(path, 0o600);
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "", stderr: `error: cannot read ${path}\n`, status: 1 });
    }, "cannot-read"));
});

describe("dependencies", () => {
  test("cargo metadata lists exactly the four crates, each pinned with =", () => {
    const r = spawnSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], { cwd: repo, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const root = JSON.parse(r.stdout).packages.find((p: { name: string }) => p.name === "mizero");
    expect(root).toBeDefined();
    const deps: { name: string; req: string; kind: string | null }[] = root.dependencies;
    expect(deps.map((d) => d.name).sort()).toEqual(["serde_json", "ureq", "unicode-segmentation", "unicode-width"].sort());
    for (const d of deps) {
      expect(d.kind, d.name).toBeNull();
      expect(d.req.startsWith("="), `${d.name} ${d.req}`).toBe(true);
    }
    expect(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version).toBe(root.version);
  });
});
