import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHarness } from "./harness";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const goldenDir = join(repo, "test", "golden");
const buildScript = join(goldenDir, "build-ts.mjs");
const captureRunner = join(goldenDir, "capture", "run.mjs");
const GOLDEN_FILES = readdirSync(join(goldenDir, "capture"))
  .filter((name) => name.endsWith(".capture.mjs"))
  .map((name) => name.slice(0, -".capture.mjs".length))
  .sort();

const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
const loadModule = async (name: string) => (await import(`./golden/${name}.ts`)) as Record<string, (...args: any[]) => any>;
const golden = (name: string) => JSON.parse(readFileSync(join(goldenDir, `${name}.json`), "utf8"));
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));

let treeRoot = "";
let tsBin = "";
let builtHere = "";

const runNode = (args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn("node", args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr });
    });
  });

beforeAll(async () => {
  const given = process.env.GOLDEN_TS_DIR;
  const result = await runNode([buildScript], { ...process.env }, 600_000);
  if (result.status !== 0) throw new Error(`build-ts.mjs exited ${result.status}: ${result.stderr || result.stdout}`);
  tsBin = result.stdout.trim().split("\n").pop()!;
  treeRoot = dirname(dirname(tsBin));
  if (!given) builtHere = treeRoot;
}, 660_000);

afterAll(() => {
  if (builtHere) rmSync(builtHere, { recursive: true, force: true });
});

describe("build-ts.mjs", () => {
  test("returns a working bin/mizero built from the eb77c45 archive", () => {
    expect(existsSync(tsBin)).toBe(true);
    expect(statSync(tsBin).isFile()).toBe(true);
    expect(treeRoot.startsWith(repo)).toBe(false);
    expect(readFileSync(join(treeRoot, "package.json"), "utf8")).toBe(git("show", "eb77c45:package.json").stdout);
    expect(readFileSync(join(treeRoot, "src", "cli.ts"), "utf8")).toBe(git("show", "eb77c45:src/cli.ts").stdout);
    expect(readFileSync(join(treeRoot, "src", "headless.ts"), "utf8")).toBe(git("show", "eb77c45:src/headless.ts").stdout);
    expect(existsSync(join(treeRoot, "dist", "cli.js"))).toBe(true);
    expect(existsSync(join(treeRoot, "node_modules", ".bin", "vitest"))).toBe(true);
  });

  test("a fresh build with no GOLDEN_TS_DIR extracts the eb77c45 archive, installs, builds and runs --version", async () => {
    const env = { ...process.env };
    delete env.GOLDEN_TS_DIR;
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("mizero-golden-"));
    const built = await runNode([buildScript], env, 600_000);
    expect(built.status, built.stderr).toBe(0);
    const bin = built.stdout.trim().split("\n").pop()!;
    const root = dirname(dirname(bin));
    expect(before.includes(basename(root)), `${root} existed before the build`).toBe(false);
    try {
      expect(readFileSync(join(root, "package.json"), "utf8")).toBe(git("show", "eb77c45:package.json").stdout);
      expect(readFileSync(join(root, "src", "headless.ts"), "utf8")).toBe(git("show", "eb77c45:src/headless.ts").stdout);
      expect(existsSync(join(root, "dist", "cli.js"))).toBe(true);
      expect(existsSync(join(root, "node_modules", ".bin", "vitest"))).toBe(true);
      const version = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 30_000 });
      expect(version.stdout.trim()).toBe("0.1.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 660_000);

  test("reuses a ready tree named by GOLDEN_TS_DIR without touching the network", () => {
    const again = spawnSync("node", [buildScript], {
      cwd: repo,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, GOLDEN_TS_DIR: treeRoot, npm_config_registry: "http://127.0.0.1:1", npm_config_fetch_retries: "0" },
    });
    expect(again.status).toBe(0);
    expect(again.stdout.trim().split("\n").pop()).toBe(tsBin);
  });

  test("an unreachable registry prints the golden line and exits 2 and leaves no folder behind", () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("mizero-golden-")).sort();
    const cache = mkdtempSync(join(tmpdir(), "mizero-emptycache-"));
    const env: Record<string, string | undefined> = { ...process.env, npm_config_registry: "http://127.0.0.1:1", npm_config_fetch_retries: "0", npm_config_cache: cache };
    delete env.GOLDEN_TS_DIR;
    const failed = spawnSync("node", [buildScript], { cwd: repo, encoding: "utf8", timeout: 120_000, env });
    rmSync(cache, { recursive: true, force: true });
    expect(failed.status).toBe(2);
    expect(failed.stdout + failed.stderr).toContain("golden: registry unreachable");
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("mizero-golden-")).sort()).toEqual(before);
  }, 150_000);

  test("--version prints 0.1.0 and exits 0 on the TypeScript build at the golden commit and on the Rust build", async () => {
    const rustBin = process.env.MIZERO_RUST_BIN;
    expect(rustBin, "MIZERO_RUST_BIN names the Rust binary (npm run verify and verify:rust set it)").toBeTruthy();
    expect(rustBin).not.toBe(tsBin);
    expect(readFileSync(rustBin!).subarray(0, 2).toString()).not.toBe("#!");
    const h = await createHarness();
    try {
      for (const bin of [tsBin, rustBin!]) {
        const r = await h.run(["--version"], { bin });
        expect({ bin, stdout: r.stdout, status: r.status }).toEqual({ bin, stdout: "0.1.0\n", status: 0 });
      }
    } finally {
      await h.cleanup();
    }
  });
});

