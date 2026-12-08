import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type W = { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string; function?: { arguments?: string } }[] };
type H = Awaited<ReturnType<typeof createHarness>>;

const base = join(".ril", "evidence", "S6", process.env.EVIDENCE_VERSION ?? "local", "t2");
const headings = ["Goal", "Constraints", "Done", "In progress", "Decisions", "Next steps", "Critical context"];
const tag = randomBytes(6).toString("hex");
const final = `S6-FINAL-${tag}`;
const reply = (n: number) => `${headings.map((x, i) => `## ${x}\nitem ${i} /tmp/s6-${i}.txt`).join("\n\n")}\n\nS6-SUM-${n}-${tag}\n`;
const summaryMessage = (n: number) => `<summary>\n${reply(n).trim()}\n</summary>`;
const emptyError = "error: the model returned an empty summary; nothing was compacted";
const command = "head -c 4000 /dev/zero | tr '\\0' x";
const call = (id: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Fill output" }) });
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");
const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const lines = (s: string) => s.split("\n").filter((l) => l).map(parse).filter((x) => x);
const prompts = Array.from({ length: 26 }, (_, i) => Math.round(((i + 1) * 24000) / 26));
const u = (p: number) => ({ prompt_tokens: p, completion_tokens: 1 });
const fail500: Step = { status: 500, headers: { "retry-after": "0" }, body: '{"error":{"message":"server error"}}' };
const overflow: Step = { status: 400, body: '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}' };

const body = (h: H, i: number): any => parse(h.server.requests[i]?.body ?? "") ?? {};
const wire = (h: H, i: number): W[] => (body(h, i).messages ?? []).filter((m: W) => m?.role !== "system");
const isAsk = (m: W | undefined) => m?.role === "user" && headings.every((x) => text(m.content).includes(x));
const isSum = (h: H, i: number) => !("tools" in body(h, i)) || isAsk(wire(h, i).at(-1));
const summaryIdx = (h: H) => h.server.requests.map((_, i) => i).filter((i) => isSum(h, i));

const live =
  (pick: (k: number) => Step, sum: (n: number) => Step = (n) => ({ text: reply(n) })) =>
  (get: () => H): Step[] => {
    let sums = 0;
    return Array.from({ length: 120 }, () => {
      let v: Step | undefined;
      const now = (): Step => {
        if (v) return v;
        const h = get();
        const i = h.server.requests.length - 1;
        if (isSum(h, i)) return (v = sum(++sums));
        return (v = pick(i - sums));
      };
      return {
        get text() {
          return now().text;
        },
        get toolCalls() {
          return now().toolCalls;
        },
        get usage() {
          return now().usage;
        },
        get status() {
          return now().status;
        },
        get headers() {
          return now().headers;
        },
        get body() {
          return now().body;
        },
      };
    });
  };

const auto = (k: number): Step =>
  k < 26
    ? { toolCalls: [call(`s${k + 1}`)], usage: u(prompts[k]!) }
    : k === 26
      ? { toolCalls: [call("s27a"), call("s27b"), call("s27c")], usage: u(24001) }
      : { text: final, usage: u(21000) };

async function go(window: number, script: (get: () => H) => Step[], json = true) {
  let ref: H | undefined;
  const h = await createHarness(script(() => ref!));
  ref = h;
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false, contextWindow: window }));
  const run = await h.run(json ? ["-p", "go", "--json"] : ["-p", "go"], { timeoutMs: 120000 });
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  const dir = join(root, ids[0] ?? "none");
  return {
    h,
    dir,
    status: run.status,
    timedOut: run.timedOut,
    stdout: run.stdout,
    stderr: run.stderr,
    events: lines(run.stdout),
    transcript: (parse(read(join(dir, "transcript.json"))) ?? []) as W[],
    journal: lines(read(join(dir, "journal.jsonl"))),
  };
}

type R = Awaited<ReturnType<typeof go>>;

