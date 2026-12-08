import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const answer = "All done here.";
const call = (id: string, command: string): Step => ({
  toolCalls: [{ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a shell step" }) }],
});

async function drive(commands: string[]) {
  const h = await createHarness([...commands.map((c, i) => call(`call_${i + 1}`, c)), { text: answer }]);
  harnesses.push(h);
  mkdirSync(join(h.work, "sub"));
  const r = await h.run(["-p", "go"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim() === answer).toBe(true);
  expect(h.server.requests.length).toBe(commands.length + 1);
  return commands.map((_, i) => {
    const msgs = JSON.parse(h.server.requests[i + 1].body).messages;
    const m = msgs.find((x: any) => x.role === "tool" && x.tool_call_id === `call_${i + 1}`);
    return typeof m?.content === "string" ? m.content : "";
  });
}

const firstLine = (s: string) => s.split("\n")[0];

test("path 5: cd sub in call 1 makes pwd in call 2 end with /sub", async () => {
  const [, pwd] = await drive(["cd sub", "pwd"]);
  expect(firstLine(pwd).endsWith("/sub")).toBe(true);
  expect(/\[exit 0, \d+(\.\d+)?s\]$/.test(pwd)).toBe(true);
}, 20000);

test("path 5: export X=1 in call 1 is not seen by call 2", async () => {
  const [, echo] = await drive(["export X=1", 'echo "[$X]"']);
  expect(firstLine(echo) === "[]").toBe(true);
  expect(/\[exit 0, \d+(\.\d+)?s\]$/.test(echo)).toBe(true);
}, 20000);

test("break-it: a failing cd to a missing folder errors with exit 1 and keeps the tracked cwd", async () => {
  const [, bad, pwd] = await drive(["cd sub", "cd missing-dir", "pwd"]);
  expect(bad.includes("missing-dir")).toBe(true);
  expect(/\[exit 1, \d+(\.\d+)?s\]$/.test(bad)).toBe(true);
  expect(firstLine(pwd).endsWith("/sub")).toBe(true);
  expect(firstLine(pwd).endsWith("/missing-dir")).toBe(false);
}, 20000);