describe("normalise", () => {
  const norm = async (text: string, context?: { cwd?: string; pids?: number[] }) => (await loadModule("normalise")).normalise(text, context) as string;

  test("session ids become a marker and near misses stay", async () => {
    expect(await norm("session 20261218-120304-ab12 done")).toBe("session <id> done");
    expect(await norm("a 20261218-120304-ab12 b 19990101-000000-ffff")).toBe("a <id> b <id>");
    for (const near of ["20261218-120304-abcg", "2026121-120304-ab12", "20261218-12030-ab12", "20261218-120304-ab123x", "20261218-120304-AB12"])
      expect(await norm(`id ${near} end`)).toBe(`id ${near} end`);
  });

  test("ISO timestamps become a marker and other date shapes stay", async () => {
    expect(await norm('{"t":"2026-12-18T12:03:04.567Z","type":"start"}')).toBe('{"t":"<ts>","type":"start"}');
    expect(await norm("at 2026-12-18T12:03:04Z ok")).toBe("at <ts> ok");
    for (const near of ["2026-12-18 12:03:04", "2026-12-18T12:03", "12:03:04.567Z", "released 2026-12-18"]) expect(await norm(near)).toBe(near);
  });

  test("the prompt date becomes a marker and a date anywhere else stays", async () => {
    expect(await norm("- Date: 2026-12-18\n- Model: m")).toBe("- Date: <date>\n- Model: m");
    expect(await norm("- Date: 2026-12-18\n- Model: 2026-12-18")).toBe("- Date: <date>\n- Model: 2026-12-18");
    expect(await norm("Date: soon")).toBe("Date: soon");
  });

  test("exit lines lose only the seconds", async () => {
    expect(await norm("hi\n[exit 0, 0.1s]")).toBe("hi\n[exit 0, <s>s]");
    expect(await norm("[exit 3, 12.5s]")).toBe("[exit 3, <s>s]");
    expect(await norm("[exit SIGTERM, 2s]")).toBe("[exit SIGTERM, <s>s]");
    expect(await norm("[exit 0, 0s]")).toBe("[exit 0, <s>s]");
    expect(await norm("[exit 3, 5s]")).not.toBe(await norm("[exit 4, 5s]"));
    expect(await norm("[exit 0, 2.0s]")).toBe("[exit 0, <s>.0s]");
    for (const near of ["exit 3, 5s", "[killed after 5s timeout]", "[exit 0]", "[exit 3, 5 s]", "took 5s"]) expect(await norm(near)).toBe(near);
  });

  test("tool_end and journal tool lines lose only the seconds value", async () => {
    const end = '{"type":"tool_end","id":"c1","output":"x","exit":0,"seconds":0.1,"killed":false}';
    expect(await norm(end)).toBe('{"type":"tool_end","id":"c1","output":"x","exit":0,"seconds":<s>,"killed":false}');
    const tool = '{"t":"2026-12-18T12:03:04.567Z","type":"tool","id":"c1","command":"ls","exit":0,"seconds":12.5,"killed":false,"output":"o"}';
    expect(await norm(tool)).toBe('{"t":"<ts>","type":"tool","id":"c1","command":"ls","exit":0,"seconds":<s>,"killed":false,"output":"o"}');
    expect(await norm('{"type":"tool_end","seconds":2.0}')).toBe('{"type":"tool_end","seconds":<s>.0}');
    expect(await norm('{"type":"tool_end","exit":1,"seconds":2}')).not.toBe(await norm('{"type":"tool_end","exit":0,"seconds":2}'));
    for (const near of ['{"type":"retry","attempt":1,"waitMs":1500}', '{"type":"usage","input":310,"seconds":7}', '{"type":"tool_start","seconds":3}'])
      expect(await norm(near)).toBe(near);
  });

  test("the status note loses only its elapsed time", async () => {
    expect(await norm("[mizero] turn 3 · context 48.2k/400k · in 310k out 9k · 4m12s")).toBe("[mizero] turn 3 · context 48.2k/400k · in 310k out 9k · <elapsed>");
    expect(await norm("[mizero] turn 1 · context 0/400k · in 0 out 0 · 7s\n")).toBe("[mizero] turn 1 · context 0/400k · in 0 out 0 · <elapsed>\n");
    expect(await norm("[mizero] turn 3 · context 48.3k/400k · in 310k out 9k · 4s")).not.toBe(await norm("[mizero] turn 3 · context 48.2k/400k · in 310k out 9k · 4s"));
    expect(await norm("[mizero] turn 3 · context 48.2k/400k · in 310k out 9k · 4s")).not.toBe(await norm("[mizero] turn 4 · context 48.2k/400k · in 310k out 9k · 4s"));
    for (const near of ["it took 4m12s", "turn 3 · context 48.2k/400k · in 310k out 9k · 4m12s"]) expect(await norm(near)).toBe(near);
  });

  test("retry lines lose only the jitter wait", async () => {
    expect(await norm("retry 1 in <1s\nretry 2 in 2s\nretry 4 in 5s\n")).toBe("retry 1 in <wait>s\nretry 2 in <wait>s\nretry 4 in <wait>s\n");
    expect(await norm("retry 3 in 2s")).not.toBe(await norm("retry 2 in 2s"));
    for (const near of ["retry 2 of 4 in 3s", "retrying (attempt 2)", "retry in 2s", "retry 2 in 2 s"]) expect(await norm(near)).toBe(near);
  });

  test("the working folder becomes a marker only at a path boundary", async () => {
    const context = { cwd: "/tmp/run-1/work" };
    expect(await norm("cwd: /tmp/run-1/work\nin /tmp/run-1/work/sub and /tmp/run-1/work.", context)).toBe("cwd: <cwd>\nin <cwd>/sub and <cwd>.");
    for (const near of ["/tmp/run-1/work2", "/tmp/run-1/workshop", "/tmp/run-1/other", "/tmp/run-1"]) expect(await norm(near, context)).toBe(near);
    expect(await norm("/tmp/run-1/work", {})).toBe("/tmp/run-1/work");
  });

  test("a named process id becomes a marker only in a temp file name and every other number stays", async () => {
    const context = { pids: [4242] };
    expect(await norm("open 'transcript.json.4242.tmp' and out.4242.tmp, pid 4242, 4243, 14242, 42420, x.4242.tmpl, x.14242.tmp", context)).toBe(
      "open 'transcript.json.<pid>.tmp' and out.<pid>.tmp, pid 4242, 4243, 14242, 42420, x.4242.tmpl, x.14242.tmp",
    );
    expect(await norm("context 900/400k · in 900 out 900", { pids: [900] })).toBe("context 900/400k · in 900 out 900");
    expect(await norm("out.4242.tmp", {})).toBe("out.4242.tmp");
  });

  test("every other digit, path, word and byte is left alone", async () => {
    const plain = "total 12\n-rw-r--r-- 1 u g 4096 Dec 18 file.txt\nhttps://x.y/z?q=7 /usr/bin/env 3.14 1e5 [exit]\nretry\n\ttabs  and\r\nCRLF é€😀\n";
    expect(await norm(plain, { cwd: "/nowhere", pids: [99999999] })).toBe(plain);
    const json = '{"type":"usage","input":310,"output":9,"cachedInput":0}\n{"type":"done","reply":"ok 12.5"}\n';
    expect(await norm(json)).toBe(json);
  });
});

