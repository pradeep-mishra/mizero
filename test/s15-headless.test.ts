import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHarness } from "./harness";
import { cases, type Case } from "./golden/cases";
import { compare } from "./golden/compare";
import { allowKeptUserMessage } from "./golden/normalise";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rustBin = process.env.MIZERO_RUST_BIN || process.env.MIZERO_BIN!;
let tsBin = "";
const signalMarker = `sleep 61.${process.pid}`;

const waitFor = async (check: () => boolean, ms = 10000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};

const files = (dir: string, prefix = ""): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`])).sort() : [];

const mask = (text: string, h: Harness) =>
  text.split(h.canary).join("<key>").split(h.home).join("<home>").split(h.root).join("<root>").replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");

async function runCase(c: Case, bin: string) {
  const steps: Case["steps"] = JSON.parse(JSON.stringify(c.steps));
  const h = await createHarness(steps);
  for (const step of steps) for (const call of step.toolCalls ?? []) call.arguments = call.arguments.replaceAll("__MARKER__", signalMarker);
  try {
    const config = join(h.home, ".mizero", "config.json");
    writeFileSync(config, JSON.stringify({ baseURL: h.server.url, ...(c.noKey ? {} : { apiKey: h.canary }), cacheControl: c.cacheControl ?? false }));
    let wrapped = bin;
    if (c.noKey) {
      wrapped = join(h.root, "no-key.sh");
      writeFileSync(wrapped, `#!/bin/sh\nunset MIZERO_API_KEY\nexec '${bin}' "$@"\n`);
      chmodSync(wrapped, 0o755);
    }
    const args = c.args;
    let out: { stdout: string; stderr: string; status: number | null; signal: string | null };
    let pipeCode = "";
    if (c.reader) {
      const script = `'${wrapped}' ${args.map((a) => `'${a}'`).join(" ")} 2>"$0/err.txt" | ${c.reader}; echo "\${PIPESTATUS[0]}" >"$0/code.txt"`;
      const r = await h.run(["-c", script, h.work], { bin: "bash", timeoutMs: 20000 });
      pipeCode = readFileSync(join(h.work, "code.txt"), "utf8").trim();
      out = { stdout: r.stdout, stderr: readFileSync(join(h.work, "err.txt"), "utf8"), status: r.status, signal: r.signal };
    } else {
      const run = h.run(args, { bin: wrapped, timeoutMs: 30000 });
      if (c.signal) {
        await waitFor(() => (c.signal!.when === "request" ? h.server.requests.length === 1 : spawnSync("pgrep", ["-f", signalMarker]).status === 0));
        run.kill(c.signal.name);
      }
      out = await run;
    }
    const sessions = join(h.home, ".mizero", "sessions");
    const ids = existsSync(sessions) ? readdirSync(sessions) : [];
    const dir = join(sessions, ids[0] ?? "none");
    const text = (name: string) => (existsSync(join(dir, name)) ? mask(readFileSync(join(dir, name), "utf8"), h) : null);
    const ownHash = existsSync(join(dir, "transcript.json")) ? createHash("sha256").update(readFileSync(join(dir, "transcript.json"))).digest("hex") : "";
    const meta = text("meta.json")?.replace(/("transcriptHash": ")([0-9a-f]+)(")/, (_all, a, hash, z) => `${a}${hash === ownHash ? "<sha256 of its own transcript.json>" : hash}${z}`) ?? null;
    const outputs = Object.fromEntries(files(join(dir, "outputs")).map((name) => [name, readFileSync(join(dir, "outputs", name), "utf8")]));
    const result = {
      stdout: mask(out.stdout, h),
      stderr: mask(out.stderr, h),
      status: out.status,
      signal: out.signal,
      pipeCode,
      sessionCount: ids.length,
      requests: h.server.requests.map((q) => ({
        method: q.method,
        path: q.path,
        authorization: mask(String(q.headers.authorization ?? ""), h),
        contentType: q.headers["content-type"] ?? null,
        body: JSON.parse(mask(q.body, h) || "null"),
      })),
      files: files(dir),
      transcript: text("transcript.json"),
      lastGood: text("transcript.last_good.json"),
      meta,
      journal: (text("journal.jsonl") ?? "").split("\n").filter((l) => l),
      outputs,
    };
    return { result, context: { cwd: h.work } };
  } finally {
    spawnSync("pkill", ["-f", signalMarker]);
    await h.cleanup();
  }
}

async function both(c: Case, rust: string) {
  const a = await runCase(c, tsBin);
  const b = await runCase(c, rust);
  const typed = c.args[c.args.indexOf("-p") + 1]!;
  const expected = c.keptMessage ? allowKeptUserMessage(a.result, b.result, typed) : a.result;
  return compare(expected, b.result, a.context, b.context);
}

beforeAll(() => {
  if (process.env.MIZERO_TS_BIN) {
    tsBin = process.env.MIZERO_TS_BIN;
    return;
  }
  const built = spawnSync("node", [join(repo, "test", "golden", "build-ts.mjs")], { cwd: repo, encoding: "utf8", env: { ...process.env }, timeout: 600_000 });
  if (built.status !== 0) throw new Error(`build-ts.mjs exited ${built.status}: ${built.stderr || built.stdout}`);
  tsBin = built.stdout.trim().split("\n").pop()!;
}, 660_000);

afterAll(() => {});

describe("headless output is the TS output", () => {
  test.each(cases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const verdict = await both(c, rustBin);
    expect(verdict.equal ? "equal" : verdict.message).toBe("equal");
  }, 120000);
});

describe("the compare itself", () => {
  test("a case run on TS twice is equal to itself", async () => {
    const c = cases.find((x) => x.name === "success with a tool call as --json")!;
    const verdict = await both(c, tsBin);
    expect(verdict.equal ? "equal" : verdict.message).toBe("equal");
  }, 120000);

  test("a planted one-word difference in the Rust output makes a case fail", async () => {
    const holder = await createHarness();
    try {
      const planted = join(holder.root, "planted.sh");
      writeFileSync(planted, `#!/bin/sh\n'${rustBin}' "$@" | sed 's/files/FILES/'\n`);
      chmodSync(planted, 0o755);
      const c = cases.find((x) => x.name === "success with a tool call")!;
      const verdict = await both(c, planted);
      expect(verdict.equal).toBe(false);
    } finally {
      await holder.cleanup();
    }
  }, 120000);
});
