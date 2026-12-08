import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type W = { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string; function?: { arguments?: string } }[] };
type H = Awaited<ReturnType<typeof createHarness>>;

const base = join(".ril", "evidence", "S6", process.env.EVIDENCE_VERSION ?? "local", "t1");
const headings = ["Goal", "Constraints", "Done", "In progress", "Decisions", "Next steps", "Critical context"];
const final = `S6-FINAL-${randomBytes(6).toString("hex")}`;
const summaryReply = `${headings.map((x, i) => `## ${x}\nitem ${i} /tmp/s6-${i}.txt`).join("\n\n")}\n\n`;
const summaryMessage = `<summary>\n${summaryReply.trim()}\n</summary>`;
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
const size = (m: W) => (text(m.content).length + (m.tool_calls ?? []).reduce((n, c) => n + (c.function?.arguments?.length ?? 0), 0)) / 4;
const note = /^\[mizero\] turn \d+ · context /;
const prompts = Array.from({ length: 26 }, (_, i) => Math.round(((i + 1) * 24000) / 26));

const steps = (summary: boolean): Step[] => [
  ...prompts.map((p, i) => ({ toolCalls: [call(`s${i + 1}`)], usage: { prompt_tokens: p, completion_tokens: 1 } })),
  { toolCalls: [call("s27a"), call("s27b"), call("s27c")], usage: { prompt_tokens: 24001, completion_tokens: 1 } },
  ...(summary ? [{ text: summaryReply, usage: { prompt_tokens: 30000, completion_tokens: 40 } }] : []),
  { text: final, usage: { prompt_tokens: 21000, completion_tokens: 1 } },
];

async function go(window: number, summary: boolean | ((get: () => H) => Step[]), json = true) {
  let ref: H | undefined;
  const h = await createHarness(typeof summary === "function" ? summary(() => ref!) : steps(summary));
  ref = h;
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false, contextWindow: window }));
  const run = await h.run(json ? ["-p", "go", "--json"] : ["-p", "go"], { timeoutMs: 90000 });
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  const dir = join(root, ids[0] ?? "none");
  const raw = read(join(dir, "transcript.json"));
  return {
    h,
    dir,
    ids,
    status: run.status,
    stderr: run.stderr,
    events: lines(run.stdout),
    raw,
    transcript: (parse(raw) ?? []) as W[],
    meta: parse(read(join(dir, "meta.json"))) ?? {},
    journal: lines(read(join(dir, "journal.jsonl"))),
  };
}

const save = async (r: Awaited<ReturnType<typeof go>> | undefined, out: string) => {
  if (!r) return;
  mkdirSync(out, { recursive: true });
  for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(r.dir, f))) copyFileSync(join(r.dir, f), join(out, f));
  await r.h.cleanup(out);
};

let A: Awaited<ReturnType<typeof go>>;
let C: Awaited<ReturnType<typeof go>>;

beforeAll(async () => {
  A = await go(40000, true);
  C = await go(200000, false);
}, 200000);

afterAll(async () => {
  await save(A, base);
  await save(C, join(base, "control"));
}, 30000);

const body = (h: H, i: number): any => parse(h.server.requests[i]?.body ?? "") ?? {};
const wire = (h: H, i: number): W[] => (body(h, i).messages ?? []).filter((m: W) => m?.role !== "system");
const isSummaryAsk = (m: W | undefined) => m?.role === "user" && headings.every((x) => text(m.content).includes(x));
const isSum = (h: H, i: number) => !("tools" in body(h, i)) || isSummaryAsk(wire(h, i).at(-1));
const summaryIdx = (h: H) => h.server.requests.map((_, i) => i).filter((i) => isSum(h, i));

const live = (pick: (k: number) => Step) => (get: () => H): Step[] => {
  let sums = 0;
  return Array.from({ length: 100 }, () => {
    let v: Step | undefined;
    const now = (): Step => {
      if (v) return v;
      const h = get();
      const i = h.server.requests.length - 1;
      if (isSum(h, i)) {
        sums++;
        return (v = { text: summaryReply });
      }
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
    };
  });
};

const trim = "python3 -c \"import json,os;p=os.environ['MIZERO_SESSION']+'/transcript.json';m=json.load(open(p));json.dump(m[:1]+m[-61:],open(p,'w'))\"";
const u = (p: number) => ({ prompt_tokens: p, completion_tokens: 1 });

