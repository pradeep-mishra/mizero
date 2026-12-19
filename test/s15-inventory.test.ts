import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive } from "./pty";
import { abortCases, closedPipeCases, closedResumeCases, exitCases, inventory, registeredNames, setupCases, type AbortCase, type ClosedPipeCase, type ClosedResumeCase, type ExitCase, type SetupCase } from "./golden/cases";
import { compare } from "./golden/compare";
import { saveNormalised } from "./golden/evidence";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rustBin = process.env.MIZERO_RUST_BIN || process.env.MIZERO_BIN!;
let tsBin = "";
let builtTsDir = "";

const mask = (text: string, h: Harness) =>
  text.split(h.canary).join("<key>").split(h.home).join("<home>").split(h.root).join("<root>").replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");

const list = (dir: string, prefix = ""): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`])).sort() : [];

const sessionLines = (h: Harness, name: string) => {
  const root = join(h.home, ".mizero", "sessions");
  const id = existsSync(root) ? readdirSync(root).sort().at(-1) : undefined;
  const file = id ? join(root, id, name) : "";
  return file && existsSync(file) ? mask(readFileSync(file, "utf8"), h).split("\n").filter((l) => l) : [];
};

const missingFromInventory = (wanted: Record<string, string[]>, registered: string[]) =>
  Object.entries(wanted).flatMap(([bullet, names]) => (names.length === 0 ? [`${bullet}: no case named`] : names.filter((n) => !registered.includes(n)).map((n) => `${bullet}: no case "${n}"`)));

const sessionTypes = (h: Harness) => sessionLines(h, "journal.jsonl").map((line) => (JSON.parse(line) as { type: string }).type);

const journalRows = (h: Harness) => {
  const root = join(h.home, ".mizero", "sessions");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .sort()
    .map((id) =>
      readFileSync(join(root, id, "journal.jsonl"), "utf8")
        .split("\n")
        .filter((line) => line)
        .map((line) => {
          const row = JSON.parse(line) as { type: string; id?: string; killed?: boolean; exit?: unknown; reason?: string };
          return { type: row.type, ...(row.id === undefined ? {} : { id: row.id }), ...(row.killed === undefined ? {} : { killed: row.killed }), ...(row.exit === undefined ? {} : { exit: row.exit }), ...(row.reason === undefined ? {} : { reason: row.reason }) };
        }),
    );
};

const toolContents = (h: Harness) =>
  h.server.requests.map((q) => (JSON.parse(q.body).messages as { role: string; tool_call_id?: string; content?: string }[]).filter((m) => m.role === "tool").map((m) => ({ id: m.tool_call_id, content: mask(m.content ?? "", h) })));

const interruptScript = `
import json, signal, subprocess, sys, time
binary, wait, args = sys.argv[1], float(sys.argv[2]), sys.argv[3:]
child = subprocess.Popen([binary, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
time.sleep(wait)
child.send_signal(signal.SIGINT)
out, err = child.communicate(timeout=20)
print(json.dumps({"status": child.returncode, "stdout": out.decode("utf8", "replace"), "stderr": err.decode("utf8", "replace")}))
`;

async function runAbort(c: AbortCase, bin: string) {
  const h = await createHarness(JSON.parse(JSON.stringify(c.steps)));
  try {
    if (c.sigintAfterSeconds !== undefined) {
      const r = await h.run(["-c", interruptScript, bin, String(c.sigintAfterSeconds), ...c.args!], { bin: "python3", timeoutMs: 30000 });
      const seen = JSON.parse(r.stdout) as { status: number; stdout: string; stderr: string };
      return { status: seen.status, stdout: mask(seen.stdout, h), stderr: mask(seen.stderr, h), journal: journalRows(h), requests: toolContents(h), ran: c.files.map((f) => existsSync(join(h.work, f))) };
    }
    const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", bin, ...(c.args ?? [])], cols: 100, rows: 30, steps: c.tui!, timeoutMs: 30000 });
    return { status: r.exit, fired: r.marks.length === c.tui!.length, journal: journalRows(h), requests: toolContents(h), ran: c.files.map((f) => existsSync(join(h.work, f))) };
  } finally {
    await h.cleanup();
  }
}

async function runClosedResume(c: ClosedResumeCase, bin: string) {
  const h = await createHarness(JSON.parse(JSON.stringify(c.steps)));
  try {
    await h.run(["-c", closedScript, "none", bin, "-p", "first"], { bin: "python3", timeoutMs: 30000 });
    const root = join(h.home, ".mizero", "sessions");
    const id = readdirSync(root).sort()[0]!;
    writeFileSync(join(root, id, "transcript.json"), "{not json");
    const r = await h.run(["-c", closedScript, "stderr", bin, ...c.args, "--resume", id], { bin: "python3", timeoutMs: 30000 });
    const seen = JSON.parse(r.stdout) as { status: number; stdout: string; stderr: string };
    return { status: seen.status, stdout: mask(seen.stdout, h), stderr: mask(seen.stderr, h), requests: h.server.requests.length, journal: journalRows(h) };
  } finally {
    await h.cleanup();
  }
}

async function runSetup(c: SetupCase, bin: string) {
  const h = await createHarness(JSON.parse(JSON.stringify(c.steps)));
  const dotMizero = join(h.home, ".mizero");
  try {
    const wrapper = join(h.root, "run.sh");
    let path = "";
    if (c.setup === "no bash") {
      const bare = join(h.root, "nobash");
      mkdirSync(bare);
      symlinkSync(process.execPath, join(bare, "node"));
      path = `export PATH='${bare}'\n`;
    }
    if (c.setup === "unwritable HOME") chmodSync(dotMizero, 0o555);
    writeFileSync(wrapper, `#!/bin/sh\n${path}exec '${bin}' "$@"\n`);
    chmodSync(wrapper, 0o755);
    const pending = h.run(c.args, { bin: wrapper, timeoutMs: 30000 });
    const r = await pending;
    const root = join(dotMizero, "sessions");
    const id = existsSync(root) ? readdirSync(root).sort().at(-1) : undefined;
    const result = {
      stdout: mask(r.stdout, h),
      stderr: mask(r.stderr, h),
      status: r.status,
      signal: r.signal,
      files: id ? list(join(root, id)) : [],
      transcript: sessionLines(h, "transcript.json"),
      journal: sessionLines(h, "journal.jsonl"),
      requests: h.server.requests.map((q) => ({ method: q.method, path: q.path, contentType: q.headers["content-type"] ?? null, body: JSON.parse(mask(q.body, h) || "null") })),
    };
    return { result, context: { cwd: h.work, pids: [pending.pid] } };
  } finally {
    chmodSync(dotMizero, 0o755);
    await h.cleanup();
  }
}

