import { spawnSync } from "node:child_process";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const answer = "All done.";

async function runOne(command: (marker: string) => string, openStdin = false) {
  const step: Step = {};
  const h = await createHarness([step, { text: answer }]);
  harnesses.push(h);
  step.toolCalls = [{ id: "call_b", name: "bash", arguments: JSON.stringify({ command: command(h.marker), description: "Run the shell check" }) }];
  const start = Date.now();
  const r = await h.run(["-p", "go"], { timeoutMs: 10000, openStdin });
  const wall = Date.now() - start;
  const reqs = h.server.requests;
  const content: string = JSON.parse(reqs[1].body).messages.find((m: any) => m.role === "tool" && m.tool_call_id === "call_b").content;
  return { h, r, wall, content, gap: reqs[1].time - reqs[0].time };
}

const suffix = (content: string) => content.match(/\[exit (\S+), (\d+(?:\.\d+)?)s\]$/);

test.each([
  ["nohup background job", (m: string) => `nohup ${m} > /dev/null 2>&1 &`],
  ["background job holding the output", (m: string) => `${m} &`],
])("path 4: %s returns at once with [exit 0, Xs] under 2 s, run under 5 s", async (_n, command) => {
  const { h, r, wall, content } = await runOne(command);
  const s = suffix(content.trimEnd());
  expect(s !== null).toBe(true);
  expect(s?.[1]).toBe("0");
  expect(Number(s?.[2])).toBeLessThan(2);
  expect(wall).toBeLessThan(5000);
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(spawnSync("pgrep", ["-f", h.marker]).status).toBe(0);
  spawnSync("pkill", ["-f", h.marker]);
  for (let i = 0; i < 40 && spawnSync("pgrep", ["-f", h.marker]).status === 0; i++) await new Promise((res) => setTimeout(res, 50));
  expect(spawnSync("pgrep", ["-f", h.marker]).status).toBe(1);
}, 20000);

test.each([
  ["cat; echo eof-$?", "eof-0"],
  ["read x; echo read-$?", "read-1"],
])("path 6: %s sees end of stdin at once while mizero's stdin is open", async (command, expected) => {
  const { r, content, gap } = await runOne(() => command, true);
  expect(content.split("\n").some((l: string) => l.trim() === expected)).toBe(true);
  expect(gap).toBeLessThan(2000);
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
}, 20000);
