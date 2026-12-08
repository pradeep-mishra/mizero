import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const answer = "All done here.";

async function drive(args: string) {
  const h = await createHarness([{ toolCalls: [{ id: "call_x", name: "bash", arguments: args }] }, { text: answer }]);
  harnesses.push(h);
  const r = await h.run(["-p", "go"], { timeoutMs: 15000 });
  return { h, r };
}

function toolResult(h: Awaited<ReturnType<typeof createHarness>>): string {
  const req = h.server.requests[1];
  expect(req !== undefined).toBe(true);
  const tool = JSON.parse(req.body).messages.find((m: any) => m.role === "tool" && m.tool_call_id === "call_x");
  expect(tool !== undefined).toBe(true);
  expect(typeof tool.content).toBe("string");
  return tool.content;
}

test.each([
  ["invalid JSON", '{"command": "echo'],
  ["no command", JSON.stringify({ description: "x" })],
  ["timeout_s 0", JSON.stringify({ command: "echo hi", description: "x", timeout_s: 0 })],
  ["timeout_s -1", JSON.stringify({ command: "echo hi", description: "x", timeout_s: -1 })],
  ["timeout_s abc", JSON.stringify({ command: "echo hi", description: "x", timeout_s: "abc" })],
])("path 8: %s comes back as error: text and the run reaches its answer", async (_n, args) => {
  const { h, r } = await drive(args);
  const content = toolResult(h);
  expect(content.startsWith("error:")).toBe(true);
  expect(content.includes("[exit")).toBe(false);
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(h.server.requests).toHaveLength(2);
}, 20000);

test("path 9: env run by the model shows neither MIZERO_API_KEY nor the config's key variable", async () => {
  const h = await createHarness([
    { toolCalls: [{ id: "call_x", name: "bash", arguments: JSON.stringify({ command: "env", description: "Show environment" }) }] },
    { text: answer },
  ]);
  harnesses.push(h);
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: "$S2_KEY" }));
  vi.stubEnv("S2_KEY", h.canary);
  const r = await h.run(["-p", "go"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  const lines = toolResult(h).split("\n");
  expect(lines.some((l) => l.startsWith("HOME="))).toBe(true);
  expect(lines.some((l) => l.startsWith("MIZERO_API_KEY="))).toBe(false);
  expect(lines.some((l) => l.startsWith("S2_KEY="))).toBe(false);
}, 20000);