const save = async (r: R | undefined, out: string) => {
  if (!r) return;
  mkdirSync(out, { recursive: true });
  for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(r.dir, f))) copyFileSync(join(r.dir, f), join(out, f));
  await r.h.cleanup(out);
};

const compacts = (r: R) => r.journal.filter((x) => x.type === "compact");
const finalOk = (r: R) => r.events.at(-1)?.type === "done" && r.events.at(-1)?.reply === final;
const invariant = (r: R) => r.h.server.requests.some((q) => q.invariant);
const errLines = (r: R) => r.stderr.split("\n").filter((l) => l.trim() !== "");
const stack = (r: R) => (r.stdout + r.stderr).includes("    at ");
const firstOverflow = (r: R) => r.h.server.requests.findIndex((q) => q.status === 400 && !q.invariant);

const runs: Record<string, R> = {};

beforeAll(async () => {
  const jobs: [string, Promise<R>][] = [
    ["retry", go(40000, live(auto, (n) => (n === 1 ? fail500 : { text: reply(n) })))],
    ["empty", go(40000, live(auto, () => ({ text: "" })), false)],
    [
      "twice",
      go(
        40000,
        live((k) => (k < 27 ? auto(k) : k < 38 ? { toolCalls: [call(`t${k}`)], usage: u(14000) } : k === 38 ? { toolCalls: [call(`t${k}`)], usage: u(25000) } : { text: final, usage: u(21000) })),
      ),
    ],
    ["nousage", go(40000, live((k) => ({ text: auto(k).text, toolCalls: auto(k).toolCalls })))],
    [
      "noprompt",
      go(
        40000,
        live((k) => (k === 0 ? { toolCalls: [call("p1")], usage: { completion_tokens: 3 } } : { text: final, usage: { completion_tokens: 3 } })),
      ),
    ],
    ["overflow", go(40000, live((k) => (k < 16 ? { toolCalls: [call(`o${k}`)], usage: u((k + 1) * 1000) } : k === 16 ? overflow : { text: final, usage: u(15000) })))],
    ["overflow2", go(40000, live((k) => (k < 16 ? { toolCalls: [call(`v${k}`)], usage: u((k + 1) * 1000) } : k < 18 ? overflow : { text: final })), false)],
    ["overflow0", go(40000, live((k) => (k === 0 ? overflow : { text: final })), false)],
  ];
  for (const [name, r] of await Promise.all(jobs.map(async ([n, p]) => [n, await p] as const))) runs[name] = r;
}, 400000);

afterAll(async () => {
  const bad: string[] = [];
  for (const [name, r] of Object.entries(runs)) await save(r, join(base, name)).catch(() => bad.push(name));
  if (bad.length) throw new Error(`cleanup failed: ${bad.join(",")}`);
}, 60000);

test("500 then success: two equal summary requests, a retry row, fixed final answer, exit 0", () => {
  const r = runs.retry!;
  const s = summaryIdx(r.h);
  const same = s.length === 2 && r.h.server.requests[s[0]!]!.body === r.h.server.requests[s[1]!]!.body;
  expect([r.status, s.length, s.length === 2 && s[1] === s[0]! + 1, same, r.h.server.requests[s[0] ?? -1]?.status, r.journal.some((x) => x.type === "retry"), compacts(r).length, finalOk(r), invariant(r)]).toEqual([
    0,
    2,
    true,
    true,
    500,
    true,
    1,
    true,
    false,
  ]);
});

test("empty summary: one summary request and nothing after, one plain error line, exit 1, transcript uncompacted, no compact row", () => {
  const r = runs.empty!;
  const s = summaryIdx(r.h);
  const err = errLines(r).filter((l) => l.startsWith("error:"));
  const summarized = r.transcript.some((m) => text(m.content).includes("<summary>"));
  const tools = r.transcript.filter((m) => m.role === "tool").length;
  expect([
    r.status,
    s.length,
    s[0] === r.h.server.requests.length - 1,
    err.length,
    errLines(r).at(-1) === emptyError,
    stack(r),
    r.transcript.length > 0,
    summarized,
    tools,
    compacts(r).length,
  ]).toEqual([1, 1, true, 1, true, false, true, false, 29, 0]);
});

