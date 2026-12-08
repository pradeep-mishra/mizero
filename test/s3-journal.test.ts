import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;

const base = join(".ril", "evidence", "S3", process.env.EVIDENCE_VERSION ?? "local", "t7");
const tag = randomBytes(6).toString("hex");
const revertReply = `S3-REVERT-${tag}`;
const overflow: Step = { status: 400, body: '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}' };
const rejected: Step = { status: 400, body: '{"error":{"message":"invalid message"}}' };
const auth: Step = { status: 403, body: '{"error":{"message":"forbidden"}}' };
const missing = (body = '{"error":{"message":"model not found"}}'): Step => ({ status: 404, body });
const fail500 = (wait = "0"): Step => ({ status: 500, headers: { "retry-after": wait }, body: '{"error":{"message":"server error"}}' });
const never: Step = { text: "never" };
const bash = (id: string, command: string): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a step" }) }] });
const edit = `python3 -c "import json,os;p=os.environ['MIZERO_SESSION']+'/transcript.json';m=json.load(open(p));del m[1:4];json.dump(m,open(p,'w'),indent=2)"`;
const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const lines = (s: string) => s.split("\n").filter((l) => l).map(parse).filter((x) => x);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pending: { h: H; dir: () => string; out: string }[] = [];

async function start(name: string, script: Step[]) {
  const h = await createHarness(script);
  const dir = () => {
    const root = join(h.home, ".mizero", "sessions");
    const ids = existsSync(root) ? readdirSync(root) : [];
    return join(root, ids[0] ?? "none");
  };
  pending.push({ h, dir, out: join(base, name) });
  const journal = () => lines(read(join(dir(), "journal.jsonl")));
  const routed = () => h.server.requests.every((q) => q.method === "POST" && q.path === "/v1/chat/completions");
  const settle = () => {
    const ok = routed();
    for (const q of h.server.requests) if (ok && q.status === 404) q.status = 0;
    return ok;
  };
  return { h, journal, settle, invariant: () => h.server.requests.some((q) => q.invariant) };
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

test.each([
  ["empty", [{}, {}, {}, {}, never]],
  ["overflow", [overflow, never]],
  ["rejected_input", [rejected, never]],
  ["auth", [auth, never]],
  ["fatal", [missing(), never]],
  ["retryable", [fail500(), fail500(), fail500(), fail500(), fail500(), never]],
] as [string, Step[]][])("kinds: the last error row's kind is %s, followed by end error", async (kind, script) => {
  const x = await start(`kind-${kind}`, script);
  const r = await x.h.run(["-p", "go"], { timeoutMs: 30000 });
  const routed = x.settle();
  const j = x.journal();
  const at = j.map((y) => y.type).lastIndexOf("error");
  expect([r.status, routed, j[at]?.kind, at === j.length - 2, j.at(-1)?.type, j.at(-1)?.reason, x.invariant()]).toEqual([1, true, kind, true, "end", "error", false]);
}, 40000);

test("mixed: empty, then 500, then a length cut, then the rest: joined stdout, empty retry before retryable retry, no error row", async () => {
  const x = await start("mixed", [{}, fail500(), { text: "Part one, ", finishReason: "length" }, { text: "part two." }]);
  const r = await x.h.run(["-p", "go"], { timeoutMs: 30000 });
  const j = x.journal();
  const empty = j.findIndex((y) => y.type === "retry" && y.kind === "empty");
  const retryable = j.findIndex((y) => y.type === "retry" && y.kind === "retryable");
  expect([r.status, r.stdout.trim() === "Part one, part two.", empty >= 0, retryable > empty, j.some((y) => y.type === "error"), x.invariant()]).toEqual([
    0,
    true,
    true,
    true,
    false,
    false,
  ]);
}, 40000);

test.each([
  ["html", "<html>oops</html>", ["oops", "<html"]],
  ["empty", "", []],
  ["large", "S3BODY".repeat(Math.ceil((1 << 20) / 6)), ["S3BODY"]],
] as [string, string, string[]][])("bodies: a 404 with a %s body gives one short plain error line and no part of the body", async (name, body, parts) => {
  const x = await start(`body-${name}`, [missing(body), never]);
  const r = await x.h.run(["-p", "go"], { timeoutMs: 30000 });
  const routed = x.settle();
  const out = r.stdout + r.stderr;
  const errs = r.stderr.split("\n").filter((l) => l.trim() !== "");
  expect([
    r.status,
    routed,
    x.h.server.requests.length,
    errs.length,
    errs[0]?.startsWith("error:"),
    (errs[0]?.length ?? 0) < 300,
    out.includes("    at "),
    out.includes(x.h.canary),
    parts.some((p) => out.includes(p)),
    x.invariant(),
  ]).toEqual([1, true, 1, 1, true, true, false, false, false, false]);
}, 40000);

test("--json: a 403 gives only JSON lines ending with an error event whose message is the plain auth line", async () => {
  const x = await start("json-auth", [auth, never]);
  const r = await x.h.run(["-p", "go", "--json"], { timeoutMs: 30000 });
  const events = r.stdout.split("\n").filter((l) => l !== "").map(parse);
  const last = events.at(-1);
  const msg = String(last?.message ?? "");
  expect([
    r.status,
    events.length > 0 && events.every((e) => e && typeof e === "object"),
    last?.type,
    msg.includes("MIZERO_API_KEY"),
    msg.includes("\n"),
    msg.includes("    at "),
    ["retryable", "overflow", "rejected_input", "fatal"].some((k) => msg.includes(k)),
    x.invariant(),
  ]).toEqual([1, true, "error", true, false, false, false, false]);
}, 40000);

test("--json: a rejected edit is restored, a notice event comes before done with the final reply, all lines JSON", async () => {
  const x = await start("json-revert", [bash("call_n", `echo NOISE-${tag}`), bash("call_d", edit), rejected, { text: revertReply }]);
  const r = await x.h.run(["-p", "go", "--json"], { timeoutMs: 30000 });
  const events = r.stdout.split("\n").filter((l) => l !== "").map(parse);
  const notice = events.findIndex((e) => e?.type === "notice" && e.text === "the provider rejected the request; restored the last good transcript");
  expect([
    r.status,
    events.every((e) => e && typeof e === "object"),
    notice >= 0,
    notice < events.length - 1,
    events.at(-1)?.type,
    events.at(-1)?.reply === revertReply,
    x.h.server.requests.length,
    x.invariant(),
  ]).toEqual([0, true, true, true, "done", true, 4, false]);
}, 40000);

test("SIGINT during a retry wait exits 130 within 2 s, 1 request, journal ends end aborted", async () => {
  const x = await start("sigint", [fail500("20"), never]);
  const run = x.h.run(["-p", "go"], { timeoutMs: 30000 });
  for (let i = 0; i < 200 && !x.journal().some((y) => y.type === "retry"); i++) await sleep(50);
  const seen = x.journal().some((y) => y.type === "retry");
  const t0 = Date.now();
  run.kill("SIGINT");
  const r = await run;
  const ms = Date.now() - t0;
  const j = x.journal();
  expect([seen, r.status, ms < 2000, x.h.server.requests.length, j.at(-1)?.type, j.at(-1)?.reason, x.invariant()]).toEqual([true, 130, true, 1, "end", "aborted", false]);
}, 40000);
