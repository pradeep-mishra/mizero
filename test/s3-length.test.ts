import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;
type W = { role?: string; content?: unknown };

const base = join(".ril", "evidence", "S3", process.env.EVIDENCE_VERSION ?? "local", "t2");
const joined = "Part one, part two, part three.";
const parts: Step[] = [{ text: "Part one, ", finishReason: "length" }, { text: "part two, ", finishReason: "length" }, { text: "part three." }];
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

async function go(name: string, script: Step[], args: string[]) {
  const h = await createHarness(script);
  const r = await h.run(args, { timeoutMs: 20000 });
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  const dir = join(root, ids[0] ?? "none");
  pending.push({ h, dir, out: join(base, name) });
  const wire = (i: number): W[] => (parse(h.server.requests[i]?.body ?? "")?.messages ?? []).filter((m: W) => m?.role !== "system");
  const journal = lines(read(join(dir, "journal.jsonl")));
  const transcript = (parse(read(join(dir, "transcript.json"))) ?? []) as W[];
  const doubled = h.server.requests.some((_, i) => wire(i).some((m, k, a) => m.role === "assistant" && a[k + 1]?.role === "assistant"));
  return { h, r, wire, journal, transcript, doubled, invariant: h.server.requests.some((q) => q.invariant) };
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

const harnessNote = (m: W | undefined) => m?.role === "user" && text(m.content).startsWith("[harness]");
const statusNote = (m: W | undefined) => m?.role === "user" && text(m.content).startsWith("[mizero] turn ");
const followed = (ms: W[], partial: string) => {
  const at = ms.findIndex((m) => m.role === "assistant" && text(m.content) === partial);
  return at >= 0 && harnessNote(ms[at + 1]);
};

test("three length cuts join on stdout; each continue request ends with the partial, a [harness] continue note and the status note", async () => {
  const x = await go("plain", parts.map((s) => ({ ...s })), ["-p", "go"]);
  const second = x.wire(1);
  const third = x.wire(2);
  expect([
    x.r.status,
    x.r.stdout.trim() === joined,
    x.h.server.requests.length,
    second.at(-3)?.role === "assistant" && text(second.at(-3)?.content) === "Part one, ",
    harnessNote(second.at(-2)),
    /continue/i.test(text(second.at(-2)?.content)),
    statusNote(second.at(-1)),
    followed(third, "Part one, "),
    followed(third, "part two, "),
    x.doubled,
    x.journal.some((y) => y.type === "retry"),
    x.journal.some((y) => y.type === "error"),
    statusNote(x.transcript.at(-1)),
    x.invariant,
  ]).toEqual([0, true, 3, true, true, true, true, true, true, false, false, false, true, false]);
}, 30000);

test("three length cuts with --json: done.reply is the joined reply and every line is JSON", async () => {
  const x = await go("json", parts.map((s) => ({ ...s })), ["-p", "go", "--json"]);
  const raw = x.r.stdout.split("\n").filter((l) => l !== "");
  const events = raw.map(parse);
  expect([
    x.r.status,
    events.every((e) => e && typeof e === "object"),
    events.at(-1)?.type,
    events.at(-1)?.reply === joined,
    x.h.server.requests.length,
    x.doubled,
    x.invariant,
  ]).toEqual([0, true, "done", true, 3, false, false]);
}, 30000);

test("a length cut, then a tool call, then the answer: stdout is the answer, no invariant, no two assistant messages in a row", async () => {
  const echo: Step = { toolCalls: [{ id: "call_e", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Print a short greeting" }) }] };
  const x = await go("tool", [{ text: "Let me ", finishReason: "length" }, echo, { text: "Done." }], ["-p", "go"]);
  expect([x.r.status, x.r.stdout.trim(), x.h.server.requests.length, x.doubled, x.invariant]).toEqual([0, "Done.", 3, false, false]);
}, 30000);
