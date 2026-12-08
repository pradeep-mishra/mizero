import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;
type W = { role?: string; content?: unknown };

const base = join(".ril", "evidence", "S3", process.env.EVIDENCE_VERSION ?? "local", "t5");
const tag = randomBytes(6).toString("hex");
const good = `S3-REJ-${tag}`;
const kinds = ["retryable", "overflow", "rejected_input", "fatal"];
const note = (s: number) => `[harness] the provider rejected the request (HTTP ${s}); transcript.json was restored from transcript.last_good.json`;
const rejected = (status: number): Step => ({ status, body: '{"error":{"message":"invalid message"}}' });
const echo = (): Step => ({ toolCalls: [{ id: "call_e", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Print a short greeting" }) }] });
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

async function start(name: string, script: Step[]) {
  const h = await createHarness(script);
  const dir = () => {
    const root = join(h.home, ".mizero", "sessions");
    const ids = existsSync(root) ? readdirSync(root) : [];
    return join(root, ids[0] ?? "none");
  };
  pending.push({ h, dir, out: join(base, name) });
  const wire = (i: number): W[] => (parse(h.server.requests[i]?.body ?? "")?.messages ?? []).filter((m: W) => m?.role !== "system");
  const journal = () => lines(read(join(dir(), "journal.jsonl")));
  return { h, wire, journal };
}

const plain = (r: { stdout: string; stderr: string }) => {
  const out = r.stdout + r.stderr;
  const errs = r.stderr.split("\n").filter((l) => l.startsWith("error:"));
  return { errs, stack: out.includes("    at "), kind: kinds.some((k) => out.includes(k)) };
};

afterAll(async () => {
  const bad: string[] = [];
  for (const { h, dir, out } of pending) {
    mkdirSync(out, { recursive: true });
    for (const f of ["transcript.json", "transcript.last_good.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir(), f))) copyFileSync(join(dir(), f), join(out, f));
    await h.cleanup(out).catch(() => bad.push(out));
  }
  if (bad.length) throw new Error(`cleanup failed: ${bad.length}`);
}, 60000);

test.each([400, 422])("HTTP %i after a good turn restores the last accepted request's messages plus the note and retries once", async (status) => {
  const x = await start(`restore-${status}`, [echo(), rejected(status), { text: good }]);
  const r = await x.h.run(["-p", "go"], { timeoutMs: 20000 });
  const j = x.journal();
  const retried = x.wire(2);
  const last = retried.at(-1);
  expect([
    r.status,
    r.stdout.trim() === good,
    x.h.server.requests.length,
    isDeepStrictEqual(retried.slice(0, -1), x.wire(0)),
    last?.role === "user" && text(last.content) === note(status),
    j.filter((y) => y.type === "revert").length,
    j.filter((y) => y.type === "error").length,
    j.filter((y) => y.type === "error").every((y) => y.kind === "rejected_input"),
    x.h.server.requests.some((q) => q.invariant),
  ]).toEqual([0, true, 3, true, true, 1, 1, true, false]);
}, 30000);

test("rejected twice (400 then 422): 2 requests for the turn, spare never sent, one plain 422 error line, 2 error rows, one revert, end error", async () => {
  const x = await start("twice", [echo(), rejected(400), rejected(422), { text: "never" }]);
  const r = await x.h.run(["-p", "go"], { timeoutMs: 20000 });
  const j = x.journal();
  const p = plain(r);
  const errors = j.filter((y) => y.type === "error");
  expect([
    r.status,
    r.timedOut,
    x.h.server.requests.length,
    p.errs.length,
    p.errs[0]?.startsWith("error: the provider rejected the request (HTTP 422)"),
    p.stack,
    p.kind,
    errors.length,
    errors.every((y) => y.kind === "rejected_input"),
    j.filter((y) => y.type === "revert").length,
    j.at(-1)?.type,
    j.at(-1)?.reason,
  ]).toEqual([1, false, 3, 1, true, false, false, 2, true, 1, "end", "error"]);
}, 30000);

test("rejected first request: 1 request, exit 1, one plain error line, no revert, no crash", async () => {
  const x = await start("first", [rejected(400), { text: "never" }]);
  const r = await x.h.run(["-p", "go"], { timeoutMs: 20000 });
  const j = x.journal();
  const p = plain(r);
  expect([r.status, r.timedOut, x.h.server.requests.length, p.errs.length, p.stack, p.kind, j.some((y) => y.type === "revert"), j.at(-1)?.reason]).toEqual([
    1,
    false,
    1,
    1,
    false,
    false,
    false,
    "error",
  ]);
}, 30000);

test("resumed run whose first request is rejected: 1 request in that run, exit 1, no revert", async () => {
  const x = await start("resume", [{ text: "first" }, rejected(400), { text: "never" }]);
  const a = await x.h.run(["-p", "go"], { timeoutMs: 20000 });
  const b = await x.h.run(["--resume", "-p", "again"], { timeoutMs: 20000 });
  const j = x.journal();
  const p = plain(b);
  expect([a.status, b.status, b.timedOut, x.h.server.requests.length, p.errs.length, p.stack, j.some((y) => y.type === "revert")]).toEqual([0, 1, false, 2, 1, false, false]);
}, 40000);
