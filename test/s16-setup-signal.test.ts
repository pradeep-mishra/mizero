import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, openSync, readFileSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function openWhenReaderWaits(fifo: string) {
  const end = Date.now() + 10000;
  for (;;) {
    try {
      return openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENXIO" || Date.now() > end) throw e;
      await sleep(20);
    }
  }
}

async function duringSetup(signal: "SIGINT" | "SIGTERM", json: boolean, config: "valid" | "invalid") {
  const h = await createHarness([{ text: "late answer" }]);
  harnesses.push(h);
  const file = join(h.home, ".mizero", "config.json");
  rmSync(file);
  spawnSync("mkfifo", [file]);
  const run = h.run(["-p", "go", ...(json ? ["--json"] : [])], { timeoutMs: 15000 });
  const fd = await openWhenReaderWaits(file);
  run.kill(signal);
  await sleep(300);
  const text = config === "valid" ? JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false }) : "{bad";
  writeSync(fd, text);
  closeSync(fd);
  const r = await run;
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  const journal = ids.length ? readFileSync(join(root, ids[0], "journal.jsonl"), "utf8").split("\n").filter((l) => l).map((l) => JSON.parse(l)) : [];
  return {
    stdout: r.stdout,
    stderr: r.stderr,
    status: r.status,
    requests: h.server.requests.length,
    journal: journal.map((e) => (e.type === "end" ? `end:${e.reason}` : e.type)),
  };
}

test.each([
  ["SIGINT", false, "valid"],
  ["SIGINT", true, "valid"],
  ["SIGINT", false, "invalid"],
  ["SIGINT", true, "invalid"],
  ["SIGTERM", false, "valid"],
  ["SIGTERM", true, "valid"],
  ["SIGTERM", false, "invalid"],
  ["SIGTERM", true, "invalid"],
] as const)("%s during setup, json %s, %s config", async (signal, json, config) => {
  const result = await duringSetup(signal, json, config);
  expect(result).toEqual({
    stdout: json ? '{"type":"error","kind":"aborted","message":"aborted"}\n' : "",
    stderr: "",
    status: signal === "SIGINT" ? 130 : 143,
    requests: 0,
    journal: config === "valid" ? ["start", "end:aborted"] : [],
  });
}, 30000);