describe("compare", () => {
  type Context = { cwd?: string; pids?: number[] };
  const compareOf = async (a: unknown, b: unknown, context?: Context, other?: Context) =>
    (await loadModule("compare")).compare(a, b, context, other) as { equal: boolean; path?: string; message?: string };

  test("two results equal after normalisation pass", async () => {
    const ts = { stdout: "ok\n", stderr: "$ ls\nretry 1 in <1s\n", status: 0, files: { "meta.json": '{"id":"20261218-120304-ab12"}' } };
    const rust = { stdout: "ok\n", stderr: "$ ls\nretry 1 in 2s\n", status: 0, files: { "meta.json": '{"id":"20270101-000000-ffff"}' } };
    expect(await compareOf(ts, rust)).toEqual({ equal: true });
    expect(await compareOf(["a", 1, null, { k: [true] }], ["a", 1, null, { k: [true] }])).toEqual({ equal: true });
  });

  test("two differing results name the first difference by path", async () => {
    const ts = { stdout: "ok\n", stderr: "", status: 0, files: { "t.json": "[]", "u.json": "x" } };
    const first = await compareOf(ts, { ...ts, status: 1 });
    expect(first.equal).toBe(false);
    expect(first.path).toBe("status");
    expect(first.message).toContain("status");
    const nested = await compareOf(ts, { ...ts, files: { "t.json": "[]", "u.json": "y" } });
    expect(nested.path).toBe("files.u.json");
    expect(nested.message).toMatch(/files\.u\.json/);
    const both = await compareOf({ a: "1", b: "2" }, { a: "x", b: "y" });
    expect(both.path).toBe("a");
  });

  test("strings differing after normalisation report where the text diverges", async () => {
    const result = await compareOf({ stderr: "line one\nline two\n" }, { stderr: "line one\nline 2wo\n" });
    expect(result.equal).toBe(false);
    expect(result.path).toBe("stderr");
    expect(result.message).toContain("line 2wo");
    expect(result.message).toContain("line two");
  });

  test("differences normalisation must not hide stay visible", async () => {
    expect((await compareOf({ s: "[exit 0, 2s]" }, { s: "[exit 0, 2.0s]" })).equal).toBe(false);
    expect((await compareOf({ s: "[exit 1, 2s]" }, { s: "[exit 0, 2s]" })).equal).toBe(false);
    expect((await compareOf({ s: "model a" }, { s: "model b" })).equal).toBe(false);
    expect((await compareOf({ s: "a\n" }, { s: "a\nextra\n" })).equal).toBe(false);
    expect((await compareOf({ status: 0 }, { status: 1 })).equal).toBe(false);
  });

  test("key order, array length and value types all count", async () => {
    expect((await compareOf({ a: 1, b: 2 }, { b: 2, a: 1 })).equal).toBe(false);
    expect((await compareOf([1, 2], [1, 2, 3])).equal).toBe(false);
    expect((await compareOf({ n: 1 }, { n: "1" })).equal).toBe(false);
    expect((await compareOf({ n: null }, { n: 0 })).equal).toBe(false);
    expect((await compareOf({ a: 1 }, { a: 1, b: 2 })).equal).toBe(false);
  });

  test("each side is normalised with its own context", async () => {
    const ts = { s: "in /tmp/ts-1/work" };
    const rust = { s: "in /tmp/rust-9/work" };
    expect(await compareOf(ts, rust, { cwd: "/tmp/ts-1/work" }, { cwd: "/tmp/rust-9/work" })).toEqual({ equal: true });
    expect((await compareOf(ts, rust, { cwd: "/tmp/ts-1/work" })).equal).toBe(false);
    expect(await compareOf({ s: "open 'a.11.tmp'" }, { s: "open 'a.22.tmp'" }, { pids: [11] }, { pids: [22] })).toEqual({ equal: true });
    expect((await compareOf({ s: "open 'a.11.tmp'" }, { s: "open 'a.22.tmp'" })).equal).toBe(false);
    expect((await compareOf({ s: "context 900/400k" }, { s: "context 901/400k" }, { pids: [900] }, { pids: [901] })).equal).toBe(false);
  });
});

