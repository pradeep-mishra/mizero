import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: Awaited<ReturnType<typeof createHarness>>[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const model = "test/journal-model";
const echo: Step = {
  toolCalls: [{ id: "call_e", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Print a short greeting" }) }],
  usage: { prompt_tokens: 100, completion_tokens: 10 },
};
const final: Step = { text: "Done.", usage: { prompt_tokens: 150, completion_tokens: 5 } };

async function harness(script: Step[]) {
  const h = await createHarness(script);
  harnesses.push(h);
  return h;
}

const sessionDir = (h: { home: string }) => {
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  return ids.length === 1 ? join(root, ids[0]) : "";
};

const journalPath = (h: { home: string }) => {
  const d = sessionDir(h);
  return d ? join(d, "journal.jsonl") : "";
};

const readJournal = (h: { home: string }) => {
  const p = journalPath(h);
  return p && existsSync(p) ? readFileSync(p) : Buffer.alloc(0);
};

const rows = (h: { home: string }) => {
  const lines = readJournal(h).toString("utf8").split("\n").filter((l) => l !== "");
  const parsed = lines.map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  });
  expect(parsed.every((r) => r !== null && typeof r === "object")).toBe(true);
  return parsed as Record<string, unknown>[];
};

const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(ok()).toBe(true);
};

const clean = (h: Awaited<ReturnType<typeof createHarness>>) => {
  const text = readJournal(h).toString("utf8");
  expect(text.toLowerCase().includes("authorization")).toBe(false);
  expect(text.includes("apiKey")).toBe(false);
  expect(text.includes("baseURL")).toBe(false);
  expect(text.includes(h.canary)).toBe(false);
  expect(text.includes(h.server.url)).toBe(false);
};

test("t1: a tool run journals start, request, usage, tool, request, usage, end with their fields", async () => {
  const h = await harness([echo, { ...final, delayMs: 1500 }]);
  const run = h.run(["-p", "say hi", "--model", model], { timeoutMs: 15000 });
  await waitFor(() => readJournal(h).toString("utf8").includes('"request"'));
  const prefix = readJournal(h);
  const r = await run;
  expect(r.status).toBe(0);
  const end = readJournal(h);
  expect(end.length).toBeGreaterThanOrEqual(prefix.length);
  expect(end.subarray(0, prefix.length).equals(prefix)).toBe(true);

  const j = rows(h);
  for (const row of j) {
    expect(typeof row.t).toBe("string");
    expect(Number.isNaN(Date.parse(row.t as string))).toBe(false);
    expect(typeof row.type).toBe("string");
  }
  expect(j.map((x) => x.type)).toEqual(["start", "request", "usage", "tool", "request", "usage", "end"]);

  const [start, req1, use1, tool, req2, use2, done] = j;
  expect(start.model).toBe(model);
  expect([h.work, realpathSync(h.work)]).toContain(start.cwd);
  expect(start.resumed).toBe(false);
  for (const q of [req1, req2]) {
    expect(typeof q.turn).toBe("number");
    expect(typeof q.messages).toBe("number");
    expect(q.tools).toBe(1);
  }
  expect([use1.input, use1.output]).toEqual([100, 10]);
  expect([use2.input, use2.output]).toEqual([150, 5]);
  expect(tool.id).toBe("call_e");
  expect(tool.command).toBe("echo hi");
  expect(tool.exit).toBe(0);
  expect(typeof tool.seconds).toBe("number");
  expect(tool.killed).toBe(false);
  expect(typeof tool.output).toBe("string");
  const out = tool.output as string;
  const full = out.startsWith("/") ? out : join(sessionDir(h), out);
  expect(full.startsWith(join(sessionDir(h), "outputs") + "/") || full.startsWith(join(realpathSync(sessionDir(h)), "outputs") + "/")).toBe(true);
  expect(existsSync(full)).toBe(true);
  expect(done.reason).toBe("done");
  clean(h);
}, 20000);

test("t1: a 503 then an answer adds a retry row with kind, attempt, waitMs", async () => {
  const h = await harness([
    { status: 503, headers: { "retry-after": "0" }, body: '{"error":{"message":"busy"}}' },
    { text: "Done.", usage: { prompt_tokens: 10, completion_tokens: 2 } },
  ]);
  const r = await h.run(["-p", "go", "--model", model], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  const j = rows(h);
  const retry = j.find((x) => x.type === "retry");
  expect(retry !== undefined).toBe(true);
  expect(typeof retry!.kind).toBe("string");
  expect(typeof retry!.attempt).toBe("number");
  expect(typeof retry!.waitMs).toBe("number");
  expect(j.at(-1)?.type).toBe("end");
  expect(j.at(-1)?.reason).toBe("done");
  clean(h);
}, 20000);

test("t1: a 404 ends with an error row then end reason error", async () => {
  const h = await harness([{ status: 404, body: '{"error":{"message":"model not found"}}' }]);
  const r = await h.run(["-p", "go", "--model", model], { timeoutMs: 15000 });
  expect(r.status).not.toBe(0);
  expect(h.server.requests).toHaveLength(1);
  expect(h.server.requests[0].method).toBe("POST");
  expect(h.server.requests[0].path.endsWith("/chat/completions")).toBe(true);
  h.server.requests[0].status = 0;
  const j = rows(h);
  expect(j.map((x) => x.type).slice(-2)).toEqual(["error", "end"]);
  const err = j.at(-2)!;
  expect(typeof err.kind).toBe("string");
  expect(err.status).toBe(404);
  expect(typeof err.message).toBe("string");
  expect(j.at(-1)!.reason).toBe("error");
  clean(h);
}, 20000);

test("t1: SIGINT during a delayed step ends with end reason aborted", async () => {
  const h = await harness([{ text: "late", delayMs: 10000 }]);
  const run = h.run(["-p", "go", "--model", model], { timeoutMs: 15000 });
  await waitFor(() => h.server.requests.length === 1);
  run.kill("SIGINT");
  const r = await run;
  expect(r.status).toBe(130);
  const j = rows(h);
  expect(j.at(-1)?.type).toBe("end");
  expect(j.at(-1)?.reason).toBe("aborted");
  clean(h);
}, 20000);

const shell = (command: string): Step => ({
  toolCalls: [{ id: "call_s", name: "bash", arguments: JSON.stringify({ command, description: "Break the journal" }) }],
  usage: { prompt_tokens: 100, completion_tokens: 10 },
});

test("t1: a read-only journal does not break the run", async () => {
  const h = await harness([shell('chmod 444 "$MIZERO_SESSION/journal.jsonl"'), final]);
  const r = await h.run(["-p", "go", "--model", model], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe("Done.");
  expect(r.stderr.includes("    at ")).toBe(false);
  expect(r.stderr.includes("EACCES")).toBe(false);
}, 20000);

test("t1: a deleted session folder does not break the run", async () => {
  const h = await harness([shell('rm -rf "$MIZERO_SESSION"'), final]);
  const r = await h.run(["-p", "go", "--model", model], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe("Done.");
  expect(r.stderr.includes("    at ")).toBe(false);
}, 20000);
