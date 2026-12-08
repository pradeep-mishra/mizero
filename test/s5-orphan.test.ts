import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;
type W = { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string }[] };

const evidence = (name: string) => join(".ril", "evidence", "S5", process.env.EVIDENCE_VERSION ?? "local", "t4", name);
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
const usage = { prompt_tokens: 100, completion_tokens: 5 };
const bash = (id: string, command: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a command" }) });
const py = (stmt: string) =>
  `python3 -c "import json,os;p=os.environ['MIZERO_SESSION']+'/transcript.json';m=json.load(open(p));${stmt};json.dump(m,open(p,'w'),indent=2)"`;
const dropCall = (id: string) => py(`m=[x for x in m if not any(c.get('id')=='${id}' for c in (x.get('toolCalls') or []))]`);
const editNote = /^\[harness\] transcript\.json was edited: \d+ messages before, \d+ after$/;
const loadNote = /^\[harness\] transcript\.json could not be loaded \(.+\)$/;
const status = /^\[mizero\] turn \d+ · /;
const interrupted = (m: W | undefined, id: string) => m?.role === "tool" && m.tool_call_id === id && m.content === "[interrupted]";
const hasCall = (m: W | undefined, id: string) => m?.role === "assistant" && (m.tool_calls ?? []).some((c) => c?.id === id);
const msgs = (h: H, i: number): W[] => parse(h.server.requests[i]?.body ?? "")?.messages ?? [];
const sessionDir = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  return { count: ids.length, dir: join(root, ids[0] ?? "none") };
};
const journal = (dir: string) => read(join(dir, "journal.jsonl")).split("\n").filter((l) => l).map(parse);
const save = (dir: string, out: string) => {
  mkdirSync(out, { recursive: true });
  for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (isFile(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

async function drive(name: string, edit: string) {
  const noise = `NOISE-${randomBytes(6).toString("hex")}`;
  const h = await createHarness([
    { toolCalls: [bash("c1", `echo ${noise}`)], usage },
    { toolCalls: [bash("c2", edit)], usage },
    { text: "done", usage },
  ]);
  let dir = "";
  try {
    const run = await h.run(["-p", "go"], { timeoutMs: 15000 });
    const s = sessionDir(h);
    dir = s.dir;
    return {
      status: run.status,
      sessions: s.count,
      requests: h.server.requests.length,
      invariant: h.server.requests.some((r) => r.invariant),
      req2: msgs(h, 1),
      req3: msgs(h, 2),
      edits: journal(dir).filter((r) => r?.type === "transcript_edit"),
    };
  } finally {
    save(dir, evidence(name));
    await h.cleanup(evidence(name));
  }
}

test("path 6: removing tool 1 only is repaired with [interrupted] right after assistant 1", async () => {
  const r = await drive("removed-result", py("m=[x for x in m if x.get('toolCallId')!='c1']"));
  expect(r.status).toBe(0);
  expect(r.sessions).toBe(1);
  expect(r.requests).toBe(3);
  expect(r.invariant).toBe(false);
  const at = r.req3.findIndex((m) => hasCall(m, "c1"));
  expect(at >= 0).toBe(true);
  expect(interrupted(r.req3[at + 1], "c1")).toBe(true);
  expect(r.req3.some((m) => text(m.content).includes("NOISE-"))).toBe(false);
  expect(r.req3.filter((m) => editNote.test(text(m.content))).length).toBe(1);
  expect(r.edits.length).toBe(1);
}, 30000);

test("path 6: removing assistant 2 drops its call and its result from request 3", async () => {
  const r = await drive("removed-current-call", dropCall("c2"));
  expect(r.status).toBe(0);
  expect(r.sessions).toBe(1);
  expect(r.requests).toBe(3);
  expect(r.invariant).toBe(false);
  expect(r.req3.some((m) => hasCall(m, "c2"))).toBe(false);
  expect(r.req3.some((m) => m.role === "tool" && m.tool_call_id === "c2")).toBe(false);
  expect(r.req3.filter((m) => editNote.test(text(m.content))).length).toBe(1);
  expect(r.edits.length).toBe(1);
}, 30000);

test("path 6: removing assistant 1 but keeping tool 1 is kept out with a load-error note", async () => {
  const r = await drive("orphan-result", dropCall("c1"));
  expect(r.status).toBe(0);
  expect(r.sessions).toBe(1);
  expect(r.requests).toBe(3);
  expect(r.invariant).toBe(false);
  const n = r.req2.length;
  expect(n > 0).toBe(true);
  expect(isDeepStrictEqual(r.req3.slice(0, n), r.req2)).toBe(true);
  expect(r.req3.filter((m) => loadNote.test(text(m.content))).length).toBe(1);
  expect(r.req3.some((m) => editNote.test(text(m.content)))).toBe(false);
  expect(r.edits.length).toBe(1);
  expect(typeof r.edits[0]?.error === "string" && r.edits[0].error.length > 0).toBe(true);
}, 30000);

const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  return ok();
};

async function killThenResume(name: string, edit: string, edited: (file: string) => boolean) {
  const noise = `NOISE-${randomBytes(6).toString("hex")}`;
  const steps: Step[] = [{ toolCalls: [bash("c1", `echo ${noise}`)], usage }, {}, { text: "resumed", usage }];
  const h = await createHarness(steps);
  Object.assign(steps[1]!, { toolCalls: [bash("c2", `${edit} && ${h.marker}`)], usage });
  let dir = "";
  try {
    const first = h.run(["-p", "go"], { timeoutMs: 15000 });
    const up = await waitFor(() => {
      const s = sessionDir(h);
      dir = s.dir;
      return spawnSync("pgrep", ["-f", h.marker]).status === 0 && edited(join(dir, "transcript.json"));
    });
    first.kill("SIGKILL");
    const killed = await first;
    spawnSync("pkill", ["-f", h.marker]);
    const gone = await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 1);
    const seen = journal(dir).length;
    const resumed = await h.run(["--resume", "-p", "go"], { timeoutMs: 15000 });
    const rows = journal(dir).slice(seen);
    return {
      up,
      gone,
      signal: killed.signal,
      status: resumed.status,
      stderr: resumed.stderr,
      sessions: sessionDir(h).count,
      requests: h.server.requests.length,
      invariant: h.server.requests.some((r) => r.invariant),
      body: h.server.requests[2]?.body ?? "",
      wire: msgs(h, 2).filter((m) => m.role !== "system"),
      resumedEdits: rows.filter((r) => r?.type === "transcript_edit").length,
    };
  } finally {
    save(dir, evidence(name));
    await h.cleanup(evidence(name));
  }
}

test("break-it: valid edit then SIGKILL then --resume starts from the edited file with no edit note", async () => {
  const r = await killThenResume("edit-kill-resume", py("m=m[:1]+m[4:]"), (f) => parse(read(f))?.length === 2);
  expect(r.up).toBe(true);
  expect(r.signal).toBe("SIGKILL");
  expect(r.gone).toBe(true);
  expect(r.status).toBe(0);
  expect(r.sessions).toBe(1);
  expect(r.requests).toBe(3);
  expect(r.invariant).toBe(false);
  expect([r.wire[0]?.role, text(r.wire[0]?.content)]).toEqual(["user", "go"]);
  expect(hasCall(r.wire[1], "c2")).toBe(true);
  expect(interrupted(r.wire[2], "c2")).toBe(true);
  expect(r.body.includes("NOISE-")).toBe(false);
  expect(r.wire.some((m) => text(m.content).startsWith("[harness] transcript.json was edited"))).toBe(false);
  expect(r.resumedEdits).toBe(0);
}, 45000);

test("break-it: invalid edit then SIGKILL then --resume falls back to last_good and exits 0", async () => {
  const r = await killThenResume("invalid-kill-resume", `echo '{' > "$MIZERO_SESSION/transcript.json"`, (f) => isFile(f) && parse(read(f)) === undefined);
  expect(r.up).toBe(true);
  expect(r.signal).toBe("SIGKILL");
  expect(r.gone).toBe(true);
  expect(r.status).toBe(0);
  expect(r.sessions).toBe(1);
  expect(r.requests).toBe(3);
  expect(r.invariant).toBe(false);
  expect(r.stderr.split("\n").filter((l) => l.includes("transcript.last_good.json")).length).toBe(1);
  expect(r.wire.some((m) => status.test(text(m.content)))).toBe(true);
}, 45000);