describe("allowKeptUserMessage", () => {
  type Session = { files: string[]; transcript: string | null; meta: string | null; journal: string[]; stdout: string };
  const typed = "go";
  const user = (content: string) => ({ role: "user", content });
  const assistant = { role: "assistant", content: "reply" };
  const tool = { role: "tool", toolCallId: "call_1", content: "ok" };
  const render = (list: unknown[]) => JSON.stringify(list, null, 2);
  const meta = (hash: string, extra = "") => `{\n  "id": "<id>",\n  "transcriptHash": ${hash}${extra}\n}`;
  const placeholder = '"<sha256 of its own transcript.json>"';
  const later = (list: unknown[]): Session => ({ files: ["journal.jsonl", "meta.json", "transcript.json"], transcript: render(list), meta: meta(placeholder), journal: ['{"type":"start"}', '{"type":"end"}'], stdout: "" });
  const missing: Session = { files: ["journal.jsonl", "meta.json"], transcript: null, meta: meta('""'), journal: ['{"type":"start"}', '{"type":"end"}'], stdout: "" };
  const firstKept = (list: unknown[]): Session => ({ ...later(list) });
  const verdict = async (ts: Session, rust: Session, text = typed) => {
    const adjusted = (await loadModule("normalise")).allowKeptUserMessage(ts, rust, text) as Session;
    return (await loadModule("compare")).compare(adjusted, rust).equal as boolean;
  };
  const base = [user("earlier"), assistant];

  test("equal sessions pass", async () => {
    expect(await verdict(later(base), later(base))).toBe(true);
    expect(await verdict(missing, missing)).toBe(true);
  });

  test("Rust equal to TS plus one final user message equal to the typed text passes", async () => {
    expect(await verdict(later(base), later([...base, user(typed)]))).toBe(true);
  });

  test("TS missing against Rust exactly the typed message passes, with the file entry and the own-hash transcriptHash", async () => {
    expect(await verdict(missing, firstKept([user(typed)]))).toBe(true);
  });

  test("each of these differences still fails", async () => {
    const cases: [string, Session, Session][] = [
      ["a different text", later(base), later([...base, user("other")])],
      ["a different text on a first turn", missing, firstKept([user("other")])],
      ["two extra messages", later(base), later([...base, user(typed), user(typed)])],
      ["an extra assistant message", later(base), later([...base, assistant])],
      ["an extra tool message", later(base), later([...base, tool])],
      ["the typed message then an assistant message", later(base), later([...base, user(typed), assistant])],
      ["an extra message not last", later(base), later([base[0], user(typed), base[1]])],
      ["a longer Rust list against a missing TS file", missing, firstKept([user(typed), assistant])],
      ["two typed messages against a missing TS file", missing, firstKept([user(typed), user(typed)])],
      ["an empty Rust list against a missing TS file", missing, firstKept([])],
      ["the typed message with an extra key", later(base), later([...base, { ...user(typed), extra: 1 }])],
      ["the typed message as an assistant message", later(base), later([...base, { role: "assistant", content: typed }])],
      ["a changed earlier message", later(base), later([user("changed"), assistant, user(typed)])],
      ["a Rust transcript that is not pretty-printed", later(base), { ...later([...base, user(typed)]), transcript: JSON.stringify([...base, user(typed)]) }],
      ["a different meta.json key", missing, { ...firstKept([user(typed)]), meta: meta(placeholder, ',\n  "model": "x"') }],
      ["a different meta.json value", missing, { ...firstKept([user(typed)]), meta: meta(placeholder).replace("<id>", "<other>") }],
      ["a Rust hash that is not its own", missing, { ...firstKept([user(typed)]), meta: meta('"abc123"') }],
      ["an extra journal line", missing, { ...firstKept([user(typed)]), journal: ['{"type":"start"}', '{"type":"retry"}', '{"type":"end"}'] }],
      ["an extra file", missing, { ...firstKept([user(typed)]), files: ["journal.jsonl", "meta.json", "transcript.json", "transcript.last_good.json"] }],
      ["a different stdout", later(base), { ...later([...base, user(typed)]), stdout: "x" }],
      ["the file entry and the hash allowed on a later turn", later(base), { ...later([...base, user(typed)]), files: ["journal.jsonl", "meta.json", "transcript.json", "extra"] }],
    ];
    for (const [name, ts, rust] of cases) expect([name, await verdict(ts, rust)]).toEqual([name, false]);
  });

  test("a transcript.json entry on a case that is not routed through the step fails", async () => {
    const compare = (await loadModule("compare")).compare;
    expect(compare(missing, firstKept([user(typed)])).equal).toBe(false);
    expect(compare(later(base), later([...base, user(typed)])).equal).toBe(false);
  });
});

