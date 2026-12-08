import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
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

const model = "test/meta-model";

const sessionDir = (h: { home: string }) => {
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  return ids.length === 1 ? join(root, ids[0]) : "";
};

const readMeta = (dir: string): Record<string, unknown> => {
  const path = join(dir, "meta.json");
  if (!dir || !existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
};

const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(ok()).toBe(true);
};

test("t3: meta.json holds id, cwd, model, createdAt, summed counters, transcript hash and tracked cwd", async () => {
  const h = await harness([
    {
      toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: "cd sub", description: "Enter sub" }) }],
      usage: { prompt_tokens: 100, completion_tokens: 10 },
    },
    { text: "done", usage: { prompt_tokens: 150, completion_tokens: 5 } },
  ]);
  mkdirSync(join(h.work, "sub"));
  const r = await h.run(["-p", "go", "--model", model], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  const dir = sessionDir(h);
  expect(dir !== "").toBe(true);
  const meta = readMeta(dir);

  expect(Object.keys(meta).sort()).toEqual(
    ["id", "cwd", "model", "createdAt", "turns", "inputTokens", "outputTokens", "transcriptHash", "trackedCwd"].sort(),
  );
  expect(meta.id).toBe(basename(dir));
  expect(/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(String(meta.id))).toBe(true);
  expect([h.work, realpathSync(h.work)]).toContain(meta.cwd);
  expect(meta.model).toBe(model);
  expect(typeof meta.createdAt === "string" && !Number.isNaN(Date.parse(meta.createdAt))).toBe(true);
  expect(meta.turns).toBe(2);
  expect(meta.inputTokens).toBe(250);
  expect(meta.outputTokens).toBe(15);
  expect(typeof meta.trackedCwd === "string" && meta.trackedCwd.endsWith("/sub")).toBe(true);
  const transcript = join(dir, "transcript.json");
  const hash = existsSync(transcript) ? createHash("sha256").update(readFileSync(transcript)).digest("hex") : "missing";
  expect(meta.transcriptHash === hash).toBe(true);
}, 20000);

test("t3: meta.json is written at session creation, before the first request finishes", async () => {
  const h = await harness([{ text: "late", delayMs: 3000 }]);
  const run = h.run(["-p", "go", "--model", model], { timeoutMs: 15000 });
  await waitFor(() => h.server.requests.length === 1);
  run.kill("SIGKILL");
  const r = await run;
  expect(r.signal).toBe("SIGKILL");
  const meta = readMeta(sessionDir(h));
  expect(/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(String(meta.id))).toBe(true);
  expect(meta.turns).toBe(0);
}, 20000);
