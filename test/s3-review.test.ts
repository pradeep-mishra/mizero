import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;
type W = { role?: string; content?: unknown };

const base = join(".ril", "evidence", "S3", process.env.EVIDENCE_VERSION ?? "local", "review");
const tag = randomBytes(6).toString("hex");
const good = `S3-REVIEW-${tag}`;
const kinds = ["retryable", "overflow", "rejected_input", "fatal"];
const noteHead = "[harness] the provider rejected";
const fail500: Step = { status: 500, headers: { "retry-after": "0" } };
const rejected: Step = { status: 400, body: '{"error":{"message":"invalid message"}}' };
const overflow: Step = { status: 400, body: '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}' };
const call = (id: string) => ({ id, name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Print a short greeting" }) });
const echo = (usage?: object, id = "call_e"): Step => ({ toolCalls: [call(id)], usage });
const summary: Step = { text: "## Goal\nsum" };
const big = "B".repeat(60000);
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
const pending: { h: H; dir: () => string; out: string }[] = [];

async function go(name: string, script: Step[], prompt = "go", contextWindow?: number) {
  const h = await createHarness(script);
  if (contextWindow) writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false, contextWindow }));
  const dir = () => {
    const root = join(h.home, ".mizero", "sessions");
    const ids = existsSync(root) ? readdirSync(root) : [];
    return join(root, ids[0] ?? "none");
  };
  pending.push({ h, dir, out: join(base, name) });
  const r = await h.run(["-p", prompt], { timeoutMs: 30000 });
  const body = (i: number): any => parse(h.server.requests[i]?.body ?? "") ?? {};
  const wire = (i: number): W[] => (body(i).messages ?? []).filter((m: W) => m?.role !== "system");
  const journal = lines(read(join(dir(), "journal.jsonl")));
  const errs = r.stderr.split("\n").filter((l) => l.startsWith("error:"));
  const out = r.stdout + r.stderr;
  const plain = errs.length === 1 && !out.includes("    at ") && !kinds.some((k) => out.includes(k));
  const noted = h.server.requests.some((q) => q.body.includes(noteHead));
  return { h, r, journal, body, wire, errs, plain, noted, n: h.server.requests.length };
}

afterAll(async () => {
  const bad: string[] = [];
  for (const { h, dir, out } of pending) {
    mkdirSync(out, { recursive: true });
    for (const f of ["transcript.json", "transcript.last_good.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir(), f))) copyFileSync(join(dir(), f), join(out, f));
    await h.cleanup(out).catch(() => bad.push(out));
  }
  if (bad.length) throw new Error(`cleanup failed: ${bad.length}`);
}, 60000);

test("separate budgets: three 500s then one empty reply then the answer ends exit 0 with the answer", async () => {
  const x = await go("5xx-then-empty", [fail500, fail500, fail500, {}, { text: good }]);
  expect([x.r.status, x.r.stdout.trim() === good, x.n]).toEqual([0, true, 5]);
}, 40000);

test("separate budgets: three empty replies then two 500s then the answer ends exit 0 with the answer", async () => {
  const x = await go("empty-then-5xx", [{}, {}, {}, fail500, fail500, { text: good }]);
  expect([x.r.status, x.r.stdout.trim() === good, x.n]).toEqual([0, true, 6]);
}, 40000);

test("a tool call with an empty id is not restored: no revert row, no restore note sent, one plain error line, exit 1", async () => {
  const x = await go("empty-id", [echo(), { toolCalls: [call("")] }, { text: "never" }]);
  expect([
    x.r.status,
    x.journal.some((y) => y.type === "revert"),
    x.noted,
    x.plain,
    x.journal.at(-1)?.type === "end" && x.journal.at(-1)?.reason === "error",
    x.h.server.requests.some((q) => q.invariant),
  ]).toEqual([1, false, false, true, true, false]);
}, 40000);

test("a rejection after a threshold compaction in the same submit is not restored: every later request keeps the summary, exit 1, spare never sent", async () => {
  const x = await go("compact-then-reject", [echo({ prompt_tokens: 30000, completion_tokens: 1 }), summary, rejected, { text: "never" }], big, 40000);
  const s = x.h.server.requests.findIndex((_, i) => !("tools" in x.body(i)));
  const later = x.h.server.requests.map((_, i) => i).filter((i) => s >= 0 && i > s);
  expect([
    s,
    later.length > 0 && later.every((i) => text(x.wire(i)[0]?.content).startsWith("<summary>")),
    x.journal.filter((y) => y.type === "compact").length,
    x.journal.some((y) => y.type === "revert"),
    x.noted,
    x.r.status,
    x.n,
    x.plain,
    x.errs[0]?.startsWith("error: the provider rejected the request (HTTP 400)"),
    x.h.server.requests.some((q) => q.invariant),
  ]).toEqual([1, true, 1, false, false, 1, 3, true, true, false]);
}, 60000);

test("an overflow on the retry after a restore still gets its one compaction and the answer arrives", async () => {
  const x = await go("restore-then-overflow", [echo(), echo(undefined, "call_f"), rejected, overflow, summary, { text: good }], big, 40000);
  const errors = x.journal.filter((y) => y.type === "error");
  const compacts = x.journal.filter((y) => y.type === "compact");
  expect([
    x.r.status,
    x.r.stdout.trim() === good,
    x.n,
    x.journal.filter((y) => y.type === "revert").length,
    compacts.length,
    compacts[0]?.reason,
    "tools" in x.body(4),
    text(x.wire(5)[0]?.content).startsWith("<summary>"),
    errors.map((y) => y.kind).sort().join(","),
    x.journal.at(-1)?.type === "end" && x.journal.at(-1)?.reason === "done",
    x.h.server.requests.some((q) => q.invariant),
  ]).toEqual([0, true, 6, 1, 1, "overflow", false, true, "overflow,rejected_input", true, false]);
}, 60000);