describe("removeCodeColour", () => {
  const E = "\x1b[";
  const source = ["Intro", "```rs", "let n = 1; // note", "```", "after"].join("\n");
  const strip = async (rows: string[], from = source) => (await loadModule("normalise")).removeCodeColour(rows, from) as string[];

  test("the eight openers and their 39 go from a row that holds fenced text", async () => {
    const rows = [
      `  ${E}2m\u2502 ${E}22m${E}35mlet${E}39m n = ${E}33m1${E}39m; ${E}90m// note${E}39m`,
      `  ${E}2m\u2502 ${E}22m${E}31mlet${E}39m ${E}32mn${E}39m ${E}36m=${E}39m ${E}38;5;63m1${E}39m${E}38;5;111m;${E}39m`,
    ];
    expect(await strip(rows)).toEqual([`  ${E}2m\u2502 ${E}22mlet n = 1; // note`, `  ${E}2m\u2502 ${E}22mlet n = 1;`]);
  });

  test("a row outside the fence keeps every code, even when it shares the gutter prefix", async () => {
    const rows = [`${E}32mIntro${E}39m`, `  ${E}2m\u2502 ${E}22m${E}32mother output${E}39m`, `${E}35mafter${E}39m`];
    expect(await strip(rows)).toEqual(rows);
  });

  test("the gutter, SGR 34, SGR 0 and other colours stay on a fenced row", async () => {
    const row = `  ${E}2m\u2502 ${E}22m${E}34mlet${E}39m ${E}0mn${E}38;5;62m = 1${E}94m`;
    expect(await strip([row])).toEqual([row.replace(`${E}39m`, "")]);
  });

  test("a wrapped fragment of a fenced line counts and an unrelated row does not", async () => {
    const rows = [`  \u2502 ${E}33m1${E}39m; // note`, `  \u2502 ${E}33m1${E}39m; // other`];
    expect(await strip(rows)).toEqual(["  \u2502 1; // note", rows[1]]);
  });

  test("a fenced line with an ESC byte is known by its shown form", async () => {
    const raw = ["```", "a\x1b[31mb", "```"].join("\n");
    expect(await strip([`  \u2502 a^[[${E}33m31m${E}39mb`], raw)).toEqual(["  \u2502 a^[[31mb"]);
  });

  test("a redraw stream with carriage returns and cursor moves is cleaned row by row", async () => {
    const stream = `${E}2K  para ${E}32mword${E}39m${E}1B\r${E}2K  ${E}2m\u2502 ${E}22m${E}35mlet${E}39m n = 1;${E}1B\r${E}2K  ${E}2m\u2502 ${E}22m${E}34mlet${E}39m`;
    const cleaned = (await loadModule("normalise")).removeCodeColourText(stream, source) as string;
    expect(cleaned).toBe(`${E}2K  para ${E}32mword${E}39m${E}1B\r${E}2K  ${E}2m\u2502 ${E}22mlet n = 1;${E}1B\r${E}2K  ${E}2m\u2502 ${E}22m${E}34mlet`);
  });

  test("a row without the gutter that only shares words with a fenced line keeps every code", async () => {
    const wide = ["```", "alpha beta gamma", "see (https://e.com/omega)", "```"].join("\n");
    const rows = [`     ${E}32mgamma${E}39m`, `  (${E}36mhttps://e.com/omega${E}39m)`, `${E}32malpha beta gamma${E}39m`];
    expect(await strip(rows, wide)).toEqual([rows[0], rows[1], "alpha beta gamma"]);
  });

  test("a fence-first row that starts with the assistant bullet and the gutter is cleaned", async () => {
    expect(await strip([`\u25cf ${E}2m\u2502 ${E}22m${E}35mlet${E}39m n = 1; // note`])).toEqual([`\u25cf ${E}2m\u2502 ${E}22mlet n = 1; // note`]);
  });

  test("no fence in the source removes nothing", async () => {
    const rows = [`${E}35mlet${E}39m n = 1`];
    expect(await strip(rows, "let n = 1")).toEqual(rows);
  });
});

