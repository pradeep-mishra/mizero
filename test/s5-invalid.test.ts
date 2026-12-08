import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, test } from "vitest";
import { createHarness } from "./harness";

type M = { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string }[]; toolCalls?: { id?: string }[]; toolCallId?: string };

const evidence = (name: string) => join(".ril", "evidence", "S5", process.env.EVIDENCE_VERSION ?? "local", "t3", name);
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");
const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const isFile = (p: string) => existsSync(p) && statSync(p).isFile();
const read = (p: string) => (isFile(p) ? readFileSync(p, "utf8") : "");
const excerpt = (m: M | undefined) => text(m?.content).slice(0, 120);
const status2 = /^\[mizero\] turn 2 · context \S+ · in \S+ out \S+ · (\d+m)?\d+s$/;
const usage = { prompt_tokens: 100, completion_tokens: 5 };
const bash = (id: string, command: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a command" }) });
const py = (stmt: string) =>
  `python3 -c "import json,os;p=os.environ['MIZERO_SESSION']+'/transcript.json';m=json.load(open(p));${stmt};json.dump(m,open(p,'w'),indent=2)"`;
const path = `"$MIZERO_SESSION/transcript.json"`;

async function drive(name: string, edit: string, timeoutMs = 15000) {
  const h = await createHarness([
    { toolCalls: [bash("c1", "echo one")], usage },
    { toolCalls: [bash("c2", edit)], usage },
    { text: "done", usage },
  ]);
  let dir = "";
  try {
    const start = Date.now();
    const run = await h.run(["-p", "go"], { timeoutMs });
    const ms = Date.now() - start;
    const root = join(h.home, ".mizero", "sessions");
    const ids = existsSync(root) ? readdirSync(root) : [];
    dir = join(root, ids[0] ?? "none");
    const msgs = (i: number): M[] => parse(h.server.requests[i]?.body ?? "")?.messages ?? [];
    const edits = read(join(dir, "journal.jsonl"))
      .split("\n")
      .filter((l) => l)
      .map(parse)
      .filter((r) => r?.type === "transcript_edit");
    return {
      status: run.status,
      ms,
      sessions: ids.length,
      requests: h.server.requests.length,
      req2: msgs(1),
      req3: msgs(2),
      edits,
      fileIsRegular: isFile(join(dir, "transcript.json")),
      final: (parse(read(join(dir, "transcript.json"))) ?? null) as M[] | null,
    };
  } finally {
    const out = evidence(name);
    mkdirSync(out, { recursive: true });
    for (const f of ["transcript.json", "journal.jsonl", "meta.json"])
      if (dir && isFile(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out);
  }
}

const invalid = (name: string, edit: string) =>
  test(`path 4/5: ${name} is kept out with a load-error note`, async () => {
    const r = await drive(name.replace(/\W+/g, "-"), edit);
    expect(r.status).toBe(0);
    expect(r.sessions).toBe(1);
    expect(r.requests).toBe(3);
    const n = r.req2.length;
    expect(n).toBe(5);
    expect(isDeepStrictEqual(r.req3.slice(0, n), r.req2)).toBe(true);
    const tail = r.req3.slice(n);
    expect(tail.map((m) => m.role)).toEqual(["assistant", "tool", "user", "user"]);
    expect((tail[0]?.tool_calls ?? []).map((c) => c.id)).toEqual(["c2"]);
    expect(tail[1]?.tool_call_id).toBe("c2");
    const note = text(tail[2]?.content);
    expect(note.startsWith("[harness] transcript.json could not be loaded (")).toBe(true);
    expect(note.endsWith(")")).toBe(true);
    expect(note.length > "[harness] transcript.json could not be loaded ()".length).toBe(true);
    expect(excerpt(tail[3])).toMatch(status2);
    expect(r.edits.length).toBe(1);
    expect(typeof r.edits[0]?.error === "string" && r.edits[0].error.length > 0).toBe(true);
    expect(r.fileIsRegular).toBe(true);
    const history = r.req3.filter((m) => m.role !== "system");
    expect(r.final?.length).toBe(history.length + 2);
    expect(isDeepStrictEqual(r.final?.slice(0, history.length).map((m) => [m.role, text(m.content)]), history.map((m) => [m.role, text(m.content)]))).toBe(true);
    expect(r.final?.map((m) => m.role).slice(-2)).toEqual(["assistant", "user"]);
    expect(text(r.final?.at(-2)?.content)).toBe("done");
  }, 30000);

invalid("invalid JSON", `echo '{' > ${path}`);
invalid("a user message without content", py("m.append({'role':'user'})"));
invalid("a tool message without toolCallId", py("m.append({'role':'tool','content':'x'})"));
invalid("a message with role narrator", py("m.append({'role':'narrator','content':'x'})"));
invalid("rm of the file", `rm ${path}`);
invalid("rm then mkdir at the path", `rm ${path} && mkdir ${path}`);

test("break-it: an edit to [] leaves the system message, the edit note and status 2", async () => {
  const r = await drive("empty", py("m=[]"));
  expect(r.status).toBe(0);
  expect(r.requests).toBe(3);
  expect(r.req3.map((m) => m.role)).toEqual(["system", "user", "user"]);
  expect(excerpt(r.req3[1])).toBe("[harness] transcript.json was edited: 5 messages before, 0 after");
  expect(excerpt(r.req3[2])).toMatch(status2);
  expect(r.edits.length).toBe(1);
  expect([r.edits[0]?.before, r.edits[0]?.after]).toEqual([5, 0]);
  expect(r.fileIsRegular).toBe(true);
}, 30000);

test("break-it: an edit to 10,000 messages is reloaded in order within 20 s", async () => {
  const r = await drive("ten-thousand", py("m=[{'role':'user','content':'m%d'%i} for i in range(10000)]"), 25000);
  expect(r.status).toBe(0);
  expect(r.ms < 20000).toBe(true);
  expect(r.requests).toBe(3);
  const w = r.req3.filter((m) => m.role !== "system");
  expect(w.length).toBe(10002);
  expect(w.slice(0, 10000).every((m, i) => m.role === "user" && m.content === `m${i}`)).toBe(true);
  expect(excerpt(w[10000])).toBe("[harness] transcript.json was edited: 5 messages before, 10000 after");
  expect(excerpt(w[10001])).toMatch(status2);
  expect(r.edits.length).toBe(1);
  expect([r.edits[0]?.before, r.edits[0]?.after]).toEqual([5, 10000]);
}, 60000);