async function runExit(c: ExitCase, bin: string) {
  const h = await createHarness([]);
  try {
    const steps = c.steps.map(({ signal, ...s }) => (signal ? { ...s, signal: constants.signals[signal] } : s));
    const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", bin], cols: 100, rows: 30, steps, timeoutMs: 15000, ...(c.extra ? { extra: c.extra } : {}) });
    return { exit: r.exit, journal: sessionLines(h, "journal.jsonl"), requests: h.server.requests.length };
  } finally {
    await h.cleanup();
  }
}

const closedScript = `
import json, os, subprocess, sys
closed, binary, args = sys.argv[1], sys.argv[2], sys.argv[3:]
read_end, write_end = os.pipe()
os.close(read_end)
kept = subprocess.PIPE
streams = {"stdout": write_end if closed == "stdout" else kept, "stderr": write_end if closed == "stderr" else kept}
done = subprocess.run([binary, *args], stdin=subprocess.DEVNULL, stdout=streams["stdout"], stderr=streams["stderr"])
print(json.dumps({"status": done.returncode, "stdout": done.stdout.decode("utf8", "replace") if done.stdout else "", "stderr": done.stderr.decode("utf8", "replace") if done.stderr else ""}))
`;

async function runClosed(c: ClosedPipeCase, bin: string) {
  const h = await createHarness(JSON.parse(JSON.stringify(c.steps ?? [])));
  try {
    const r = await h.run(["-c", closedScript, c.closed, bin, ...c.args], { bin: "python3", timeoutMs: 20000 });
    const seen = JSON.parse(r.stdout) as { status: number; stdout: string; stderr: string };
    return { status: seen.status, stdout: mask(seen.stdout, h), stderr: mask(seen.stderr, h), requests: h.server.requests.length, journal: sessionTypes(h), toolRan: existsSync(join(h.work, "tool-ran")) };
  } finally {
    await h.cleanup();
  }
}