describe("capture", () => {
  const runCapture = (out: string) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn("node", [captureRunner, treeRoot, out], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
      child.on("close", (status) => {
        clearTimeout(timer);
        done({ status, stdout, stderr });
      });
    });
  const outputs: string[] = [];
  const fresh = () => {
    const out = mkdtempSync(join(tmpdir(), "mizero-capture-"));
    outputs.push(out);
    return out;
  };
  afterAll(() => outputs.forEach((out) => rmSync(out, { recursive: true, force: true })));

  test("the capture files run inside the extracted tree and rewrite the committed test/golden/*.json byte for byte, twice", async () => {
    const first = fresh();
    const second = fresh();
    const a = await runCapture(first);
    expect(a.status, a.stdout + a.stderr).toBe(0);
    const b = await runCapture(second);
    expect(b.status, b.stdout + b.stderr).toBe(0);
    const names = readdirSync(first).sort();
    expect(names).toEqual(GOLDEN_FILES.map((name) => `${name}.json`));
    expect(readdirSync(second).sort()).toEqual(names);
    for (const name of names) {
      const one = readFileSync(join(first, name));
      expect(one.length, name).toBeGreaterThan(2);
      expect(readFileSync(join(second, name)).equals(one), `${name} differs between two runs`).toBe(true);
      expect(readFileSync(join(goldenDir, name)).equals(one), `${name} differs from the committed file`).toBe(true);
    }
    expect(readdirSync(goldenDir).filter((name) => name.endsWith(".json")).sort()).toEqual(names);
  }, 660_000);

  test("the capture run wrote nothing into the repo and the committed files end in one newline", () => {
    expect(existsSync(join(repo, "test", "golden", "node_modules"))).toBe(false);
    for (const name of GOLDEN_FILES) {
      const text = readFileSync(join(goldenDir, `${name}.json`), "utf8");
      expect(text.endsWith("}\n") || text.endsWith("]\n"), name).toBe(true);
      expect(() => JSON.parse(text), name).not.toThrow();
    }
  });
});