let D: Awaited<ReturnType<typeof go>>;
let E: Awaited<ReturnType<typeof go>>;
let F: Awaited<ReturnType<typeof go>>;

beforeAll(async () => {
  D = await go(30000, live((k) => (k < 40 ? { toolCalls: [call(`a${k}`)] } : { text: final })));
  E = await go(
    40000,
    live((k) =>
      k < 26
        ? { toolCalls: [call(`s${k + 1}`)], usage: u(prompts[k]!) }
        : k === 26
          ? { toolCalls: [{ id: "trim", name: "bash", arguments: JSON.stringify({ command: trim, description: "Trim" }) }], usage: u(30000) }
          : { text: final, usage: u(21000) },
    ),
  );
  F = await go(40000, true, false);
}, 400000);

afterAll(async () => {
  await save(D, join(base, "small-window"));
  await save(E, join(base, "trim"));
  await save(F, join(base, "plain"));
}, 30000);

test("path 1: run exits 0, one session, 29 requests (27 steps, summary, final)", () => {
  expect(A.status).toBe(0);
  expect(A.ids.length).toBe(1);
  expect(A.h.server.requests.length).toBe(29);
});

test("path 1: no summary request after step 26 at exactly 24000 (not above 40000 - 16000)", () => {
  expect(summaryIdx(A.h)).toEqual([27]);
  expect(isSummaryAsk(wire(A.h, 26).at(-1))).toBe(false);
});

test("path 2: the request after step 27's three tool results has no tools key and ends with the seven-heading ask", () => {
  const b = body(A.h, 27);
  expect("tools" in b).toBe(false);
  expect(isSummaryAsk(wire(A.h, 27).at(-1))).toBe(true);
  expect(b.model).toBe(body(A.h, 0).model);
  const sys = (b.messages ?? []).filter((m: W) => m?.role === "system").map((m: W) => text(m.content)).join("\n");
  const sys0 = (body(A.h, 0).messages ?? []).filter((m: W) => m?.role === "system").map((m: W) => text(m.content)).join("\n");
  expect(sys.length > 0 && sys === sys0).toBe(true);
});

test("path 1/3: summary head is the oldest messages; next request is the summary then the newest messages", () => {
  const before = wire(A.h, 26);
  const head = wire(A.h, 27).slice(0, -1);
  const next = wire(A.h, 28);
  const tail = next.slice(1);
  expect(head.length > 0).toBe(true);
  expect(isDeepStrictEqual(head, before.slice(0, head.length))).toBe(true);
  expect([next[0]?.role, text(next[0]?.content) === summaryMessage]).toEqual(["user", true]);
  const all = [...head, ...tail];
  expect(all.length).toBe(before.length + 5);
  expect(isDeepStrictEqual(all.slice(0, before.length), before)).toBe(true);
  const t = tail.slice(-5);
  expect((t[0]?.tool_calls ?? []).map((c) => c.id)).toEqual(["s27a", "s27b", "s27c"]);
  expect(t.slice(1, 4).map((m) => [m.role, m.tool_call_id])).toEqual([
    ["tool", "s27a"],
    ["tool", "s27b"],
    ["tool", "s27c"],
  ]);
  expect(t[4]?.role).toBe("user");
  expect(note.test(text(t[4]?.content))).toBe(true);
  expect(tail[0]?.role === "tool").toBe(false);
});

test("path 7: the kept tail is min(20,000, (window - 16,000) / 2) tokens by chars / 4, within 10%", () => {
  const kept = wire(A.h, 28).slice(1).reduce((n, m) => n + size(m), 0);
  expect(Math.round(kept)).toBeGreaterThanOrEqual(10800);
  expect(Math.round(kept)).toBeLessThanOrEqual(13200);
});

test("path 1: journal has one compact row, reason threshold, counts matching the two requests", () => {
  const rows = A.journal.filter((r) => r.type === "compact");
  expect(rows.length).toBe(1);
  const before = wire(A.h, 27).length - 1 + wire(A.h, 28).length - 1;
  expect([rows[0]?.reason, rows[0]?.before, rows[0]?.after]).toEqual(["threshold", before, wire(A.h, 28).length]);
});

