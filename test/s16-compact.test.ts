import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const golden = JSON.parse(readFileSync(join("test", "golden", "compact.json"), "utf8"));
const command = "head -c 4000 /dev/zero | tr '\\0' x";
const filler = (k: number): Step => ({
  toolCalls: [{ id: `o${k}`, name: "bash", arguments: JSON.stringify({ command, description: "Fill output" }) }],
  usage: { prompt_tokens: (k + 1) * 1000, completion_tokens: 1 },
});
const steps = Array.from({ length: 16 }, (_, k) => filler(k));
const overflow: Step = { status: 400, body: '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}' };
type Wire = { role?: string; content?: unknown };
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");

async function start(script: Step[]) {
  const h = await createHarness(script);
  harnesses.push(h);
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false, contextWindow: 40000 }));
  const r = await h.run(["-p", "go"], { timeoutMs: 90000 });
  const at = h.server.requests.findIndex((q) => q.status === 400 && !q.invariant);
  const body = (i: number) => JSON.parse(h.server.requests[i]?.body ?? "{}");
  return { h, r, at, body, invariant: h.server.requests.some((q) => q.invariant) };
}

test("the summary request ends with the golden summary prompt and carries no tools", async () => {
  const x = await start([...steps, overflow, { text: "## Goal\nsummary body" }, { text: "finished" }]);
  expect(x.r.status).toBe(0);
  expect(x.at).toBe(16);
  const ask: Wire[] = x.body(x.at + 1).messages;
  expect(ask.at(-1)?.role).toBe("user");
  expect(text(ask.at(-1)?.content)).toBe(golden.summaryPrompt);
  expect("tools" in x.body(x.at + 1)).toBe(false);
  const retried: Wire[] = x.body(x.at + 2).messages.filter((m: Wire) => m.role !== "system");
  expect(text(retried[0].content)).toBe("<summary>\n## Goal\nsummary body\n</summary>");
  expect(x.invariant).toBe(false);
}, 120000);

test("an empty summary stops with the empty-summary text and leaves one compaction request", async () => {
  const x = await start([...steps, overflow, { text: "   " }, { text: "never" }]);
  expect(x.r.status).toBe(1);
  expect(x.at).toBe(16);
  expect(x.h.server.requests).toHaveLength(18);
  const errors = x.r.stderr.split("\n").filter((l) => l.startsWith("error: "));
  expect(errors).toEqual([`error: ${golden.emptyError}`]);
  expect(x.invariant).toBe(false);
}, 120000);
