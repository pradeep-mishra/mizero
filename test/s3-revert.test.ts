import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type M = { role?: string; content?: unknown; tool_call_id?: string; tool_calls?: { id?: string }[]; toolCallId?: string; toolCalls?: { id?: string }[] };
type H = Awaited<ReturnType<typeof createHarness>>;

const out = join(".ril", "evidence", "S3", process.env.EVIDENCE_VERSION ?? "local", "t4", "revert");
const tag = randomBytes(6).toString("hex");
const noise = `NOISE-${tag}`;
const final = `S3-REVERT-${tag}`;
const note = "[harness] the provider rejected the request (HTTP 400); transcript.json was restored from transcript.last_good.json";
const notice = "the provider rejected the request; restored the last good transcript";
const usage = { prompt_tokens: 100, completion_tokens: 5 };
const bash = (id: string, command: string): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a command" }) }], usage });
const edit = `python3 -c "import json,os;p=os.environ['MIZERO_SESSION']+'/transcript.json';m=json.load(open(p));m=m[:1]+m[4:];json.dump(m,open(p,'w'),indent=2)"`;
const rejected: Step = { status: 400, body: '{"error":{"message":"invalid message"}}' };
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");
const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const wire = (h: H, i: number): M[] => (parse(h.server.requests[i]?.body ?? "")?.messages ?? []).filter((m: M) => m?.role !== "system");
const shape = (m: M) => [m.role, text(m.content), (m.tool_calls ?? m.toolCalls ?? []).map((c) => c.id), m.tool_call_id ?? m.toolCallId ?? null];

test("path 4: a 400 after an edit restores the last good transcript, adds the note, retries once, journals the revert", async () => {
  const h = await createHarness([bash("c1", `echo ${noise}`), bash("c2", edit), rejected, { text: final, usage }]);
  let dir = "";
  try {
    const run = await h.run(["-p", "go"], { timeoutMs: 30000 });
    const root = join(h.home, ".mizero", "sessions");
    const ids = existsSync(root) ? readdirSync(root) : [];
    dir = join(root, ids[0] ?? "none");
    const raw = read(join(dir, "transcript.json"));
    const transcript: M[] = parse(raw) ?? [];
    const meta = parse(read(join(dir, "meta.json"))) ?? {};
    const journal = read(join(dir, "journal.jsonl"))
      .split("\n")
      .filter((l) => l)
      .map(parse)
      .filter((x) => x);
    const seq = journal.filter((x) => ["transcript_edit", "error", "revert", "request"].includes(x.type)).map((x) => x.type);
    const err = journal.find((x) => x.type === "error");
    const rev = journal.find((x) => x.type === "revert");
    const r2 = wire(h, 1);
    const r3 = h.server.requests[2]?.body ?? "";
    const r4 = wire(h, 3);
    const r4body = h.server.requests[3]?.body ?? "";
    expect([
      run.status,
      h.server.requests.length,
      h.server.requests[2]?.status,
      r3.length > 0 && !r3.includes(noise),
      r2.length > 0 && isDeepStrictEqual(r4.slice(0, -1), r2),
      r4.at(-1)?.role === "user" && text(r4.at(-1)?.content) === note,
      r4body.includes("transcript.json was edited"),
      seq.join(","),
      err?.kind === "rejected_input" && err?.status === 400,
      rev?.reason,
      run.stderr.includes(notice),
      run.stdout.trim() === final,
      meta.transcriptHash === createHash("sha256").update(raw).digest("hex"),
      r2.length > 0 && isDeepStrictEqual(transcript.slice(0, r2.length).map(shape), r2.map(shape)),
      h.server.requests.some((q) => q.invariant),
    ]).toEqual([
      0,
      4,
      400,
      true,
      true,
      true,
      false,
      "request,request,transcript_edit,request,error,revert,request",
      true,
      "rejected_input",
      true,
      true,
      true,
      true,
      false,
    ]);
  } finally {
    mkdirSync(out, { recursive: true });
    for (const f of ["transcript.json", "transcript.last_good.json", "journal.jsonl", "meta.json"])
      if (dir && existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out);
  }
}, 60000);
