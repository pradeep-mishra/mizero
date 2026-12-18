import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void>; home: string }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    chmodSync(join(h.home, ".mizero"), 0o700);
    await h.cleanup();
  }
});

async function harness(script: Step[]) {
  const h = await createHarness(script);
  harnesses.push(h);
  return h;
}

const waitFor = async (check: () => boolean, ms = 10000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};

const sleepStep = (h: { marker: string }): Step => ({ toolCalls: [{ id: "call_s", name: "bash", arguments: JSON.stringify({ command: h.marker, description: "Wait a long time here" }) }] });
const journal = (h: { home: string }) => {
  const root = join(h.home, ".mizero", "sessions");
  const id = existsSync(root) ? readdirSync(root)[0] : undefined;
  const file = id ? join(root, id, "journal.jsonl") : "";
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l).map((l) => JSON.parse(l)) : [];
};
const lines = (s: string) => s.split("\n").filter((l) => l.trim() !== "");
const pieces = ["a\n", "b\n", "c\n", "d\n", "e\n"];

test("SIGHUP to -p still ends it, killed by the signal", async () => {
  const h = await harness([{ text: "late", delayMs: 10000 }]);
  const run = h.run(["-p", "go"], { timeoutMs: 15000 });
  await waitFor(() => h.server.requests.length === 1);
  run.kill("SIGHUP");
  const r = await run;
  expect(r.timedOut).toBe(false);
  expect(r.status === 129 || r.signal === "SIGHUP").toBe(true);
}, 30000);

test("SIGINT during a sleep tool call exits 130, journals end aborted and leaves nothing running", async () => {
  const step: Step = {};
  const h = await harness([step]);
  Object.assign(step, sleepStep(h));
  const run = h.run(["-p", "wait"], { timeoutMs: 15000 });
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 0);
  run.kill("SIGINT");
  const r = await run;
  expect(r.status).toBe(130);
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 1);
  expect(spawnSync("pgrep", ["-g", String(run.pid)]).status).toBe(1);
  expect(journal(h).at(-1)).toMatchObject({ type: "end", reason: "aborted" });
}, 30000);

test("SIGTERM during a sleep tool call exits 143", async () => {
  const step: Step = {};
  const h = await harness([step]);
  Object.assign(step, sleepStep(h));
  const run = h.run(["-p", "wait"], { timeoutMs: 15000 });
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 0);
  run.kill("SIGTERM");
  const r = await run;
  expect(r.status).toBe(143);
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 1);
}, 30000);

test.each([
  { name: "plain into true", flag: "", reader: "true", expected: "0" },
  { name: "plain into head -c 1", flag: "", reader: "head -c 1 >/dev/null", expected: "0" },
  { name: "--json into head -c 1", flag: "--json", reader: "head -c 1 >/dev/null", expected: "141" },
])("-p $name: mizero exits $expected with nothing on stderr", async ({ flag, reader, expected }) => {
  const h = await harness([{ text: pieces, gapMs: 200, split: [70, 140, 210, 280, 350] }]);
  const script = `"$0" -p go ${flag} 2>"$1/err.txt" | ${reader}; echo "\${PIPESTATUS[0]}" >"$1/code.txt"`;
  const r = await h.run(["-c", script, process.env.MIZERO_BIN!, h.work], { bin: "bash", timeoutMs: 15000 });
  expect(r.timedOut).toBe(false);
  expect(readFileSync(join(h.work, "code.txt"), "utf8").trim()).toBe(expected);
  expect(readFileSync(join(h.work, "err.txt"), "utf8")).toBe("");
}, 30000);

test("a PATH without bash gives the spawn ENOENT tool result and the run finishes", async () => {
  const h = await harness([
    { toolCalls: [{ id: "call_e", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Print a short greeting" }) }] },
    { text: "done anyway" },
  ]);
  const wrapper = join(h.root, "no-bash.sh");
  const tools = join(h.root, "tools");
  mkdirSync(tools);
  symlinkSync(process.execPath, join(tools, "node"));
  writeFileSync(wrapper, `#!/bin/sh\nPATH='${tools}' exec '${process.env.MIZERO_BIN}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  const r = await h.run(["-p", "go"], { bin: wrapper, timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe("done anyway");
  const messages = JSON.parse(h.server.requests[1].body).messages;
  const tool = messages.find((m: { role: string }) => m.role === "tool");
  expect(String(tool.content).trim()).toBe("error: spawn bash ENOENT");
}, 30000);

test("a read-only HOME folder gives one error line and exit 1", async () => {
  const h = await harness([{ text: "never" }]);
  chmodSync(join(h.home, ".mizero"), 0o500);
  const r = await h.run(["-p", "go"], { timeoutMs: 15000 });
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(1);
  expect(lines(r.stderr)).toHaveLength(1);
  expect(lines(r.stderr)[0]).toMatch(/^error: /);
  expect(r.stdout).toBe("");
  expect(h.server.requests).toHaveLength(0);
}, 30000);
