import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;

const base = join(".ril", "evidence", "S3", process.env.EVIDENCE_VERSION ?? "local", "t6");
const kinds = ["retryable", "overflow", "rejected_input", "fatal"];
const auth: Step = { status: 403, body: '{"error":{"message":"forbidden"}}' };
const missing: Step = { status: 404, body: '{"error":{"message":"model not found"}}' };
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
const pending: { h: H; dir: string; out: string }[] = [];

async function go(name: string, script: Step[]) {
  const h = await createHarness(script);
  const r = await h.run(["-p", "go"], { timeoutMs: 20000 });
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  const dir = join(root, ids[0] ?? "none");
  pending.push({ h, dir, out: join(base, name) });
  const routed = h.server.requests.every((q) => q.method === "POST" && q.path === "/v1/chat/completions");
  for (const q of h.server.requests) if (routed && q.status === 404) q.status = 0;
  const journal = lines(read(join(dir, "journal.jsonl")));
  const out = r.stdout + r.stderr;
  const errs = r.stderr.split("\n").filter((l) => l.startsWith("error:"));
  return {
    h,
    r,
    journal,
    routed,
    errs,
    stack: out.includes("    at "),
    kind: kinds.some((k) => out.includes(k)),
    canary: out.includes(h.canary),
    has: (t: string) => journal.some((y) => y.type === t),
  };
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

test("403 after a good turn: 2 requests, exit 1, one plain error line naming MIZERO_API_KEY, journal error auth 403 then end error, no retry, no revert", async () => {
  const x = await go("auth", [echo(), auth, { text: "never" }]);
  const [err, end] = x.journal.slice(-2);
  expect([
    x.r.status,
    x.h.server.requests.length,
    x.errs.length,
    x.errs[0]?.includes("MIZERO_API_KEY"),
    x.stack,
    x.canary,
    err?.type,
    err?.kind,
    err?.status,
    end?.type,
    end?.reason,
    x.has("retry"),
    x.has("revert"),
  ]).toEqual([1, 2, 1, true, false, false, "error", "auth", 403, "end", "error", false, false]);
}, 30000);

test("404 as the first request: 1 request, exit 1, one plain error line, journal error fatal 404 then end error, no retry", async () => {
  const x = await go("fatal-first", [missing, { text: "never" }]);
  const [err, end] = x.journal.slice(-2);
  expect([
    x.r.status,
    x.routed,
    x.h.server.requests.length,
    x.errs.length,
    x.stack,
    x.kind,
    err?.type,
    err?.kind,
    err?.status,
    end?.type,
    end?.reason,
    x.has("retry"),
  ]).toEqual([1, true, 1, 1, false, false, "error", "fatal", 404, "end", "error", false]);
}, 30000);

test("404 after a good turn: 2 requests, exit 1, no revert", async () => {
  const x = await go("fatal-later", [echo(), missing, { text: "never" }]);
  expect([x.r.status, x.routed, x.h.server.requests.length, x.errs.length, x.stack, x.has("revert"), x.has("retry")]).toEqual([1, true, 2, 1, false, false, false]);
}, 30000);
