import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: Awaited<ReturnType<typeof createHarness>>[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

async function harness(script: Step[]) {
  const h = await createHarness(script);
  harnesses.push(h);
  return h;
}

const call = (id: string, command: string): Step => ({
  toolCalls: [{ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a command" }) }],
  usage: { prompt_tokens: 10, completion_tokens: 2 },
});

const sessionDir = (h: { home: string }) => {
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  return ids.length === 1 ? join(root, ids[0]) : "";
};

const readJson = (path: string): unknown => {
  if (!path || !existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [e.name]));

const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(ok()).toBe(true);
};

type M = { role?: string; content?: unknown; toolCalls?: { id?: string }[]; toolCallId?: string };

test("t2: transcript.json holds user, assistant call, tool result, final answer; last_good matches the last accepted request", async () => {
  const h = await harness([call("c1", "echo hi"), { text: "done", usage: { prompt_tokens: 20, completion_tokens: 3 } }]);
  const r = await h.run(["-p", "go"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  const dir = sessionDir(h);
  expect(dir !== "").toBe(true);

  const raw = existsSync(join(dir, "transcript.json")) ? readFileSync(join(dir, "transcript.json"), "utf8") : "";
  expect(raw.includes("\n  {")).toBe(true);
  const t = readJson(join(dir, "transcript.json")) as M[] | undefined;
  expect(Array.isArray(t)).toBe(true);
  const msgs = t ?? [];
  expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user", "assistant", "user"]);
  expect(msgs.some((m) => m.role === "system")).toBe(false);
  expect(msgs[0]?.content).toBe("go");
  expect((msgs[1]?.toolCalls ?? []).map((c) => c.id)).toEqual(["c1"]);
  expect(msgs[2]?.toolCallId).toBe("c1");
  expect(typeof msgs[2]?.content === "string" && msgs[2].content.startsWith("hi")).toBe(true);
  expect(String(msgs[3]?.content).startsWith("[mizero] turn 1 · ")).toBe(true);
  expect(msgs[4]?.content).toBe("done");
  expect(msgs[4]?.toolCalls === undefined || msgs[4].toolCalls.length === 0).toBe(true);
  expect(String(msgs[5]?.content).startsWith("[mizero] turn 2 · ")).toBe(true);

  const good = readJson(join(dir, "transcript.last_good.json"));
  expect(Array.isArray(good)).toBe(true);
  expect(good).toEqual(msgs.slice(0, 4));

  expect(h.server.requests).toHaveLength(2);
  const wire = (JSON.parse(h.server.requests[1].body).messages as { role: string }[]).filter((m) => m.role !== "system");
  expect(wire.map((m) => m.role)).toEqual(((good as M[]) ?? []).map((m) => m.role));

  expect(walk(dir).some((f) => f.endsWith(".tmp"))).toBe(false);
}, 20000);

test("t2: transcript.json holds the assistant tool call before the tool runs", async () => {
  const step: Step = {};
  const h = await harness([step]);
  Object.assign(step, call("c1", h.marker));
  const run = h.run(["-p", "go"], { timeoutMs: 15000 });
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 0);
  run.kill("SIGKILL");
  const r = await run;
  expect(r.signal).toBe("SIGKILL");
  expect(spawnSync("pkill", ["-f", h.marker]).status).toBe(0);
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 1);

  const msgs = (readJson(join(sessionDir(h), "transcript.json")) as M[] | undefined) ?? [];
  const last = msgs.at(-1);
  expect(last?.role).toBe("assistant");
  expect((last?.toolCalls ?? []).map((c) => c.id)).toEqual(["c1"]);
  expect(msgs.some((m) => m.role === "tool" && m.toolCallId === "c1")).toBe(false);
}, 20000);