beforeAll(() => {
  if (process.env.MIZERO_TS_BIN) {
    tsBin = process.env.MIZERO_TS_BIN;
    return;
  }
  const built = spawnSync("node", [join(repo, "test", "golden", "build-ts.mjs")], { cwd: repo, encoding: "utf8", env: { ...process.env }, timeout: 600_000 });
  if (built.status !== 0) throw new Error(`build-ts.mjs exited ${built.status}: ${built.stderr || built.stdout}`);
  tsBin = built.stdout.trim().split("\n").pop()!;
  if (!process.env.GOLDEN_TS_DIR) builtTsDir = dirname(dirname(tsBin));
}, 660_000);

afterAll(() => {
  if (builtTsDir) rmSync(builtTsDir, { recursive: true, force: true });
});

describe("the S15 inventory checklist", () => {
  test("every bullet of the inventory names cases that are registered", () => {
    expect(Object.keys(inventory).length).toBeGreaterThanOrEqual(20);
    expect(missingFromInventory(inventory, registeredNames())).toEqual([]);
  });

  test("registered case names are unique", () => {
    const names = registeredNames();
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });

  test("a bullet with no case, and a bullet naming a case that does not exist, both fail the checklist", () => {
    const names = registeredNames();
    expect(missingFromInventory({ "a bullet": [] }, names)).toEqual(["a bullet: no case named"]);
    expect(missingFromInventory({ "a bullet": ["no such case"] }, names)).toEqual(['a bullet: no case "no such case"']);
  });
});

describe("a missing bash and an unwritable HOME equal the TS results", () => {
  test.each(setupCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const a = await runSetup(c, tsBin);
    const b = await runSetup(c, rustBin);
    saveNormalised("t1", c.name, "ts", a.result);
    saveNormalised("t1", c.name, "rust", b.result);
    const verdict = compare(a.result, b.result, a.context, b.context);
    expect(verdict.equal ? "equal" : verdict.message).toBe("equal");
  }, 120000);

  test("the missing bash case shows error: spawn bash ENOENT and a final answer on TS", async () => {
    const a = await runSetup(setupCases[0]!, tsBin);
    expect(a.result.transcript.join("\n")).toContain("error: spawn bash ENOENT");
    expect(a.result.stdout).toContain("No shell here.");
    expect(a.result.status).toBe(0);
  }, 60000);

  test("the unwritable HOME case is one error line and exit 1 on TS, with no request", async () => {
    const a = await runSetup(setupCases[2]!, tsBin);
    expect([a.result.stdout, a.result.stderr.split("\n").filter((l) => l).length, a.result.stderr.startsWith("error: EACCES"), a.result.status, a.result.requests.length]).toEqual(["", 1, true, 1, 0]);
  }, 60000);
});

describe("interactive exit codes and the journal end are the TS ones", () => {
  test.each(exitCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const a = await runExit(c, tsBin);
    const b = await runExit(c, rustBin);
    saveNormalised("t1", c.name, "ts", a);
    saveNormalised("t1", c.name, "rust", b);
    expect([a.exit, b.exit]).toEqual([c.expect, c.expect]);
    const verdict = compare(a, b);
    expect(verdict.equal ? "equal" : verdict.message).toBe("equal");
  }, 60000);
});