test("path 1: one notice event with the compaction text", () => {
  const notices = A.events.filter((e) => e.type === "notice" && String(e.text).startsWith("compacted the conversation"));
  expect(notices.length).toBe(1);
  const want = `compacted the conversation: ${wire(A.h, 27).length - 1 + wire(A.h, 28).length - 1} messages to ${wire(A.h, 28).length}`;
  expect(notices[0]?.text === want).toBe(true);
});

test("path 4: done reply is the fixed final answer, no invariant", () => {
  expect(A.events.at(-1)?.type).toBe("done");
  expect(A.events.at(-1)?.reply === final).toBe(true);
  expect(A.h.server.requests.some((r) => r.invariant)).toBe(false);
});

test("plan 5 kept: transcript.json starts with the summary message and ends with the turn status note", () => {
  expect([A.transcript[0]?.role, text(A.transcript[0]?.content) === summaryMessage]).toEqual(["user", true]);
  expect(A.transcript.at(-1)?.role).toBe("user");
  expect(note.test(text(A.transcript.at(-1)?.content))).toBe(true);
});

test("plan 5 kept: meta hash, turns exclude the summary, summary usage not counted, no transcript_edit", () => {
  expect(A.meta.transcriptHash === createHash("sha256").update(A.raw).digest("hex")).toBe(true);
  expect(A.meta.turns).toBe(28);
  expect(A.meta.inputTokens).toBe(prompts.reduce((a, b) => a + b, 0) + 24001 + 21000);
  expect(A.meta.outputTokens).toBe(28);
  expect(A.journal.filter((r) => r.type === "transcript_edit").length).toBe(0);
});

test("control: contextWindow 200000 makes no summary request and finishes", () => {
  expect(C.status).toBe(0);
  expect(C.h.server.requests.length).toBe(28);
  expect(summaryIdx(C.h).length).toBe(0);
  expect(C.journal.filter((r) => r.type === "compact").length).toBe(0);
  expect(C.events.at(-1)?.reply === final).toBe(true);
});

test("small window: contextWindow 30000, 40 steps, no usage: agent requests after a compaction stay under 14000 and summaries are at least 3 agent requests apart", () => {
  const s = summaryIdx(D.h);
  const agents = D.h.server.requests.map((_, i) => i).filter((i) => i > (s[0] ?? Infinity) && !s.includes(i));
  const big = agents.filter((i) => wire(D.h, i).reduce((n, m) => n + size(m), 0) > 14000 * 1.1).length;
  const close = s.slice(1).filter((x, j) => x - s[j]! < 4).length;
  expect([D.status, s.length > 0, agents.length > 0, big, close, D.events.at(-1)?.reply === final]).toEqual([0, true, true, 0, 0, true]);
});

test("trim: model keeps m[:1]+m[-61:] of transcript.json with stale prompt_tokens 30000: no summary request follows", () => {
  expect([E.status, summaryIdx(E.h).length, E.journal.some((r) => r.type === "transcript_edit"), E.events.at(-1)?.reply === final]).toEqual([0, 0, true, true]);
});

test("plain headless: a compacting run prints one stderr line with the compaction notice", () => {
  const hits = F.stderr.split("\n").filter((l) => l.includes("compacted the conversation"));
  expect([F.status, F.h.server.requests.length, hits.length]).toEqual([0, 29, 1]);
});

let G: Awaited<ReturnType<typeof go>>;

beforeAll(async () => {
  G = await go(56000, live((k) => (k < 50 ? { toolCalls: [call(`w${k}`)] } : { text: final })));
}, 200000);

afterAll(async () => {
  await save(G, join(base, "large-window"));
}, 30000);

test("path 7: contextWindow 56000, 50 steps, no usage: the request after the first summary keeps a 18,000-22,000 token tail", () => {
  const s = summaryIdx(G.h)[0] ?? -1;
  const kept = Math.round(wire(G.h, s + 1).slice(1).reduce((n, m) => n + size(m), 0));
  expect([G.status, s >= 0, kept >= 18000 && kept <= 22000 ? "ok" : kept, G.h.server.requests.some((r) => r.invariant), G.events.at(-1)?.reply === final]).toEqual([0, true, "ok", false, true]);
});