describe("golden data", () => {
  const SHA_MILLION_A = "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0";

  test("status: format_tokens and the status line are the TypeScript values", () => {
    const status = golden("status");
    const tokens = new Map<number, string>(status.formatTokens.map((c: { count: number; text: string }) => [c.count, c.text]));
    expect([999, 1000, 1250, 1500, 48200, 48250, 400000].map((n) => tokens.get(n))).toEqual(["999", "1k", "1.3k", "1.5k", "48.2k", "48.3k", "400k"]);
    const lines = status.statusLine.map((c: { text: string }) => c.text);
    expect(lines).toContain("[mizero] turn 3 · context 48.2k/400k · in 310k out 9k · 4m12s");
    expect(lines.some((line: string) => /· 7s$/.test(line))).toBe(true);
    expect(status.statusLine.length).toBeGreaterThanOrEqual(6);
  });

  test("jsnum: whole seconds are written without a decimal point and ties round up", () => {
    const jsnum = golden("jsnum");
    const text = new Map<number, string>(jsnum.seconds.map((c: { ms: number; json: string }) => [c.ms, c.json]));
    expect([0, 100, 2000, 12500].map((ms) => text.get(ms))).toEqual(["0", "0.1", "2", "12.5"]);
    const fixed = new Map<number, string>(jsnum.toFixed1.map((c: { value: number; text: string }) => [c.value, c.text]));
    expect(fixed.get(1.25)).toBe("1.3");
    expect(fixed.get(48.25)).toBe("48.3");
    expect(fixed.get(0.05)).toBe("0.1");
    expect(jsnum.toolEnd.some((c: { line: string }) => c.line.includes('"seconds":2,'))).toBe(true);
    expect(jsnum.journalTool.some((c: { line: string }) => c.line.includes('"seconds":2,'))).toBe(true);
  });

  test("transcript: the published digests, valid and invalid lists, and pretty text", () => {
    const transcript = golden("transcript");
    const sha = new Map<string, string>(transcript.sha256.map((c: { name: string; hex: string }) => [c.name, c.hex]));
    expect(sha.get("empty")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha.get("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha.get("million-a")).toBe(SHA_MILLION_A);
    expect(transcript.isMessageList.filter((c: { valid: boolean }) => c.valid).length).toBeGreaterThanOrEqual(5);
    expect(transcript.isMessageList.filter((c: { valid: boolean }) => !c.valid).length).toBeGreaterThanOrEqual(12);
    const empty = transcript.pretty.find((c: { messages: unknown[] }) => c.messages.length === 0);
    expect(empty.text).toBe("[]");
    const full = transcript.pretty.find((c: { text: string }) => c.text.includes('"toolCalls"'));
    const keys = [...full.text.matchAll(/^ {4}"(role|content|reasoning|toolCalls)":/gm)].map((m) => m[1]);
    expect(keys.indexOf("reasoning")).toBeGreaterThan(keys.indexOf("content"));
    expect(keys.indexOf("toolCalls")).toBeGreaterThan(keys.indexOf("reasoning"));
    expect(transcript.sessionIds.some((c: { id: string }) => /^\d{8}-\d{6}-[0-9a-f]{4}$/.test(c.id))).toBe(true);
  });

  test("sse: split, CRLF, DONE, ignored lines and split multi-byte characters are all present", () => {
    const sse = golden("sse");
    const names: string[] = sse.cases.map((c: { name: string }) => c.name);
    for (const want of ["crlf", "non-data-lines", "after-done", "no-space-after-colon", "multibyte-split-across-chunks", "no-trailing-newline", "invalid-utf8", "empty-data"])
      expect(names, want).toContain(want);
    expect(sse.sample.allSplitsEqual).toBe(true);
    expect(sse.sample.splitCount).toBe(sse.sample.bytes.length / 2 + 1);
    expect(sse.sample.payloads.length).toBeGreaterThanOrEqual(5);
  });

  test("retry: the backoff numbers and the honoured waits", () => {
    const retry = golden("retry");
    expect(retry.maxTries).toBe(5);
    expect(retry.emptyTries).toBe(4);
    const wait = (attempt: number, random: number) => retry.backoff.find((c: { attempt: number; random: number }) => c.attempt === attempt && c.random === random).waitMs;
    expect([1, 2, 3, 4].map((a) => wait(a, 0))).toEqual([375, 750, 1500, 3000]);
    expect([1, 2, 3, 4].map((a) => wait(a, 1))).toEqual([625, 1250, 2500, 5000]);
    expect([1, 2, 3, 4].map((a) => wait(a, 0.5))).toEqual([500, 1000, 2000, 4000]);
    const byName = new Map<string, { calls: number; infos: { waitMs: number }[]; outcome: string }>(retry.runs.map((r: { name: string }) => [r.name, r as never]));
    expect(byName.get("retry-after-30000")!.infos[0]!.waitMs).toBe(30000);
    expect(byName.get("retry-after-30001-falls-back")!.infos[0]!.waitMs).toBe(500);
    expect(byName.get("always-retryable")!.calls).toBe(5);
    expect(byName.get("always-empty")!.calls).toBe(4);
    expect(byName.get("fatal-not-retried")!.calls).toBe(1);
  });

  test("chat-completions: bodies with and without cache_control, stream events and classification", () => {
    const cc = golden("chat-completions");
    const bodies: { name: string; cacheControl: boolean; bodyText: string }[] = cc.requests;
    expect(bodies.some((b) => b.cacheControl && b.bodyText.includes('"cache_control":{"type":"ephemeral"}'))).toBe(true);
    expect(bodies.some((b) => !b.cacheControl && !b.bodyText.includes("cache_control"))).toBe(true);
    const tool = bodies.find((b) => b.name === "tool-call-and-result" && !b.cacheControl)!;
    expect(Object.keys(JSON.parse(tool.bodyText))).toEqual(["model", "stream", "stream_options", "max_tokens", "messages", "tools"]);
    const byStatus = new Map<number, string>(cc.classify.filter((c: { header: null | string; body: string }) => c.header === null && !/context|long/i.test(c.body)).map((c: { status: number; kind: string }) => [c.status, c.kind]));
    expect([429, 500, 503, 401, 403, 400, 422, 404, 418].map((s) => byStatus.get(s))).toEqual(["retryable", "retryable", "retryable", "auth", "auth", "rejected_input", "rejected_input", "fatal", "fatal"]);
    const kinds = new Set(cc.classify.map((c: { kind: string }) => c.kind));
    for (const kind of ["retryable", "overflow", "rejected_input", "auth", "fatal"]) expect(kinds.has(kind), kind).toBe(true);
    const streamNames: string[] = cc.stream.map((c: { name: string }) => c.name);
    for (const want of [
      "text",
      "reasoning-content",
      "reasoning",
      "tool-call-by-index",
      "tool-call-by-id",
      "tool-call-name-split",
      "two-tool-calls",
      "usage-cached",
      "usage-plain",
      "finish-stop",
      "finish-tool-calls",
      "finish-length",
      "finish-other",
      "finish-error",
      "error-chunk",
      "tool-call-without-id",
      "tool-call-without-name",
      "bad-json",
      "network-error",
      "body-interrupted",
    ])
      expect(streamNames, want).toContain(want);
    const retryAfter = new Map<string, number | null>(cc.classify.filter((c: { status: number }) => c.status === 429).map((c: { header: string | null; retryAfterMs: number | null }) => [c.header ?? "none", c.retryAfterMs]));
    expect(retryAfter.get("5")).toBe(5000);
    expect(retryAfter.get("30")).toBe(30000);
    expect(retryAfter.get("31") ?? null).toBeNull();
  });

  test("config: every error text, the defaults, the precedence and the HOME cases", () => {
    const config = golden("config");
    expect(config.defaults).toEqual({
      provider: "chat-completions",
      baseURL: "https://openrouter.ai/api/v1",
      model: "anthropic/claude-opus-5.5",
      contextWindow: 400000,
      maxOutputTokens: 32000,
      bashTimeoutS: 120,
      toolOutputMaxChars: 30000,
      cacheControl: true,
    });
    const errors: string[] = config.cases.filter((c: { error?: string }) => c.error).map((c: { error: string }) => c.error);
    for (const want of ["cannot read <ROOT>/home/.mizero/config.json", "invalid JSON in <ROOT>/home/.mizero/config.json", "unknown provider: x", "cacheControl must be true or false"])
      expect(errors, want).toContain(want);
    const keyErrors: string[] = config.cases.filter((c: { authError?: string }) => c.authError).map((c: { authError: string }) => c.authError);
    expect(keyErrors).toContain("no API key: set apiKey in ~/.mizero/config.json or MIZERO_API_KEY");
    expect(keyErrors.some((text) => /^no API key: set \$[A-Z_]+, apiKey in/.test(text))).toBe(true);
    const names: string[] = config.cases.map((c: { name: string }) => c.name);
    for (const want of ["home-unset", "home-empty", "home-set", "model-flag-over-env", "model-env-over-file", "model-file-over-default", "key-from-reference", "missing-file"])
      expect(names, want).toContain(want);
    const homes: Record<string, string> = Object.fromEntries(config.homedir.map((c: { name: string; homedir: string }) => [c.name, c.homedir]));
    expect(homes["home-unset"]).toBe("<PASSWD_HOME>");
    expect(homes["home-empty"]).toBeDefined();
    expect(homes["home-set"]).toBe("/x");
  });

  test("prompt: the system text with the OS line, the date, AGENTS.md sections and HOME cases", () => {
    const prompt = golden("prompt");
    const cases: { name: string; output: string; inputs: { platform: string; release: string } }[] = prompt.cases;
    const plain = cases.find((c) => c.name === "plain")!;
    expect(plain.output.startsWith("You are mizero, a coding agent with one tool: bash. The approach is yours.\n\nEnvironment:\n- OS: darwin 27.2.0\n- Shell: bash\n")).toBe(true);
    expect(plain.output).toContain("- Date: 2026-12-18\n");
    expect(plain.output).not.toContain("# <ROOT>");
    expect(cases.find((c) => c.name === "agents-in-cwd")!.output).toContain("\n\n# <ROOT>/work/project/AGENTS.md\n\n");
    expect(cases.find((c) => c.name === "agents-in-home")!.output).toContain("\n\n# <ROOT>/home/.mizero/AGENTS.md\n\n");
    for (const want of ["agents-both", "agents-same-file-once", "agents-blank-ignored", "home-unset-uses-passwd", "home-empty-uses-passwd", "linux-os-line"])
      expect(cases.map((c) => c.name), want).toContain(want);
  });

  test("bash: argument errors, byte cuts in 2, 3 and 4 byte characters, and signal names", () => {
    const bash = golden("bash");
    const errors = bash.args.filter((c: { result: unknown }) => typeof c.result === "string").map((c: { result: string }) => c.result);
    for (const want of ["error: arguments are not valid JSON", "error: command must be a non-empty string", "error: timeout_s must be a positive integer"]) expect(errors, want).toContain(want);
    const cuts = bash.cuts.filter((c: { maxChars: number }) => c.maxChars === 30000);
    for (const width of [2, 3, 4]) {
      const hit = cuts.find((c: { width: number }) => c.width === width);
      expect(hit, `width ${width}`).toBeDefined();
      expect(hit.content).toContain("\uFFFD");
      expect(hit.content).toMatch(/\[\d+ bytes truncated; full output: <DIR>\/outputs\/t001_c1\.txt\]/);
      expect(hit.sizeBytes).toBe(31000);
    }
    const signals = bash.signals.map((c: { name: string }) => c.name);
    expect(signals).toContain("SIGTERM");
    expect(bash.signals.find((c: { name: string }) => c.name === "SIGTERM").content).toMatch(/\[exit SIGTERM, [\d.]+s\]$/);
    expect(bash.signalTable.SIGTERM).toBe(15);
    expect(bash.runs.find((c: { name: string }) => c.name === "echo").content).toMatch(/^hi\n\[exit 0, [\d.]+s\]$/);
    expect(bash.runs.find((c: { name: string }) => c.name === "exit-3").content).toMatch(/\[exit 3, [\d.]+s\]$/);
    expect(bash.runs.find((c: { name: string }) => c.name === "spawn-enoent").content).toBe("error: spawn bash ENOENT");
  });
});

describe("test folder", () => {
  test("no test file still imports from the moved source folder or names a src/ path", () => {
    const files = walk(join(repo, "test")).filter((file) => /\.(ts|mjs|py)$/.test(file) && !file.endsWith("golden-kit.test.ts") && !file.endsWith("static-rust.test.ts"));
    const imports = /from\s+["']\.\.\/src["'\/]|import\(\s*["']\.\.\/src["'\/]/;
    const paths = /["'`]src\/[a-z]/;
    const hits = files.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, i) => ({ file: file.slice(repo.length + 1), line: i + 1, text: line }))
        .filter((entry) => imports.test(entry.text) || paths.test(entry.text)),
    );
    expect(hits).toEqual([]);
  });
});
