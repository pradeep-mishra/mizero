import { afterEach, expect, test } from "vitest";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const answer = "All done here.";
const suffix = /\[exit \S+, \d+(\.\d+)?s\]$/;

async function bash(command: string) {
  const h = await createHarness([
    { toolCalls: [{ id: "call_o", name: "bash", arguments: JSON.stringify({ command, description: "Run a shell command" }) }] },
    { text: answer },
  ]);
  harnesses.push(h);
  const r = await h.run(["-p", "go"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(h.server.requests).toHaveLength(2);
  const msgs = JSON.parse(h.server.requests[1].body).messages;
  const tool = msgs.find((m: any) => m.role === "tool" && m.tool_call_id === "call_o");
  expect(typeof tool?.content).toBe("string");
  const content: string = tool.content.trimEnd();
  expect(suffix.test(content)).toBe(true);
  return content;
}

test("path 1: echo a; echo b >&2; echo c gives a, b, c in order then [exit 0, Xs]", async () => {
  const lines = (await bash("echo a; echo b >&2; echo c")).split("\n").filter((l) => l !== "");
  expect(lines.slice(0, 3)).toEqual(["a", "b", "c"]);
  expect(lines).toHaveLength(4);
  expect(/^\[exit 0, \d+(\.\d+)?s\]$/.test(lines[3])).toBe(true);
}, 20000);

test.each([
  ["false", "1"],
  ["exit 3", "3"],
])("path 7: %s ends with [exit %s, Xs]", async (command, code) => {
  const content = await bash(command);
  expect(content.slice(-40)).toMatch(new RegExp(`\\[exit ${code}, \\d+(\\.\\d+)?s\\]$`));
}, 20000);

test("break-it: kill -9 $$ ends with [exit SIGKILL, Xs] and the run reaches its final answer", async () => {
  const content = await bash("kill -9 $$");
  expect(content.slice(-40)).toMatch(/\[exit SIGKILL, \d+(\.\d+)?s\]$/);
}, 20000);
