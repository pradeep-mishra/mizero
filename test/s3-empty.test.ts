import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;

const base = join(".ril", "evidence", "S3", process.env.EVIDENCE_VERSION ?? "local", "t1");
const tag = randomBytes(6).toString("hex");
const good = `S3-EMPTY-${tag}`;
const emptyLine = "error: the model returned an empty reply 4 times; try again, or check model in ~/.mizero/config.json";
const kinds = ["retryable", "overflow", "rejected_input", "auth", "fatal"];
const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const lines = (s: string) => s.split("\n").filter((l) => l).map(parse).filter((x) => x);
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");
const pending: { h: H; dir: string; out: string }[] = [];

async function go(name: string, script: Step[]) {
  const h = await createHarness(script);
  const r = await h.run(["-p", "go"], { timeoutMs: 20000 });
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  const dir = join(root, ids[0] ?? "none");
  pending.push({ h, dir, out: join(base, name) });
  const journal = lines(read(join(dir, "journal.jsonl")));
  const transcript = (parse(read(join(dir, "transcript.json"))) ?? []) as { role?: string; content?: unknown; tool_calls?: unknown[] }[];
  const meta = parse(read(join(dir, "meta.json"))) ?? {};
  const assistants = transcript.filter((m) => m.role === "assistant");
  const emptyAssistant = assistants.some((m) => !text(m.content) && !m.tool_calls?.length);
  const errs = r.stderr.split("\n").filter((l) => l.trim() !== "");
  return { h, r, journal, transcript, meta, assistants, emptyAssistant, errs, retries: journal.filter((x) => x.type === "retry") };
}

afterAll(async () => {
  const bad: string[] = [];
  for (const { h, dir, out } of pending) {
    mkdirSync(out, { recursive: true });
    for (const f of ["transcript.json", "transcript.last_good.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out).catch(() => bad.push(out));
  }
  if (bad.length) throw new Error(`cleanup failed: ${bad.length}`);
}, 60000);

test("three empty replies then a good one: retried with equal bodies, 3 empty retry rows, one turn, no empty message saved", async () => {
  const x = await go("three", [{}, {}, {}, { text: good }]);
  const bodies = x.h.server.requests.map((q) => q.body);
  expect([
    x.r.status,
    x.r.stdout.trim() === good,
    bodies.length,
    bodies.every((b) => b === bodies[0]),
    x.retries.length,
    x.retries.every((y) => y.kind === "empty" && y.waitMs === 0),
    x.retries.map((y) => y.attempt).join(","),
    x.journal.some((y) => y.type === "error"),
    x.meta.turns,
    x.assistants.length,
    text(x.assistants[0]?.content) === good,
    x.emptyAssistant,
  ]).toEqual([0, true, 4, true, 3, true, "1,2,3", false, 1, 1, true, false]);
}, 30000);

test("four empty replies: 4 requests, exit 1, one plain empty-reply error line, journal ends error empty then end error", async () => {
  const x = await go("four", [{}, {}, {}, {}, { text: "never" }]);
  const out = x.r.stdout + x.r.stderr;
  const tail = x.journal.slice(-2);
  expect([
    x.r.status,
    x.h.server.requests.length,
    x.errs.at(-1) === emptyLine,
    x.errs.filter((l) => l.startsWith("error:")).length,
    out.includes("    at "),
    kinds.some((k) => x.r.stderr.includes(k)),
    tail[0]?.type,
    tail[0]?.kind,
    tail[1]?.type,
    tail[1]?.reason,
    x.journal.filter((y) => y.type === "error").length,
    x.emptyAssistant,
  ]).toEqual([1, 4, true, 1, false, false, "error", "empty", "end", "error", 1, false]);
}, 30000);

test("reasoning only counts as empty: one empty retry row, then the answer", async () => {
  const x = await go("reasoning", [{ reasoning: "thinking" }, { text: "ok" }]);
  expect([x.r.status, x.r.stdout.trim(), x.h.server.requests.length, x.retries.length, x.retries[0]?.kind, x.retries[0]?.attempt, x.emptyAssistant]).toEqual([
    0,
    "ok",
    2,
    1,
    "empty",
    1,
    false,
  ]);
}, 30000);

test("control: a tool call with no text is not empty, one request per step, no retry row", async () => {
  const call = { id: "c1", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Say hi" }) };
  const x = await go("control", [{ toolCalls: [call] }, { text: good }]);
  expect([x.r.status, x.r.stdout.trim() === good, x.h.server.requests.length, x.retries.length]).toEqual([0, true, 2, 0]);
}, 30000);
