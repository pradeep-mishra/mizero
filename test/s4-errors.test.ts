import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;
type W = { role?: string; content?: unknown; tool_call_id?: string };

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

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

const ids = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).sort() : [];
};

const dirOf = (h: H, id: string) => join(h.home, ".mizero", "sessions", id);

const wire = (h: H, i: number): W[] => (parse(h.server.requests[i]?.body ?? "")?.messages ?? []).filter((m: W) => m?.role !== "system");

const lines = (s: string) => s.split("\n").filter((l) => l.trim());

const noStack = (s: string) => !s.split("\n").some((l) => /^\s+at /.test(l));

const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(ok()).toBe(true);
};

const valid = (v: any) =>
  Array.isArray(v) &&
  v.every(
    (m: any, i: number) =>
      m !== null &&
      typeof m === "object" &&
      ["user", "assistant", "tool"].includes(m.role) &&
      typeof m.content === "string" &&
      (m.toolCalls === undefined ||
        (Array.isArray(m.toolCalls) && m.toolCalls.every((c: any) => c && ["id", "name", "arguments"].every((k) => typeof c[k] === "string")))) &&
      (m.role !== "tool" ||
        (typeof m.toolCallId === "string" &&
          v.slice(0, i).some((p: any) => p?.role === "assistant" && (p.toolCalls ?? []).some((c: any) => c?.id === m.toolCallId)))),
  );

async function withSession(extra: Step[]) {
  const h = await harness([call("c1", "echo hi"), { text: "done" }, ...extra]);
  const a = await h.run(["-p", "first"], { timeoutMs: 15000 });
  expect(a.status).toBe(0);
  expect(ids(h).length).toBe(1);
  return { h, id: ids(h)[0] ?? "none" };
}

async function plainError(h: H, args: string[], names: string) {
  const before = h.server.requests.length;
  const r = await h.run(args, { timeoutMs: 15000 });
  const out = lines(r.stderr);
  expect(r.status).toBe(1);
  expect(out.length).toBe(1);
  expect([out[0]?.startsWith("error:"), out[0]?.includes(names)]).toEqual([true, true]);
  expect(noStack(r.stderr)).toBe(true);
  expect(h.server.requests.length - before).toBe(0);
}

test("t7: --resume with an unknown id exits 1 with one plain error line naming it and sends nothing", async () => {
  const { h } = await withSession([]);
  await plainError(h, ["--resume", "20000101-000000-dead", "-p", "x"], "20000101-000000-dead");
}, 40000);

test("t7: --resume ../x exits 1 with one plain error line naming it and sends nothing", async () => {
  const { h } = await withSession([]);
  await plainError(h, ["--resume", "../x", "-p", "x"], "../x");
}, 40000);

test("t7: --resume with no sessions folder exits 1 with one plain line saying there is no session", async () => {
  const h = await harness([]);
  expect(existsSync(join(h.home, ".mizero", "sessions"))).toBe(false);
  const r = await h.run(["--resume", "-p", "x"], { timeoutMs: 15000 });
  const out = lines(r.stderr);
  expect(r.status).toBe(1);
  expect(out.length).toBe(1);
  expect([out[0]?.startsWith("error:"), /no session/i.test(out[0] ?? "")]).toEqual([true, true]);
  expect(noStack(r.stderr)).toBe(true);
  expect(h.server.requests.length).toBe(0);
}, 40000);

test("t7: --resume of a session without meta.json exits 1 with one plain error line naming meta.json", async () => {
  const { h, id } = await withSession([]);
  rmSync(join(dirOf(h, id), "meta.json"), { force: true });
  await plainError(h, ["--resume", id, "-p", "x"], "meta.json");
}, 40000);