describe("a closed stdout or stderr pipe gives the TS exit code and text", () => {
  test.each(closedPipeCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const a = await runClosed(c, tsBin);
    const b = await runClosed(c, rustBin);
    saveNormalised("t1", c.name, "ts", a);
    saveNormalised("t1", c.name, "rust", b);
    expect([a.status, a.requests, a.journal, a.toolRan]).toEqual([c.expect, c.requests ?? 0, c.journal ?? [], c.toolRan ?? false]);
    expect(compare(a, b).equal ? "equal" : `${c.name}: TS ${JSON.stringify(a)} against Rust ${JSON.stringify(b)}`).toBe("equal");
  }, 60000);

  test("on TS a closed stdout under --version leaves stderr empty", async () => {
    const a = await runClosed(closedPipeCases[0]!, tsBin);
    expect([a.status, a.stdout, a.stderr]).toEqual([0, "", ""]);
  }, 60000);

  test("a planted exit 101 on a closed pipe makes the case fail", async () => {
    const holder = await createHarness();
    try {
      const planted = join(holder.root, "planted-panic.sh");
      writeFileSync(planted, `#!/bin/sh\n'${rustBin}' "$@"\ncode=$?\n[ $code -eq 0 ] && exit 101\nexit $code\n`);
      chmodSync(planted, 0o755);
      const c = closedPipeCases[0]!;
      const a = await runClosed(c, tsBin);
      const b = await runClosed(c, planted);
      expect(compare(a, b).equal).toBe(false);
    } finally {
      await holder.cleanup();
    }
  }, 60000);
});

describe("an abort with several calls and a closed stderr with --resume give the TS journal, requests, exit and stderr", () => {
  test.each(abortCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const a = await runAbort(c, tsBin);
    const b = await runAbort(c, rustBin);
    saveNormalised("t1", c.name, "ts", a);
    saveNormalised("t1", c.name, "rust", b);
    expect(a.status).toBe(c.expect);
    const toolRows = a.journal.flat().filter((row) => row.type === "tool");
    expect(toolRows.map((row) => [row.id, row.killed])).toContainEqual(["call_2", true]);
    const verdict = compare(a, b);
    expect(verdict.equal ? "equal" : `${c.name}: ${verdict.message}`).toBe("equal");
  }, 120000);

  test.each(closedResumeCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const a = await runClosedResume(c, tsBin);
    const b = await runClosedResume(c, rustBin);
    saveNormalised("t1", c.name, "ts", a);
    saveNormalised("t1", c.name, "rust", b);
    expect([a.status, a.requests, a.journal.length]).toEqual([c.expect, 1, 1]);
    const verdict = compare(a, b);
    expect(verdict.equal ? "equal" : `${c.name}: ${verdict.message}`).toBe("equal");
  }, 120000);
});

describe("the compare itself", () => {
  test("a case run on TS twice is equal to itself", async () => {
    const c = setupCases[0]!;
    const a = await runSetup(c, tsBin);
    const b = await runSetup(c, tsBin);
    const verdict = compare(a.result, b.result, a.context, b.context);
    expect(verdict.equal ? "equal" : verdict.message).toBe("equal");
  }, 120000);

  test("a planted one-word difference in the Rust output makes a setup case fail", async () => {
    const holder = await createHarness();
    try {
      const planted = join(holder.root, "planted.sh");
      writeFileSync(planted, `#!/bin/sh\n'${rustBin}' "$@" | sed 's/Shell/SHELL/;s/shell/SHELL/'\n`);
      chmodSync(planted, 0o755);
      const c = setupCases[0]!;
      const a = await runSetup(c, tsBin);
      const b = await runSetup(c, planted);
      expect(compare(a.result, b.result, a.context, b.context).equal).toBe(false);
    } finally {
      await holder.cleanup();
    }
  }, 120000);

  test("a planted exit code difference makes an exit case fail", async () => {
    const holder = await createHarness();
    try {
      const planted = join(holder.root, "planted-exit.sh");
      writeFileSync(planted, `#!/bin/sh\n'${rustBin}' "$@"\ncode=$?\n[ $code -eq 0 ] && exit 3\nexit $code\n`);
      chmodSync(planted, 0o755);
      const c = exitCases.find((x) => x.name === "exit: /exit")!;
      const a = await runExit(c, tsBin);
      const b = await runExit(c, planted);
      expect(compare(a, b).equal).toBe(false);
    } finally {
      await holder.cleanup();
    }
  }, 120000);
});
