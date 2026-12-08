import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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

const call = (id: string, command: string, usage: object): Step => ({
  toolCalls: [{ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a command" }) }],
  usage,
});

const ids = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).sort() : [];
};

const parse = (text: string): any => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const wire = (h: H, i: number): W[] => (parse(h.server.requests[i]?.body ?? "")?.messages ?? []).filter((m: W) => m?.role !== "system");

const fromOther = (h: H, args: string[]) =>
  h.run(["-c", 'cd other && exec "$0" "$@"', process.env.MIZERO_BIN!, ...args], { bin: "/bin/sh", timeoutMs: 15000 });

async function resumeCase(args: (id: string) => string[]) {
  const h = await harness([
    call("a1", "cd sub", { prompt_tokens: 100, completion_tokens: 10 }),
    { text: "A done.", usage: { prompt_tokens: 150, completion_tokens: 5 } },
    call("b1", "pwd", { prompt_tokens: 20, completion_tokens: 3 }),
    { text: "B done.", usage: { prompt_tokens: 30, completion_tokens: 4 } },
  ]);
  mkdirSync(join(h.work, "sub"));
  mkdirSync(join(h.work, "other"));
  const a = await h.run(["-p", "first"], { timeoutMs: 15000 });
  expect(a.status).toBe(0);
  const [id] = ids(h);
  expect(ids(h).length).toBe(1);
  const dir = join(h.home, ".mizero", "sessions", id ?? "none");
  const metaA = parse(existsSync(join(dir, "meta.json")) ? readFileSync(join(dir, "meta.json"), "utf8") : "") ?? {};

  const b = await fromOther(h, args(id ?? ""));
  expect(b.status).toBe(0);
  expect(h.server.requests.length).toBe(4);

  const prior = wire(h, 1);
  const first = wire(h, 2);
  expect(prior.length > 0).toBe(true);
  expect(JSON.stringify(first.slice(0, prior.length)) === JSON.stringify(prior)).toBe(true);
  expect(first.slice(prior.length).map((m) => [m.role, String(m.content).split(" · ")[0]])).toEqual([
    ["assistant", "A done."],
    ["user", "[mizero] turn 2"],
    ["user", "next"],
  ]);

  const pwd = wire(h, 3).find((m) => m.role === "tool" && m.tool_call_id === "b1");
  const line = typeof pwd?.content === "string" ? pwd.content.split("\n")[0] : "";
  expect(line.endsWith("/sub")).toBe(true);

  expect(ids(h)).toEqual([id]);
  const meta = parse(existsSync(join(dir, "meta.json")) ? readFileSync(join(dir, "meta.json"), "utf8") : "") ?? {};
  expect(metaA.turns).toBe(2);
  expect([meta.turns, meta.inputTokens, meta.outputTokens]).toEqual([metaA.turns + 2, metaA.inputTokens + 50, metaA.outputTokens + 7]);

  const rows = (existsSync(join(dir, "journal.jsonl")) ? readFileSync(join(dir, "journal.jsonl"), "utf8") : "")
    .split("\n")
    .filter(Boolean)
    .map(parse);
  expect(rows.filter((r) => r?.type === "start").map((r) => r.resumed)).toEqual([false, true]);
}

test("t5: --resume (latest) from another folder continues A with its messages, tracked cwd, turns and counters", async () => {
  await resumeCase(() => ["--resume", "-p", "next"]);
}, 40000);

test("t5: --resume <id> from another folder continues A with its messages, tracked cwd, turns and counters", async () => {
  await resumeCase((id) => ["--resume", id, "-p", "next"]);
}, 40000);

test("t5: with two sessions, --resume picks the later and --resume <older id> picks the older", async () => {
  const h = await harness([{ text: "a" }, { text: "c" }, { text: "x1" }, { text: "x2" }]);
  expect((await h.run(["-p", "alpha-prompt"], { timeoutMs: 15000 })).status).toBe(0);
  await new Promise((r) => setTimeout(r, 1100));
  expect((await h.run(["-p", "gamma-prompt"], { timeoutMs: 15000 })).status).toBe(0);
  const list = ids(h);
  expect(list.length).toBe(2);

  expect((await h.run(["--resume", "-p", "x"], { timeoutMs: 15000 })).status).toBe(0);
  const latest = h.server.requests[2]?.body ?? "";
  expect([latest.includes("gamma-prompt"), latest.includes("alpha-prompt")]).toEqual([true, false]);

  expect((await h.run(["--resume", list[0] ?? "none", "-p", "x"], { timeoutMs: 15000 })).status).toBe(0);
  const older = h.server.requests[3]?.body ?? "";
  expect([older.includes("alpha-prompt"), older.includes("gamma-prompt")]).toEqual([true, false]);
  expect(ids(h)).toEqual(list);
}, 40000);

test("t9: -p --resume ignores stray files in the sessions folder, resumes the -p session and meta.model follows --model", async () => {
  const h = await harness([{ text: "a" }, { text: "b" }]);
  expect((await h.run(["-p", "alpha-prompt"], { timeoutMs: 15000 })).status).toBe(0);
  const [id] = ids(h);
  const root = join(h.home, ".mizero", "sessions");
  writeFileSync(join(root, "zzzz-notes.txt"), "notes");
  writeFileSync(join(root, "99999999-999999-ffff"), "");
  const r = await h.run(["--resume", "--model", "test/resumed", "-p", "x"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  const body = parse(h.server.requests[1]?.body ?? "") ?? {};
  expect([JSON.stringify(body.messages ?? []).includes("alpha-prompt"), body.model]).toEqual([true, "test/resumed"]);
  expect(ids(h)).toEqual([id, "99999999-999999-ffff", "zzzz-notes.txt"].sort());
  expect(parse(readFileSync(join(root, id ?? "none", "meta.json"), "utf8"))?.model).toBe("test/resumed");
}, 40000);