test("t7: truncated transcript.json falls back to transcript.last_good.json with one plain notice", async () => {
  const { h, id } = await withSession([{ text: "resumed" }]);
  const dir = dirOf(h, id);
  const good = parse(read(join(dir, "transcript.last_good.json")));
  expect(valid(good) && good.length > 0).toBe(true);
  writeFileSync(join(dir, "transcript.json"), readFileSync(join(dir, "transcript.json")).subarray(0, 10));

  const r = await h.run(["--resume", id, "-p", "x"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(lines(r.stderr).filter((l) => l.includes("transcript.last_good.json")).length).toBe(1);
  expect(noStack(r.stderr)).toBe(true);
  expect(h.server.requests.length).toBe(3);
  const sent = wire(h, 2);
  const want = [...(good as { role: string; content: string; toolCallId?: string }[]), { role: "user", content: "x" }];
  expect(sent.map((m) => m.role)).toEqual(want.map((m) => m.role));
  expect(sent.every((m, i) => m.role === "assistant" || (m.content === want[i]?.content && (m.tool_call_id ?? "") === (want[i]?.toolCallId ?? "")))).toBe(true);
}, 40000);

test("t7: both transcript files invalid exits 1 with one plain error line and sends nothing", async () => {
  const { h, id } = await withSession([]);
  const dir = dirOf(h, id);
  writeFileSync(join(dir, "transcript.json"), "{not json");
  writeFileSync(join(dir, "transcript.last_good.json"), '[{"role":"tool","content":"x","toolCallId":"zz"}]');
  await plainError(h, ["--resume", id, "-p", "x"], "error:");
}, 40000);

test("t7: a session killed before its first reply (meta.json, no transcript files) resumes or fails with one plain line", async () => {
  const h = await harness([{ text: "late", delayMs: 8000 }, { text: "resumed" }]);
  const first = h.run(["-p", "first"], { timeoutMs: 15000 });
  await waitFor(() => h.server.requests.length === 1);
  first.kill("SIGKILL");
  expect((await first).signal).toBe("SIGKILL");
  const [id] = ids(h);
  const dir = dirOf(h, id ?? "none");
  expect(existsSync(join(dir, "meta.json"))).toBe(true);
  rmSync(join(dir, "transcript.json"), { force: true });
  rmSync(join(dir, "transcript.last_good.json"), { force: true });

  const r = await h.run(["--resume", id ?? "none", "-p", "x"], { timeoutMs: 15000 });
  const out = lines(r.stderr);
  expect(noStack(r.stderr)).toBe(true);
  const failedPlainly = r.status === 1 && out.length === 1 && out[0]!.startsWith("error:") && h.server.requests.length === 1;
  const resumed = r.status === 0 && h.server.requests.length === 2 && valid(parse(read(join(dir, "transcript.json"))));
  expect([failedPlainly, resumed].filter(Boolean).length).toBe(1);
}, 40000);

test("t7: two resumes of one id at once, five rounds, both exit 0 and every file stays valid", async () => {
  const rounds = 5;
  const { h, id } = await withSession(Array.from({ length: rounds * 2 }, (_, i) => [call(`k${i}`, "echo hi"), { text: `r${i}` }]).flat());
  const dir = dirOf(h, id);
  for (let i = 0; i < rounds; i++) {
    const pair = await Promise.all([
      h.run(["--resume", id, "-p", "x"], { timeoutMs: 15000 }),
      h.run(["--resume", id, "-p", "x"], { timeoutMs: 15000 }),
    ]);
    expect(pair.map((r) => r.status)).toEqual([0, 0]);
    expect(pair.every((r) => noStack(r.stderr))).toBe(true);
    expect(valid(parse(read(join(dir, "transcript.json"))))).toBe(true);
    expect(valid(parse(read(join(dir, "transcript.last_good.json"))))).toBe(true);
    expect(parse(read(join(dir, "meta.json")))?.id === id).toBe(true);
    expect(lines(read(join(dir, "journal.jsonl"))).every((l) => parse(l) !== undefined)).toBe(true);
    expect(readdirSync(dir).some((f) => f.endsWith(".tmp"))).toBe(false);
  }
  expect(h.server.requests.length).toBe(2 + rounds * 4);
}, 120000);

test("t7: SIGINT during a resumed request exits 130 and leaves transcript.json and meta.json parseable", async () => {
  const { h, id } = await withSession([{ text: "late", delayMs: 3000 }]);
  const dir = dirOf(h, id);
  const run = h.run(["--resume", id, "-p", "x"], { timeoutMs: 15000 });
  await waitFor(() => h.server.requests.length === 3);
  run.kill("SIGINT");
  const r = await run;
  expect(r.status).toBe(130);
  expect(noStack(r.stderr)).toBe(true);
  expect(valid(parse(read(join(dir, "transcript.json"))))).toBe(true);
  expect(parse(read(join(dir, "meta.json"))) !== undefined).toBe(true);
}, 40000);
