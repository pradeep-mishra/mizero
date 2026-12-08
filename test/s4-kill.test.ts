import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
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

const hashOf = (path: string) => (existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "");

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const readJson = (path: string): unknown => (path && existsSync(path) ? parse(readFileSync(path, "utf8")) : undefined);

const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(ok()).toBe(true);
};

type M = { role?: string; content?: unknown; toolCalls?: { id?: string }[]; toolCallId?: string };

test("t4: SIGKILL mid-tool leaves a whole session dir", async () => {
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

  const dir = sessionDir(h);
  expect(dir !== "").toBe(true);
  const names = (dir ? readdirSync(dir) : []).filter((n) => n !== "cwd").sort();
  expect(names).toEqual(["journal.jsonl", "meta.json", "outputs", "transcript.json", "transcript.last_good.json"]);

  const msgs = readJson(join(dir, "transcript.json")) as M[] | undefined;
  expect(Array.isArray(msgs)).toBe(true);
  const last = (msgs ?? []).at(-1);
  expect(last?.role).toBe("assistant");
  expect((last?.toolCalls ?? []).map((c) => c.id)).toEqual(["c1"]);
  expect(Array.isArray(readJson(join(dir, "transcript.last_good.json")))).toBe(true);

  const lines = readFileSync(join(dir, "journal.jsonl"), "utf8").split("\n").filter(Boolean);
  const rows = lines.map((l) => parse(l) as { type?: string } | undefined);
  expect(rows.length > 0).toBe(true);
  expect(rows.every((row) => row !== undefined && typeof row === "object")).toBe(true);
  expect(rows.some((row) => row?.type === "tool" || row?.type === "end")).toBe(false);

  const meta = readJson(join(dir, "meta.json")) as { id?: unknown; turns?: unknown; transcriptHash?: unknown } | undefined;
  expect(meta !== undefined).toBe(true);
  expect(/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(String(meta?.id))).toBe(true);
  expect(meta?.id === basename(dir)).toBe(true);
  expect(meta?.turns).toBe(1);
  expect(meta?.transcriptHash === hashOf(join(dir, "transcript.json"))).toBe(true);
}, 20000);

test("t4: SIGKILL during a text reply leaves a paired transcript and a valid meta.json", async () => {
  const h = await harness([call("c1", "echo hi"), { text: "late", delayMs: 3000 }]);
  const run = h.run(["-p", "go"], { timeoutMs: 15000 });
  await waitFor(() => h.server.requests.length === 2);
  run.kill("SIGKILL");
  const r = await run;
  expect(r.signal).toBe("SIGKILL");

  const dir = sessionDir(h);
  expect(dir !== "").toBe(true);
  const msgs = readJson(join(dir, "transcript.json")) as M[] | undefined;
  expect(Array.isArray(msgs)).toBe(true);
  const list = msgs ?? [];
  const last = list.at(-1);
  expect(last?.role).toBe("user");
  expect(String(last?.content).startsWith("[mizero] turn 1 · ")).toBe(true);
  expect(list.at(-2)?.role).toBe("tool");
  expect(list.at(-2)?.toolCallId).toBe("c1");
  expect((list.at(-3)?.toolCalls ?? []).map((c) => c.id)).toEqual(["c1"]);
  expect(typeof readJson(join(dir, "meta.json")) === "object").toBe(true);
}, 20000);

test("t4: SIGKILL on the second call of a step keeps the first call's result and meta in sync", async () => {
  const step: Step = {};
  const h = await harness([step]);
  mkdirSync(join(h.work, "sub"));
  const args = (command: string) => JSON.stringify({ command, description: "Run a command" });
  Object.assign(step, {
    toolCalls: [
      { id: "c1", name: "bash", arguments: args("cd sub && echo did-c1 > ../side-effect") },
      { id: "c2", name: "bash", arguments: args(h.marker) },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 2 },
  });
  const run = h.run(["-p", "go"], { timeoutMs: 15000 });
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 0);
  run.kill("SIGKILL");
  const r = await run;
  expect(r.signal).toBe("SIGKILL");
  expect(spawnSync("pkill", ["-f", h.marker]).status).toBe(0);
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 1);
  expect(existsSync(join(h.work, "side-effect"))).toBe(true);

  const dir = sessionDir(h);
  expect(dir !== "").toBe(true);
  const list = (readJson(join(dir, "transcript.json")) as M[] | undefined) ?? [];
  const at = list.findIndex((m) => m.role === "assistant" && (m.toolCalls ?? []).some((c) => c.id === "c1"));
  expect(at >= 0).toBe(true);
  expect(list[at + 1]?.role).toBe("tool");
  expect(list[at + 1]?.toolCallId).toBe("c1");

  const meta = readJson(join(dir, "meta.json")) as { trackedCwd?: unknown; transcriptHash?: unknown } | undefined;
  expect(String(meta?.trackedCwd).endsWith("/sub")).toBe(true);
  expect(meta?.transcriptHash === hashOf(join(dir, "transcript.json"))).toBe(true);
}, 20000);
