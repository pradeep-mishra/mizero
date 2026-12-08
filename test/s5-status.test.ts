import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";

const evidence = join(".ril", "evidence", "S5", process.env.EVIDENCE_VERSION ?? "local", "t1");
type M = { role?: string; content?: unknown };
const E = "(\\d+m)?\\d+s";
const note = (s: string) => new RegExp(`^\\[mizero\\] ${s.replace(/[.[\]]/g, "\\$&")} · ${E}$`);
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");
const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");

let h: Awaited<ReturnType<typeof createHarness>>;
let dir = "";
let ids: string[] = [];
const status: (number | null)[] = [];
const transcripts: M[][] = [];
let metaA: any = {};
let metaB: any = {};

const body = (i: number): any => parse(h.server.requests[i]?.body ?? "") ?? {};
const wire = (i: number): M[] => (body(i).messages ?? []).filter((m: M) => m?.role !== "system");
const excerpt = (m: M | undefined) => text(m?.content).slice(0, 120);

beforeAll(async () => {
  h = await createHarness([
    {
      toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Run a command" }) }],
      usage: { prompt_tokens: 1234, completion_tokens: 5 },
    },
    { text: "done", usage: { prompt_tokens: 5678, completion_tokens: 7 } },
    { text: "again done", usage: { prompt_tokens: 9000, completion_tokens: 1 } },
  ]);
  status.push((await h.run(["-p", "go"], { timeoutMs: 15000 })).status);
  const root = join(h.home, ".mizero", "sessions");
  ids = existsSync(root) ? readdirSync(root) : [];
  dir = join(root, ids[0] ?? "none");
  transcripts.push(parse(read(join(dir, "transcript.json"))) ?? []);
  metaA = parse(read(join(dir, "meta.json"))) ?? {};
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false, contextWindow: 50000 }));
  status.push((await h.run(["--resume", "-p", "again"], { timeoutMs: 15000 })).status);
  transcripts.push(parse(read(join(dir, "transcript.json"))) ?? []);
  metaB = parse(read(join(dir, "meta.json"))) ?? {};
}, 40000);

afterAll(async () => {
  mkdirSync(evidence, { recursive: true });
  for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(evidence, f));
  await h.cleanup(evidence);
});

test("path 1: run exits 0 with one session and two requests", () => {
  expect(status[0]).toBe(0);
  expect(ids.length).toBe(1);
  expect(h.server.requests.length >= 2).toBe(true);
});

test("path 1: request 2 ends with the tool result then the turn 1 status note", () => {
  const w = wire(1);
  expect(w.at(-2)?.role).toBe("tool");
  expect(w.at(-1)?.role).toBe("user");
  expect(excerpt(w.at(-1))).toMatch(note("turn 1 · context 1.2k/200k · in 1.2k out 5"));
});

test("path 1: transcript.json ends with the turn 2 status note", () => {
  const last = transcripts[0]?.at(-1);
  expect(last?.role).toBe("user");
  expect(excerpt(last)).toMatch(note("turn 2 · context 5.7k/200k · in 6.9k out 12"));
});

test("path 1: meta.json has turns 2, inputTokens 6912, outputTokens 12", () => {
  expect([metaA.turns, metaA.inputTokens, metaA.outputTokens]).toEqual([2, 6912, 12]);
});

test("break-it: --resume exits 0 and its request holds both earlier status notes", () => {
  expect(status[1]).toBe(0);
  expect(h.server.requests.length).toBe(3);
  const notes = wire(2).filter((m) => m.role === "user").map(excerpt);
  expect(notes.some((s) => note("turn 1 · context 1.2k/200k · in 1.2k out 5").test(s))).toBe(true);
  expect(notes.some((s) => note("turn 2 · context 5.7k/200k · in 6.9k out 12").test(s))).toBe(true);
});

test("break-it: after --resume with contextWindow 50000 the turn count continues to 3", () => {
  const last = transcripts[1]?.at(-1);
  expect(last?.role).toBe("user");
  expect(excerpt(last)).toMatch(note("turn 3 · context 9k/50k · in 15.9k out 13"));
  expect(metaB.turns).toBe(3);
});

test("path 2: request 1's system message names the session transcript.json path", () => {
  const sys = (body(0).messages ?? []).filter((m: M) => m?.role === "system").map((m: M) => text(m.content)).join("\n");
  const homes = [h.home, existsSync(h.home) ? realpathSync(h.home) : h.home];
  expect(homes.some((p) => sys.includes(join(p, ".mizero", "sessions", ids[0] ?? "none", "transcript.json")))).toBe(true);
});
