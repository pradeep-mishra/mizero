import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type W = { role?: string; content?: unknown };
type H = Awaited<ReturnType<typeof createHarness>>;

const base = join(".ril", "evidence", "S3", process.env.EVIDENCE_VERSION ?? "local", "t3");
const headings = ["Goal", "Constraints", "Done", "In progress", "Decisions", "Next steps", "Critical context"];
const tag = randomBytes(6).toString("hex");
const final = `S3-OVER-${tag}`;
const reply = `${headings.map((x, i) => `## ${x}\nitem ${i} /tmp/s3-${i}.txt`).join("\n\n")}\n\nS3-SUM-${tag}\n`;
const command = "head -c 4000 /dev/zero | tr '\\0' x";
const step = (k: number): Step => ({
  toolCalls: [{ id: `o${k}`, name: "bash", arguments: JSON.stringify({ command, description: "Fill output" }) }],
  usage: { prompt_tokens: (k + 1) * 1000, completion_tokens: 1 },
});
const steps = Array.from({ length: 16 }, (_, k) => step(k));
const overflow: Step = { status: 400, body: '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}' };
const never: Step = { text: "never" };
const kinds = /\b(retryable|overflow|rejected_input|fatal)\b/;
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");
const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const body = (h: H, i: number): any => parse(h.server.requests[i]?.body ?? "") ?? {};
const wire = (h: H, i: number): W[] => (body(h, i).messages ?? []).filter((m: W) => m?.role !== "system");

async function go(name: string, script: Step[], check: (r: Awaited<ReturnType<typeof result>>) => void) {
  const h = await createHarness(script);
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false, contextWindow: 40000 }));
  let dir = "";
  try {
    const run = await h.run(["-p", "go"], { timeoutMs: 90000 });
    const root = join(h.home, ".mizero", "sessions");
    const ids = existsSync(root) ? readdirSync(root) : [];
    dir = join(root, ids[0] ?? "none");
    check(result(h, run, dir));
  } finally {
    const out = join(base, name);
    mkdirSync(out, { recursive: true });
    for (const f of ["transcript.json", "transcript.last_good.json", "journal.jsonl", "meta.json"])
      if (dir && existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out);
  }
}

function result(h: H, run: { status: number | null; stdout: string; stderr: string; timedOut: boolean }, dir: string) {
  const journal = read(join(dir, "journal.jsonl"))
    .split("\n")
    .filter((l) => l)
    .map(parse)
    .filter((x) => x);
  const lines = run.stderr.split("\n").filter((l) => l.trim() !== "");
  const errs = lines.filter((l) => l.startsWith("error:"));
  const o = h.server.requests.findIndex((q) => q.status === 400 && !q.invariant);
  const requestRows = journal.map((x, i) => (x.type === "request" ? i : -1)).filter((i) => i >= 0);
  const from = requestRows[o] ?? journal.length;
  return {
    h,
    o,
    status: run.status,
    timedOut: run.timedOut,
    stdout: run.stdout.trim(),
    errs,
    lastErr: lines.at(-1) ?? "",
    plain: errs.length === 1 && lines.at(-1) === errs[0] && !kinds.test(errs[0]!) && !(run.stdout + run.stderr).includes("    at "),
    journal,
    after: journal.slice(from + 1),
    errors: journal.filter((x) => x.type === "error"),
    compacts: journal.filter((x) => x.type === "compact"),
    invariant: h.server.requests.some((q) => q.invariant),
  };
}

test("path 3: an overflow compacts once, the summary request has no tools, the retry starts from the summary, one recovered error row", async () => {
  await go("overflow", [...steps, overflow, { text: reply }, { text: final }], (r) => {
    const before = wire(r.h, r.o);
    const ask = wire(r.h, r.o + 1).at(-1);
    const retried = wire(r.h, r.o + 2);
    const first = text(retried[0]?.content);
    const tail = retried.slice(1);
    const newest = tail.length > 0 && tail.length < before.length && isDeepStrictEqual(tail, before.slice(before.length - tail.length));
    const errAt = r.after.findIndex((x) => x.type === "error");
    const reqAt = r.after.findIndex((x) => x.type === "request");
    expect([
      r.status,
      r.o,
      r.h.server.requests.length - r.o,
      "tools" in body(r.h, r.o + 1),
      ask?.role === "user" && headings.every((x) => text(ask?.content).includes(x)),
      first.startsWith("<summary>\n") && first.endsWith("\n</summary>") && first.includes(`S3-SUM-${tag}`),
      newest,
      r.errors.length,
      r.errors[0]?.kind === "overflow" && r.errors[0]?.status === 400,
      errAt >= 0 && (reqAt < 0 || errAt < reqAt),
      r.compacts.length,
      r.compacts[0]?.reason,
      r.journal.at(-1)?.type === "end" && r.journal.at(-1)?.reason === "done",
      r.stdout === final,
      r.invariant,
    ]).toEqual([0, 16, 3, false, true, true, true, 1, true, true, 1, "overflow", true, true, false]);
  });
}, 120000);

test("break-it: an overflow repeated after the compaction stops with one plain error, two error rows, one compact, no loop", async () => {
  await go("repeated", [...steps, overflow, { text: reply }, overflow, never], (r) => {
    const statuses = r.h.server.requests.slice(r.o).map((q) => q.status).join(",");
    const n = r.journal.length;
    expect([
      r.status,
      r.timedOut,
      r.o,
      statuses,
      r.plain,
      r.lastErr.startsWith("error: "),
      r.compacts.length,
      r.errors.length,
      r.errors.every((x) => x.kind === "overflow"),
      r.journal[n - 2]?.type,
      r.journal[n - 1]?.type === "end" && r.journal[n - 1]?.reason === "error",
      r.invariant,
    ]).toEqual([1, false, 16, "400,200,400", true, true, 1, 2, true, "error", true, false]);
  });
}, 120000);

test("break-it: an overflow on the first request has nothing to compact: one request, one plain error, one error row", async () => {
  await go("nothing", [overflow, never], (r) => {
    const n = r.journal.length;
    expect([
      r.status,
      r.timedOut,
      r.h.server.requests.length,
      r.plain,
      r.lastErr.startsWith("error: "),
      r.errors.length,
      r.compacts.length,
      r.journal[n - 1]?.type === "end" && r.journal[n - 1]?.reason === "error",
      r.invariant,
    ]).toEqual([1, false, 1, true, true, 1, 0, true, false]);
  });
}, 60000);
