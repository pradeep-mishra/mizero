import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const answer = "All done.";

async function bash(command: (marker: string) => string, args: { timeout_s?: number; bashTimeoutS?: number } = {}) {
  const call: Step = {};
  const h = await createHarness([call, { text: answer, delayMs: 1000 }]);
  harnesses.push(h);
  const { bashTimeoutS, ...rest } = args;
  if (bashTimeoutS) {
    const config = join(h.home, ".mizero", "config.json");
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), bashTimeoutS }));
  }
  call.toolCalls = [{ id: "call_t", name: "bash", arguments: JSON.stringify({ command: command(h.marker), description: "Run a command with a timeout", ...rest }) }];
  const run = h.run(["-p", "go"], { timeoutMs: 15000 });
  let leftover: number | null = null;
  for (let i = 0; i < 300 && h.server.requests.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  if (h.server.requests.length >= 2) leftover = spawnSync("pgrep", ["-f", h.marker]).status;
  const r = await run;
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(0);
  expect(r.stdout.trim() === answer).toBe(true);
  expect(h.server.requests).toHaveLength(2);
  const msgs = JSON.parse(h.server.requests[1].body).messages;
  const content = String(msgs.find((m: any) => m.role === "tool" && m.tool_call_id === "call_t")?.content ?? "").trimEnd();
  const seconds = (h.server.requests[1].time - h.server.requests[0].time) / 1000;
  return { content, seconds, leftover };
}

const expectKilled = (r: { content: string; seconds: number; leftover: number | null }) => {
  expect(r.content.slice(-40)).toMatch(/\[killed after 2s timeout\]$/);
  expect(r.seconds).toBeGreaterThanOrEqual(1.5);
  expect(r.seconds).toBeLessThanOrEqual(5);
  expect(r.leftover).toBe(1);
};

test("path 3: timeout_s 2 kills two background-and-foreground sleeps in about 2s, none left", async () => {
  expectKilled(await bash((m) => `${m} & ${m}`, { timeout_s: 2 }));
}, 20000);

test("break-it: a command that traps SIGTERM is still killed by timeout_s 2", async () => {
  expectKilled(await bash((m) => `trap '' TERM; ${m}`, { timeout_s: 2 }));
}, 20000);

test("break-it: a grandchild is killed with the process group by timeout_s 2", async () => {
  expectKilled(await bash((m) => `bash -c '${m} & wait' & wait`, { timeout_s: 2 }));
}, 20000);

test("break-it: timeout_s 3 above bashTimeoutS 1 is honoured", async () => {
  const r = await bash(() => "sleep 2; echo survived", { timeout_s: 3, bashTimeoutS: 1 });
  expect(r.content.includes("survived")).toBe(true);
  expect(r.content.slice(-40)).toMatch(/\[exit 0, \d+(\.\d+)?s\]$/);
  expect(r.leftover).toBe(1);
}, 20000);

test("path 3: bashTimeoutS 2 with no timeout_s kills the command after 2s", async () => {
  expectKilled(await bash((m) => m, { bashTimeoutS: 2 }));
}, 20000);
