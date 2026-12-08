import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;
type W = { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string }[] };
type M = { role?: string; content?: unknown; toolCallId?: string };

const harnesses: H[] = [];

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

const parse = (text: string): any => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const ids = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).sort() : [];
};

const wire = (h: H, i: number): W[] => (parse(h.server.requests[i]?.body ?? "")?.messages ?? []).filter((m: W) => m?.role !== "system");

const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(ok()).toBe(true);
};

const gone = (h: H) => spawnSync("pgrep", ["-f", h.marker]).status === 1;

async function killOnMarker(h: H, args: string[]) {
  const run = h.run(args, { timeoutMs: 15000 });
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 0);
  run.kill("SIGKILL");
  const r = await run;
  expect(r.signal).toBe("SIGKILL");
  expect(spawnSync("pkill", ["-f", h.marker]).status).toBe(0);
  await waitFor(() => (spawnSync("pkill", ["-9", "-f", h.marker]), gone(h)));
}

const afterCall = (msgs: W[], id: string) => {
  const at = msgs.findIndex((m) => m.role === "assistant" && (m.tool_calls ?? []).some((c) => c?.id === id));
  return at < 0 ? [] : msgs.slice(at + 1);
};

const interrupted = (m: W | undefined, id: string) => m?.role === "tool" && m.tool_call_id === id && m.content === "[interrupted]";

async function repairCase(resume: (id: string) => string[]) {
  const steps: Step[] = [{}, { text: "resumed" }];
  const h = await harness(steps);
  Object.assign(steps[0]!, call("c1", h.marker));
  await killOnMarker(h, ["-p", "go"]);
  const [id] = ids(h);
  expect(ids(h).length).toBe(1);

  const r = await h.run(resume(id ?? "none"), { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(h.server.requests.length).toBe(2);
  expect(h.server.requests[1]?.invariant).toBe(false);
  const rest = afterCall(wire(h, 1), "c1");
  expect(interrupted(rest[0], "c1")).toBe(true);
  expect([rest[1]?.role, rest[1]?.content]).toEqual(["user", "next"]);

  const path = join(h.home, ".mizero", "sessions", id ?? "none", "transcript.json");
  const disk = (parse(existsSync(path) ? readFileSync(path, "utf8") : "") ?? []) as M[];
  expect(disk.some((m) => m.role === "tool" && m.toolCallId === "c1" && m.content === "[interrupted]")).toBe(true);
  expect(gone(h)).toBe(true);
}

test("t6: --resume (latest) adds [interrupted] for the killed call and the server accepts it", async () => {
  await repairCase(() => ["--resume", "-p", "next"]);
}, 40000);

test("t6: --resume <id> adds [interrupted] for the killed call and the server accepts it", async () => {
  await repairCase((id) => ["--resume", id, "-p", "next"]);
}, 40000);

test("t6: kill twice, resume twice gives one [interrupted] per call and no orphan tool result", async () => {
  const steps: Step[] = [{}, {}, { text: "end" }];
  const h = await harness(steps);
  Object.assign(steps[0]!, call("c1", h.marker));
  Object.assign(steps[1]!, call("c2", h.marker));

  await killOnMarker(h, ["-p", "go"]);
  await killOnMarker(h, ["--resume", "-p", "again"]);
  const r = await h.run(["--resume", "-p", "last"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(h.server.requests.length).toBe(3);
  expect(h.server.requests.some((q) => q.invariant)).toBe(false);

  const msgs = wire(h, 2);
  const tools = msgs.filter((m) => m.role === "tool");
  expect(tools.filter((m) => interrupted(m, "c1")).length).toBe(1);
  expect(tools.filter((m) => interrupted(m, "c2")).length).toBe(1);
  expect(interrupted(afterCall(msgs, "c1")[0], "c1")).toBe(true);
  expect(interrupted(afterCall(msgs, "c2")[0], "c2")).toBe(true);
  const known = new Set(msgs.flatMap((m) => (m.tool_calls ?? []).map((c) => c?.id)));
  expect(tools.every((m) => known.has(m.tool_call_id))).toBe(true);
  expect(gone(h)).toBe(true);
}, 60000);

async function staleCase(step: Step, end: (h: H, run: ReturnType<H["run"]>) => Promise<void>) {
  const steps: Step[] = [{}, step];
  const h = await harness(steps);
  Object.assign(steps[0]!, call("c1", h.marker));
  await killOnMarker(h, ["-p", "go"]);
  const [id] = ids(h);
  await end(h, h.run(["--resume", "-p", "next"], { timeoutMs: 15000 }));
  const dir = join(h.home, ".mizero", "sessions", id ?? "none");
  const path = join(dir, "transcript.json");
  const hash = existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "missing";
  const meta = parse(existsSync(join(dir, "meta.json")) ? readFileSync(join(dir, "meta.json"), "utf8") : "");
  expect([typeof meta?.transcriptHash, hash.length]).toEqual(["string", 64]);
  expect(meta?.transcriptHash === hash).toBe(true);
  expect(gone(h)).toBe(true);
}

test("t6: meta.json transcriptHash matches transcript.json after a repair when the resumed run is killed mid-request", async () => {
  await staleCase({ text: "late", delayMs: 8000 }, async (h, run) => {
    await waitFor(() => h.server.requests.length === 2);
    run.kill("SIGKILL");
    expect((await run).signal).toBe("SIGKILL");
  });
}, 40000);

test("t6: meta.json transcriptHash matches transcript.json after a repair when the resumed request gets a 404", async () => {
  await staleCase({ status: 404, body: '{"error":{"message":"model not found"}}' }, async (h, run) => {
    const r = await run;
    expect(h.server.requests.map((q) => q.status)).toEqual([200, 404]);
    h.server.requests[1]!.status = 0;
    expect(r.status).toBe(1);
  });
}, 40000);
