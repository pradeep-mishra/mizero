import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, test } from "vitest";
import { createHarness } from "./harness";
import { fileCases, type FileCase, type Mutation } from "./golden/cases";
import { compare } from "./golden/compare";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rustBin = process.env.MIZERO_RUST_BIN || process.env.MIZERO_BIN!;
let tsBin = "";

const list = (dir: string, prefix = ""): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`])).sort() : [];

const mask = (text: string, h: Harness) =>
  text.split(h.canary).join("<key>").split(h.home).join("<home>").split(h.root).join("<root>").replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");

const fill = (text: string, h: Harness) => text.split("__URL__").join(h.server.url).split("__KEY__").join(h.canary);

const sessionsOf = (h: Harness) => join(h.home, ".mizero", "sessions");
const idsOf = (h: Harness) => (existsSync(sessionsOf(h)) ? readdirSync(sessionsOf(h)).sort() : []);

function mutate(h: Harness, mutation: Mutation) {
  const config = join(h.home, ".mizero", "config.json");
  if (mutation === "config.json is a folder") {
    rmSync(config, { force: true });
    mkdirSync(config);
    return;
  }
  const dir = join(sessionsOf(h), idsOf(h).at(-1)!);
  if (mutation === "break transcript.json") writeFileSync(join(dir, "transcript.json"), '[{"role":"robot","content":"x"}]');
  if (mutation === "break both transcripts") {
    writeFileSync(join(dir, "transcript.json"), "[{");
    rmSync(join(dir, "transcript.last_good.json"), { force: true });
  }
  if (mutation === "unreadable meta.json") writeFileSync(join(dir, "meta.json"), "{not json");
}

async function runCase(c: FileCase, bin: string, plant = "") {
  const h = await createHarness(JSON.parse(JSON.stringify(c.steps)));
  try {
    const config = join(h.home, ".mizero", "config.json");
    const configText = c.config === undefined ? JSON.stringify({ baseURL: "__URL__", apiKey: "__KEY__", cacheControl: false }) : typeof c.config === "string" ? c.config : JSON.stringify(c.config);
    writeFileSync(config, fill(configText, h));
    for (const dir of c.dirs ?? []) mkdirSync(join(h.work, dir), { recursive: true });
    const runs = [];
    for (const [i, step] of c.runs.entries()) {
      if (step.before) mutate(h, step.before);
      const wrapper = join(h.root, `run-${i}.sh`);
      const exports = Object.entries(step.env ?? {}).map(([k, v]) => `export ${k}='${fill(v, h)}'\n`).join("");
      writeFileSync(wrapper, `#!/bin/sh\n${step.unsetKey ? "unset MIZERO_API_KEY\n" : ""}${exports}'${bin}' "$@"\ncode=$?\n${plant}exit $code\n`);
      chmodSync(wrapper, 0o755);
      const args = step.args.map((a) => (a === "__ID__" ? (idsOf(h)[0] ?? "none") : a));
      const r = await h.run(args, { bin: wrapper, timeoutMs: 30000 });
      runs.push({ stdout: mask(r.stdout, h), stderr: mask(r.stderr, h), status: r.status, signal: r.signal });
    }
    const sessions = idsOf(h).map((id) => {
      const dir = join(sessionsOf(h), id);
      const text = (name: string) => (existsSync(join(dir, name)) ? mask(readFileSync(join(dir, name), "utf8"), h) : null);
      const json = (name: string) => {
        const t = text(name);
        if (t === null) return null;
        try {
          return JSON.parse(t);
        } catch {
          return t;
        }
      };
      const meta = json("meta.json");
      const ownHash = existsSync(join(dir, "transcript.json")) ? createHash("sha256").update(readFileSync(join(dir, "transcript.json"))).digest("hex") : "";
      return {
        files: list(dir),
        transcript: text("transcript.json"),
        lastGood: text("transcript.last_good.json"),
        metaKeys: meta && typeof meta === "object" ? Object.keys(meta) : null,
        meta: meta && typeof meta === "object" ? { ...meta, transcriptHash: meta.transcriptHash === ownHash ? "<sha256 of its own transcript.json>" : meta.transcriptHash } : meta,
        journal: (text("journal.jsonl") ?? "").split("\n").filter((l) => l),
        outputs: Object.fromEntries(list(join(dir, "outputs")).map((name) => [name, mask(readFileSync(join(dir, "outputs", name), "utf8"), h)])),
        cwd: text("cwd"),
      };
    });
    const result = {
      runs,
      sessions,
      requests: h.server.requests.map((q) => ({
        method: q.method,
        path: q.path,
        authorization: mask(String(q.headers.authorization ?? ""), h),
        contentType: q.headers["content-type"] ?? null,
        body: JSON.parse(mask(q.body, h) || "null"),
      })),
    };
    return { result, context: { cwd: h.work } };
  } finally {
    await h.cleanup();
  }
}

async function both(c: FileCase, rust: string, plant = "") {
  const a = await runCase(c, tsBin);
  const b = await runCase(c, rust, plant);
  return compare(a.result, b.result, a.context, b.context);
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

describe("session files, config and resume equal the TS ones", () => {
  test.each(fileCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const verdict = await both(c, rustBin);
    expect(verdict.equal ? "equal" : verdict.message).toBe("equal");
  }, 120000);
});

describe("the compare itself", () => {
  test("a case run on TS twice is equal to itself", async () => {
    const c = fileCases.find((x) => x.name.startsWith("session files: two calls"))!;
    const verdict = await both(c, tsBin);
    expect(verdict.equal ? "equal" : verdict.message).toBe("equal");
  }, 120000);

  test("a renamed meta.json key in the Rust session makes the case fail", async () => {
    const c = fileCases.find((x) => x.name.startsWith("session files: two calls"))!;
    const plant = `sed -i '' 's/"trackedCwd"/"trackedDir"/' "$HOME"/.mizero/sessions/*/meta.json\n`;
    const verdict = await both(c, rustBin, plant);
    expect(verdict.equal).toBe(false);
    expect(verdict.equal ? "" : verdict.message).toContain("meta");
  }, 120000);
});
