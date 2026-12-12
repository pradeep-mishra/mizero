import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type W = { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string; function?: { arguments?: string } }[] };
type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S6", process.env.EVIDENCE_VERSION ?? "local", "t8");
const headings = ["Goal", "Constraints", "Done", "In progress", "Decisions", "Next steps", "Critical context"];
const after = `S6-AFTER-${randomBytes(6).toString("hex")}`;
const summaryReply = `${headings.map((x, i) => `## ${x}\nitem ${i} /tmp/s6-${i}.txt`).join("\n\n")}\n\n`;
const summaryMessage = `<summary>\n${summaryReply.trim()}\n</summary>`;
const command = "head -c 4000 /dev/zero | tr '\\0' x";
const call = (id: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Fill output" }) });
const u = { prompt_tokens: 1000, completion_tokens: 1 };
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");
const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const rowsOf = (s: string) => s.split("\n").filter((l) => l).map(parse).filter((x) => x);
const size = (m: W) => (text(m.content).length + (m.tool_calls ?? []).reduce((n, c) => n + (c.function?.arguments?.length ?? 0), 0)) / 4;
const term = { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: 100, rows: 30 };

const scriptA: Step[] = [
  { toolCalls: [call("s1")], usage: u, delayMs: 1500 },
  ...Array.from({ length: 25 }, (_, i) => ({ toolCalls: [call(`s${i + 2}`)], usage: u })),
  { text: "ready", usage: u },
  { text: summaryReply, usage: u },
  { text: after, usage: u },
];
const stepsA = [
  { until: "❯ ", send: "go" },
  { after: 200, send: "\r" },
  { after: 300, send: "/compact" },
  { after: 100, send: "\r" },
  { until: "compacted the conversation" },
  { after: 300, send: "next?" },
  { after: 200, send: "\r" },
  { until: "S6-AFTER-" },
  { after: 300, send: "/exit" },
  { after: 200, send: "\r" },
];
const stepsB = [
  { until: "❯ ", send: "hi" },
  { after: 200, send: "\r" },
  { until: "hello" },
  { after: 300, send: "/compact" },
  { after: 200, send: "\r" },
  { until: "nothing to compact yet" },
  { after: 300, send: "again" },
  { after: 200, send: "\r" },
  { until: "fine" },
  { after: 300, send: "/exit" },
  { after: 200, send: "\r" },
];

const session = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  const dir = join(root, ids[0] ?? "none");
  const raw = read(join(dir, "transcript.json"));
  return { ids, dir, raw, transcript: (parse(raw) ?? []) as W[], meta: parse(read(join(dir, "meta.json"))) ?? {}, journal: rowsOf(read(join(dir, "journal.jsonl"))) };
};
const keep = (dir: string | undefined, out: string) => {
  if (!dir) return;
  mkdirSync(out, { recursive: true });
  for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

let hA: H;
let hB: H;
let A: D;
let B: D;
let sA: ReturnType<typeof session>;
let sB: ReturnType<typeof session>;

beforeAll(async () => {
  hA = await createHarness(scriptA);
  A = await drive(hA, { ...term, steps: stepsA, timeoutMs: 60000 });
  sA = session(hA);
  hB = await createHarness([{ text: "hello", usage: u }, { text: "fine", usage: u }]);
  B = await drive(hB, { ...term, steps: stepsB, timeoutMs: 20000 });
  sB = session(hB);
}, 120000);

afterAll(async () => {
  keep(sA?.ids[0] ? sA.dir : undefined, base);
  keep(sB?.ids[0] ? sB.dir : undefined, join(base, "empty"));
  await hA?.cleanup(base);
  await hB?.cleanup(join(base, "empty"));
}, 30000);

const body = (h: H, i: number): any => parse(h.server.requests[i]?.body ?? "") ?? {};
const wire = (h: H, i: number): W[] => (body(h, i).messages ?? []).filter((m: W) => m?.role !== "system");
const isAsk = (m: W | undefined) => m?.role === "user" && headings.every((x) => text(m.content).includes(x));
const isSum = (h: H, i: number) => !("tools" in body(h, i)) || isAsk(wire(h, i).at(-1));
const summaryIdx = (h: H) => h.server.requests.map((_, i) => i).filter((i) => isSum(h, i));
const view = (r: D) => screen(r.stdout, 100, 30);
const restored = (r: D) => {
  const v = view(r);
  return { exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible, input: v.lines.includes("❯") };
};
const head = () => wire(hA, 27).slice(0, -1);
const kept = () => wire(hA, 28).slice(1, -1);

test("run A: every key step fired and 29 requests were made (26 steps, ready, summary, next?)", () => {
  expect([A.marks.length, hA.server.requests.length, sA.ids.length]).toEqual([stepsA.length, 29, 1]);
});

test("path 5 break-it: /compact typed during the running turn is queued; no summary request before ready's request", () => {
  expect(summaryIdx(hA)).toEqual([27]);
  expect(wire(hA, 26).at(-1)?.role === "user" && isAsk(wire(hA, 26).at(-1))).toBe(false);
});

test("path 5: the summary request has no tools key, same model and system, and ends with the seven-heading ask", () => {
  const b = body(hA, 27);
  expect("tools" in b).toBe(false);
  expect(isAsk(wire(hA, 27).at(-1))).toBe(true);
  expect(b.model === body(hA, 0).model).toBe(true);
  const sys = (i: number) => (body(hA, i).messages ?? []).filter((m: W) => m?.role === "system").map((m: W) => text(m.content)).join("\n");
  expect(sys(27).length > 0 && sys(27) === sys(0)).toBe(true);
});

test("path 5: head plus kept is the whole turn transcript, head is its oldest part", () => {
  const before = wire(hA, 26);
  const all = [...head(), ...kept()];
  expect(head().length > 0).toBe(true);
  expect(isDeepStrictEqual(all.slice(0, before.length), before)).toBe(true);
  expect(kept().some((m) => m.role === "assistant" && text(m.content) === "ready")).toBe(true);
  expect(kept()[0]?.role === "tool").toBe(false);
});

test("path 5: the next? request is the summary message, then the kept messages, then user next?", () => {
  const next = wire(hA, 28);
  expect([next[0]?.role, text(next[0]?.content) === summaryMessage]).toEqual(["user", true]);
  expect([next.at(-1)?.role, text(next.at(-1)?.content)]).toEqual(["user", "next?"]);
  expect("tools" in body(hA, 28)).toBe(true);
});

test("tail budget: kept tail is min(20000, (400000 - 16000) / 2) = 20000 tokens by chars / 4, within 10%", () => {
  const n = Math.round(kept().reduce((a, m) => a + size(m), 0));
  expect(n >= 18000 && n <= 22000 ? "ok" : n).toBe("ok");
});

test("path 5: journal has one compact row, reason command, counts from the requests, after the turn's last request row", () => {
  const rows = sA.journal.filter((r) => r.type === "compact");
  expect(rows.length).toBe(1);
  expect([rows[0]?.reason, rows[0]?.before, rows[0]?.after]).toEqual(["command", head().length + kept().length, kept().length + 1]);
  const at = sA.journal.findIndex((r) => r.type === "compact");
  const reqs = sA.journal.map((r, i) => (r.type === "request" ? i : -1)).filter((i) => i >= 0);
  expect([reqs.length >= 28, at > (reqs[26] ?? Infinity), reqs.some((i) => i > at)]).toEqual([true, true, true]);
});

test("path 5: scrollback holds ready, then '❯ /compact', then the dim compaction notice", () => {
  const lines = view(A).lines;
  const want = `compacted the conversation: ${head().length + kept().length} messages to ${kept().length + 1}`;
  const r = lines.indexOf("● ready");
  const c = lines.indexOf("❯ /compact");
  const n = lines.indexOf(want);
  expect([r >= 0, c > r, n > c]).toEqual([true, true, true]);
  expect(A.stdout.includes(`\x1b[2m${want}`)).toBe(true);
});

test("path 5: the session continues and the after-compaction answer is committed", () => {
  const lines = view(A).lines;
  expect(lines.includes(`● ${after}`)).toBe(true);
  expect(lines.indexOf(`● ${after}`) > lines.indexOf("❯ next?")).toBe(true);
});

test("plan 5 kept: transcript.json starts with the summary message, meta hash matches, no transcript_edit, no invariant", () => {
  expect([sA.transcript[0]?.role, text(sA.transcript[0]?.content) === summaryMessage]).toEqual(["user", true]);
  expect(sA.meta.transcriptHash === createHash("sha256").update(sA.raw).digest("hex")).toBe(true);
  expect(sA.journal.filter((r) => r.type === "transcript_edit").length).toBe(0);
  expect(hA.server.requests.some((r) => r.invariant)).toBe(false);
});

test("run A: /exit exits 0 with the terminal restored", () => {
  expect(restored(A)).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true, input: false });
});

test("path 6: /compact on a near-empty transcript shows the dim notice, no request, no compact row", () => {
  expect(B.marks.length).toBe(stepsB.length);
  expect(hB.server.requests.length).toBe(2);
  expect(view(B).lines.includes("nothing to compact yet")).toBe(true);
  expect(B.stdout.includes("\x1b[2mnothing to compact yet")).toBe(true);
  expect(sB.journal.filter((r) => r.type === "compact").length).toBe(0);
});

test("path 6: again gets fine with no summary in its request, then /exit exits 0 restored", () => {
  const w = wire(hB, 1);
  expect([w.at(-1)?.role, text(w.at(-1)?.content)]).toEqual(["user", "again"]);
  expect(w.some((m) => text(m.content).includes("<summary>"))).toBe(false);
  expect(summaryIdx(hB).length).toBe(0);
  expect(view(B).lines.includes("● fine")).toBe(true);
  expect(restored(B)).toEqual({ exit: 0, icanon: true, echo: true, cursorVisible: true, input: false });
});
