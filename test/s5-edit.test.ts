import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type M = { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string }[]; toolCalls?: { id?: string }[] };

const evidence = (name: string) => join(".ril", "evidence", "S5", process.env.EVIDENCE_VERSION ?? "local", "t2", name);
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");
const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const excerpt = (m: M | undefined) => text(m?.content).slice(0, 120);
const status2 = /^\[mizero\] turn 2 · context \S+ · in \S+ out \S+ · (\d+m)?\d+s$/;
const anyEdit = /^\[harness\] transcript\.json was edited: \d+ messages before, \d+ after$/;
const usage = { prompt_tokens: 100, completion_tokens: 5 };
const bash = (id: string, command: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a command" }) });
const snap = (cmd: string) =>
  `cp "$MIZERO_SESSION/transcript.json" "$MIZERO_SESSION/before.json" && ${cmd} && cp "$MIZERO_SESSION/transcript.json" "$MIZERO_SESSION/after.json"`;
const py = (stmt: string) =>
  `python3 -c "import json,os;p=os.environ['MIZERO_SESSION']+'/transcript.json';m=json.load(open(p));${stmt};json.dump(m,open(p,'w'),indent=2)"`;
const sedEdit = `f="$MIZERO_SESSION/transcript.json"; a=$(grep -n '^  {' "$f" | sed -n 2p | cut -d: -f1); b=$(grep -n '^  {' "$f" | sed -n 5p | cut -d: -f1); sed -i '' "$a,$((b-1))d" "$f"`;
const dropNoise = py("del m[next(i for i,x in enumerate(m) if 'NOISE-' in str(x.get('content')))]");

async function drive(name: string, step1: Step["toolCalls"], step2: Step["toolCalls"], check: (r: Awaited<ReturnType<typeof result>>) => void) {
  const h = await createHarness([
    { toolCalls: step1, usage },
    { toolCalls: step2, usage },
    { text: "done", usage },
  ]);
  let dir = "";
  try {
    const run = await h.run(["-p", "go"], { timeoutMs: 15000 });
    const root = join(h.home, ".mizero", "sessions");
    const ids = existsSync(root) ? readdirSync(root) : [];
    dir = join(root, ids[0] ?? "none");
    check(await result(h, run.status, ids.length, dir));
  } finally {
    const out = evidence(name);
    mkdirSync(out, { recursive: true });
    for (const f of ["transcript.json", "before.json", "after.json", "journal.jsonl", "meta.json"])
      if (dir && existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out);
  }
}

async function result(h: Awaited<ReturnType<typeof createHarness>>, status: number | null, sessions: number, dir: string) {
  const body = h.server.requests[2]?.body ?? "";
  const wire: M[] = (parse(body)?.messages ?? []).filter((m: M) => m?.role !== "system");
  const edits = read(join(dir, "journal.jsonl"))
    .split("\n")
    .filter((l) => l)
    .map(parse)
    .filter((r) => r?.type === "transcript_edit");
  return {
    status,
    sessions,
    requests: h.server.requests.length,
    body,
    wire,
    before: (parse(read(join(dir, "before.json"))) ?? null) as M[] | null,
    after: (parse(read(join(dir, "after.json"))) ?? null) as M[] | null,
    final: (parse(read(join(dir, "transcript.json"))) ?? []) as M[],
    edits,
  };
}

const validEdit = (name: string, command: string) =>
  test(`path 3: a ${name} edit deleting messages 2 to 4 is reloaded`, async () => {
    const noise = `NOISE-${randomBytes(6).toString("hex")}`;
    await drive(name, [bash("c1", `echo ${noise}`)], [bash("c2", snap(command))], (r) => {
      expect(r.status).toBe(0);
      expect(r.sessions).toBe(1);
      expect(r.requests).toBe(3);
      expect(r.before?.length).toBe(5);
      expect(r.after?.length).toBe(2);
      expect(r.body.includes(noise)).toBe(false);
      expect(r.wire.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user", "user"]);
      expect(excerpt(r.wire[0])).toBe(excerpt(r.after?.[0]));
      expect((r.wire[1]?.tool_calls ?? []).map((c) => c.id)).toEqual(["c2"]);
      expect(r.wire[2]?.tool_call_id).toBe("c2");
      expect(excerpt(r.wire[3])).toBe(`[harness] transcript.json was edited: ${r.before?.length} messages before, ${r.after?.length} after`);
      expect(excerpt(r.wire[4])).toMatch(status2);
      expect(isDeepStrictEqual(r.final.slice(0, 2), r.after)).toBe(true);
      expect(r.edits.length).toBe(1);
      expect([r.edits[0]?.before, r.edits[0]?.after]).toEqual([5, 2]);
    });
  }, 30000);

validEdit("python3", py("m=m[:1]+m[4:]"));
validEdit("sed", sedEdit);

test("break-it: two edits in one turn both reload, notes after both tool results", async () => {
  const noise = `NOISE-${randomBytes(6).toString("hex")}`;
  await drive(
    "two-edits",
    [bash("c1a", `echo ${noise}-a`), bash("c1b", `echo ${noise}-b`)],
    [bash("c2a", dropNoise), bash("c2b", dropNoise)],
    (r) => {
      expect(r.status).toBe(0);
      expect(r.requests).toBe(3);
      expect(r.wire.filter((m) => m.role === "tool").some((m) => text(m.content).includes(noise))).toBe(false);
      const w = r.wire;
      expect([w.at(-5)?.role, w.at(-5)?.tool_call_id]).toEqual(["tool", "c2a"]);
      expect([w.at(-4)?.role, w.at(-4)?.tool_call_id]).toEqual(["tool", "c2b"]);
      expect([w.at(-3)?.role, w.at(-2)?.role, w.at(-1)?.role]).toEqual(["user", "user", "user"]);
      expect(excerpt(w.at(-3))).toMatch(anyEdit);
      expect(excerpt(w.at(-2))).toMatch(anyEdit);
      expect(excerpt(w.at(-1))).toMatch(status2);
      expect(w.filter((m) => anyEdit.test(excerpt(m))).length).toBe(2);
      expect(r.edits.length).toBe(2);
      expect(r.edits.map((e) => e.before - e.after)).toEqual([1, 1]);
    },
  );
}, 30000);

test("control: a turn with no edit adds no edit note and no transcript_edit row", async () => {
  const noise = `NOISE-${randomBytes(6).toString("hex")}`;
  await drive("no-edit", [bash("c1", `echo ${noise}`)], [bash("c2", "true")], (r) => {
    expect(r.status).toBe(0);
    expect(r.requests).toBe(3);
    expect(r.body.includes(noise)).toBe(true);
    expect(r.wire.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user", "assistant", "tool", "user"]);
    expect(excerpt(r.wire.at(-1))).toMatch(status2);
    expect(r.body.includes("[harness] transcript.json was edited")).toBe(false);
    expect(r.final.some((m) => excerpt(m).startsWith("[harness] transcript.json"))).toBe(false);
    expect(r.edits.length).toBe(0);
  });
}, 30000);

const validFile = (m: M[]) => {
  const seen = new Set<string | undefined>();
  return m.every((x: any) => {
    for (const c of x.toolCalls ?? x.tool_calls ?? []) seen.add(c.id);
    return x.role !== "tool" || seen.has(x.toolCallId ?? x.tool_call_id);
  });
};

test("path 3/6: an edit removing the current call, then a later edit in the same turn, is kept", async () => {
  await drive(
    "drop-current-then-edit",
    [bash("c1", "echo one")],
    [bash("c2a", py("m=m[:1]")), bash("c2b", "echo mid"), bash("c2c", py("m[0]['content']='EDITED-FIRST'"))],
    (r) => {
      expect(r.status).toBe(0);
      expect(r.requests).toBe(3);
      expect(text(r.final[0]?.content).startsWith("EDITED-FIRST")).toBe(true);
      expect(text(r.wire[0]?.content).startsWith("EDITED-FIRST")).toBe(true);
      expect(r.body.includes("could not be loaded")).toBe(false);
      expect(r.final.some((m) => text(m.content).includes("could not be loaded"))).toBe(false);
      expect(validFile(r.final)).toBe(true);
    },
  );
}, 30000);

test("path 3: a valid edit appending a message keeps the real tool result after its call", async () => {
  await drive(
    "append-keeps-result",
    [bash("c1", "echo one")],
    [bash("c2", `${py("m.append({'role':'user','content':'APPENDED'})")} && echo REALOUT-42`)],
    (r) => {
      expect(r.status).toBe(0);
      expect(r.requests).toBe(3);
      const i = r.wire.findIndex((m) => (m.tool_calls ?? []).some((c) => c.id === "c2"));
      expect(i).toBeGreaterThanOrEqual(0);
      expect([r.wire[i + 1]?.role, r.wire[i + 1]?.tool_call_id]).toEqual(["tool", "c2"]);
      expect(text(r.wire[i + 1]?.content)).toContain("REALOUT-42");
      expect(r.body.includes("[interrupted]")).toBe(false);
    },
  );
}, 30000);

test("path 3: an append by one call keeps a later same-turn call's real result after the assistant", async () => {
  await drive(
    "append-then-call",
    [bash("c1", "echo one")],
    [bash("c2a", py("m.append({'role':'user','content':'APPENDED'})")), bash("c2b", "echo REALOUT-B")],
    (r) => {
      expect(r.status).toBe(0);
      expect(r.requests).toBe(3);
      const i = r.wire.findIndex((m) => (m.tool_calls ?? []).some((c) => c.id === "c2a"));
      expect(i).toBeGreaterThanOrEqual(0);
      expect([r.wire[i + 1]?.role, r.wire[i + 1]?.tool_call_id]).toEqual(["tool", "c2a"]);
      expect([r.wire[i + 2]?.role, r.wire[i + 2]?.tool_call_id]).toEqual(["tool", "c2b"]);
      expect(text(r.wire[i + 2]?.content)).toContain("REALOUT-B");
      expect(r.body.includes("[interrupted]")).toBe(false);
    },
  );
}, 30000);

const pairs = (m: any[]) =>
  m.flatMap((x, i) =>
    (x.tool_calls ?? x.toolCalls ?? []).some((c: any) => c.id === "call_0")
      ? [[m[i + 1]?.role, m[i + 1]?.tool_call_id ?? m[i + 1]?.toolCallId, text(m[i + 1]?.content).trim()]]
      : [],
  );

test("path 3: a call id reused in a later turn keeps each result after its own assistant", async () => {
  await drive("reused-call-id", [bash("call_0", "echo AAA-first")], [bash("call_0", "echo BBB-second")], (r) => {
    expect(r.status).toBe(0);
    expect(r.requests).toBe(3);
    const want = [
      ["tool", "call_0", expect.stringContaining("AAA-first")],
      ["tool", "call_0", expect.stringContaining("BBB-second")],
    ];
    expect(pairs(r.wire)).toEqual(want);
    expect(r.body.includes("[interrupted]")).toBe(false);
    expect(pairs(r.final)).toEqual(want);
    expect(r.final.some((m) => text(m.content).includes("[interrupted]"))).toBe(false);
  });
}, 30000);