test("two compactions: second summary request starts with the first summary, next request with the second, two compact rows", () => {
  const r = runs.twice!;
  const s = summaryIdx(r.h);
  const first = text(wire(r.h, s[1] ?? -1)[0]?.content) === summaryMessage(1);
  const second = text(wire(r.h, (s[1] ?? -2) + 1)[0]?.content) === summaryMessage(2);
  expect([r.status, s.length, first, second, compacts(r).length, compacts(r).every((x) => x.reason === "threshold"), invariant(r), finalOk(r)]).toEqual([
    0,
    2,
    true,
    true,
    2,
    true,
    false,
    true,
  ]);
});

test("missing usage: the estimate triggers a threshold compaction, none in the first 20 steps, fixed final answer, exit 0", () => {
  const r = runs.nousage!;
  const s = summaryIdx(r.h);
  const rows = compacts(r);
  expect([r.status, s.length > 0, (s[0] ?? -1) > 20, rows.length > 0, rows.every((x) => x.reason === "threshold"), invariant(r), finalOk(r)]).toEqual([
    0,
    true,
    true,
    true,
    true,
    false,
    true,
  ]);
});

test("usage without prompt_tokens: exit 0 and the status note reads context 0/40k", () => {
  const r = runs.noprompt!;
  const notes = r.transcript.map((m) => text(m.content)).filter((t) => /^\[mizero\] turn \d+ · context /.test(t));
  expect([r.status, notes.length > 0, notes.every((t) => t.includes(" · context 0/40k · ")), summaryIdx(r.h).length, finalOk(r)]).toEqual([0, true, true, 0, true]);
});

test("overflow: a context-length 400 below the threshold forces one compaction and the same turn is retried from the summary", () => {
  const r = runs.overflow!;
  const o = firstOverflow(r);
  const s = summaryIdx(r.h);
  const before = wire(r.h, o);
  const head = wire(r.h, o + 1).slice(0, -1);
  const retried = wire(r.h, o + 2);
  const prefix = head.length > 0 && isDeepStrictEqual(head, before.slice(0, head.length));
  const tail = isDeepStrictEqual(retried.slice(1), before.slice(head.length));
  const rows = compacts(r);
  expect([
    r.status,
    o >= 16,
    isDeepStrictEqual(s, [o + 1]),
    prefix,
    text(retried[0]?.content) === summaryMessage(1),
    tail,
    rows.length,
    rows[0]?.reason,
    finalOk(r),
    r.h.server.requests.length - o,
  ]).toEqual([0, true, true, true, true, true, 1, "overflow", true, 3]);
});

test("overflow: a second overflow right after the forced compaction ends with one plain error, exit 1, no loop", () => {
  const r = runs.overflow2!;
  const o = firstOverflow(r);
  const statuses = r.h.server.requests.slice(o).map((q) => q.status);
  expect([r.status, r.timedOut, o >= 16, isDeepStrictEqual(summaryIdx(r.h), [o + 1]), statuses.join(","), errLines(r).filter((l) => l.startsWith("error:")).length, errLines(r).at(-1)?.startsWith("error: "), stack(r)]).toEqual([
    1,
    false,
    true,
    true,
    "400,200,400",
    1,
    true,
    false,
  ]);
});

test("overflow: nothing to compact ends with one plain error, exit 1, no summary request", () => {
  const r = runs.overflow0!;
  expect([r.status, r.timedOut, r.h.server.requests.length, summaryIdx(r.h).length, errLines(r).filter((l) => l.startsWith("error:")).length, errLines(r).at(-1)?.startsWith("error: "), stack(r)]).toEqual([
    1,
    false,
    1,
    0,
    1,
    true,
    false,
  ]);
});
