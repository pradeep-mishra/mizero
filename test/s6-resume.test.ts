import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type W = { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string; function?: { arguments?: string } }[] };
type H = Awaited<ReturnType<typeof createHarness>>;

const base = join(".ril", "evidence", "S6", process.env.EVIDENCE_VERSION ?? "local", "t3");
const headings = ["Goal", "Constraints", "Done", "In progress", "Decisions", "Next steps", "Critical context"];
const tag = randomBytes(6).toString("hex");
const noise = `NOISE-${tag}`;
const final = `S6-FINAL-${tag}`;
const resumed = `S6-RESUMED-${tag}`;
const reply = (n: number) => `${headings.map((x, i) => `## ${x}\nitem ${i} /tmp/s6-${i}.txt`).join("\n\n")}\n\nS6-SUM-${n}-${tag}\n`;
const summaryMessage = (n: number) => `<summary>\n${reply(n).trim()}\n</summary>`;
const command = "head -c 3200 /dev/zero | tr '\\0' x";
const bash = (id: string, cmd: string) => ({ id, name: "bash", arguments: JSON.stringify({ command: cmd, description: "Run a command" }) });
const call = (id: string) => bash(id, command);
const edit = `python3 -c "import json,os;p=os.environ['MIZERO_SESSION']+'/transcript.json';m=json.load(open(p));m=m[:1]+m[4:];json.dump(m,open(p,'w'),indent=2)"`;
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

const body = (h: H, i: number): any => parse(h.server.requests[i]?.body ?? "") ?? {};
const wire = (h: H, i: number): W[] => (body(h, i).messages ?? []).filter((m: W) => m?.role !== "system");
const isAsk = (m: W | undefined) => m?.role === "user" && headings.every((x) => text(m.content).includes(x));
const isSum = (h: H, i: number) => !("tools" in body(h, i)) || isAsk(wire(h, i).at(-1));
const summaryIdx = (h: H) => h.server.requests.map((_, i) => i).filter((i) => isSum(h, i));
const hasCall = (m: W | undefined, id: string) => m?.role === "assistant" && (m.tool_calls ?? []).some((c) => c?.id === id);
const interrupted = (m: W | undefined, id: string) => m?.role === "tool" && m.tool_call_id === id && text(m.content) === "[interrupted]";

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

const steps =
  (after: (k: number, h: H) => Step) =>
  (get: () => H): Step[] =>
    live((k) =>
      k === 0
        ? { toolCalls: [bash("s1", `echo ${noise}`)], usage: u(prompts[0]!) }
        : k === 25
          ? { toolCalls: [bash("s26", edit)], usage: u(prompts[25]!) }
          : k < 26
            ? { toolCalls: [call(`s${k + 1}`)], usage: u(prompts[k]!) }
            : k === 26
              ? { toolCalls: [call("s27a"), call("s27b"), call("s27c")], usage: u(24001) }
              : after(k, get()),
    )(get);

const sessionDir = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  return { count: ids.length, dir: join(root, ids[0] ?? "none") };
};

async function setup(script: (get: () => H) => Step[]) {
  let ref: H | undefined;
  const h = await createHarness(script(() => ref!));
  ref = h;
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false, contextWindow: 40000 }));
  return h;
}

const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 2400 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  return ok();
};

async function editRun() {
  const h = await setup(steps(() => ({ text: final, usage: u(15000) })));
  const run = await h.run(["-p", "go"], { timeoutMs: 120000 });
  const { dir, count } = sessionDir(h);
  return { h, dir, count, status: run.status, stdout: run.stdout, journal: lines(read(join(dir, "journal.jsonl"))) };
}

async function killRun() {
  const h = await setup(steps((k, h) => (k === 27 ? { toolCalls: [bash("s28", h.marker)], usage: u(15000) } : { text: resumed, usage: u(15000) })));
  const first = h.run(["-p", "go"], { timeoutMs: 120000 });
  const up = await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 0);
  first.kill("SIGKILL");
  const killed = await first;
  spawnSync("pkill", ["-f", h.marker]);
  const gone = await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 1);
  const { dir } = sessionDir(h);
  const seen = lines(read(join(dir, "journal.jsonl"))).length;
  const second = await h.run(["--resume", "-p", "go on"], { timeoutMs: 60000 });
  const { count } = sessionDir(h);
  return { h, dir, count, up, gone, signal: killed.signal, status: second.status, stdout: second.stdout, rows: lines(read(join(dir, "journal.jsonl"))).slice(seen) };
}

type R = { h: H; dir: string };

const save = async (r: R | undefined, out: string) => {
  if (!r) return;
  mkdirSync(out, { recursive: true });
  for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(r.dir, f))) copyFileSync(join(r.dir, f), join(out, f));
  await r.h.cleanup(out);
};

let E: Awaited<ReturnType<typeof editRun>>;
let K: Awaited<ReturnType<typeof killRun>>;

beforeAll(async () => {
  [E, K] = await Promise.all([editRun(), killRun()]);
}, 300000);

afterAll(async () => {
  const bad: string[] = [];
  await save(E, join(base, "edit")).catch(() => bad.push("edit"));
  await save(K, join(base, "kill")).catch(() => bad.push("kill"));
  if (bad.length) throw new Error(`cleanup failed: ${bad.join(",")}`);
}, 60000);

test("edit before compaction: no NOISE after step 26 or in the summary request, one transcript_edit then one compact, exit 0", () => {
  const r = E;
  const q = r.h.server.requests;
  const s = summaryIdx(r.h);
  const types = r.journal.map((x) => x.type);
  const editAt = types.indexOf("transcript_edit");
  const compactAt = types.indexOf("compact");
  expect([
    r.status,
    r.count,
    q[25]?.body.includes("NOISE-") ?? false,
    q.slice(26).some((x) => x.body.includes("NOISE-")),
    isDeepStrictEqual(s, [27]),
    q[s[0] ?? -1]?.body.includes("NOISE-") ?? true,
    types.filter((t) => t === "transcript_edit").length,
    types.filter((t) => t === "compact").length,
    editAt >= 0 && editAt < compactAt,
    r.journal.find((x) => x.type === "compact")?.reason,
    q.some((x) => x.invariant),
    r.stdout.trim() === final,
  ]).toEqual([0, 1, true, false, true, false, 1, 1, true, "threshold", false, true]);
});

test("kill after compaction then --resume: summary, kept messages, step 28 call with [interrupted], user go on; no NOISE, no edit row", () => {
  const r = K;
  const q = r.h.server.requests;
  const s = summaryIdx(r.h);
  const before = wire(r.h, q.length - 2);
  const after = wire(r.h, q.length - 1);
  const n = before.length;
  expect([
    r.up,
    r.signal,
    r.gone,
    r.status,
    r.count,
    s.length > 0 && s.at(-1) === q.length - 3,
    text(before[0]?.content) === summaryMessage(s.length),
    text(after[0]?.content) === summaryMessage(s.length),
    n > 1 && isDeepStrictEqual(after.slice(0, n), before),
    hasCall(after[n], "s28"),
    interrupted(after[n + 1], "s28"),
    after.length === n + 3,
    after.at(-1)?.role,
    text(after.at(-1)?.content),
    q.at(-1)?.body.includes("NOISE-") ?? true,
    r.rows.filter((x) => x.type === "transcript_edit").length,
    r.stdout.trim() === resumed,
    q.some((x) => x.invariant),
  ]).toEqual([true, "SIGKILL", true, 0, 1, true, true, true, true, true, true, true, "user", "go on", false, 0, true, false]);
});
