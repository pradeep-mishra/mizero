import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const answer = "There are 3 files here.";
const command = "ls | wc -l";
const AUTH = "error: the provider refused the API key (HTTP 401); set MIZERO_API_KEY or apiKey in ~/.mizero/config.json\n";
const eventTypes = ["text", "reasoning", "tool_start", "tool_end", "status", "retry", "notice", "error", "done"];
const lsCall = (): Step => ({
  toolCalls: [{ id: "call_ls", name: "bash", arguments: JSON.stringify({ command, description: "Count files in this folder" }) }],
  usage: { prompt_tokens: 100, completion_tokens: 20 },
});
const answerStep = (): Step => ({
  text: answer,
  usage: { prompt_tokens: 1250, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 64 } },
});
const script = (): Step[] => [lsCall(), answerStep()];

async function withHarness<T>(name: string, steps: Step[], body: (h: Awaited<ReturnType<typeof createHarness>>, session: () => string) => Promise<T>) {
  const h = await createHarness(steps);
  for (const file of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(h.work, file), file);
  const evidence = join(repo, ".ril", "evidence", "S16", process.env.EVIDENCE_VERSION || "local", "T5", name);
  const sessions = join(h.home, ".mizero", "sessions");
  const session = () => join(sessions, readdirSync(sessions)[0]!);
  try {
    return await body(h, session);
  } finally {
    if (existsSync(sessions))
      for (const id of readdirSync(sessions))
        for (const file of ["transcript.json", "journal.jsonl", "meta.json"])
          if (existsSync(join(sessions, id, file))) {
            mkdirSync(evidence, { recursive: true });
            cpSync(join(sessions, id, file), join(evidence, file));
          }
    await h.cleanup(evidence);
  }
}

const lines = (text: string) => text.split("\n").filter((l) => l !== "");
const journalOf = (dir: string) => lines(readFileSync(join(dir, "journal.jsonl"), "utf8")).map((l) => JSON.parse(l));
const elapsed = (line: string) => line.replace(/ · \d+(?:m\d+)?s$/, " · <elapsed>");

describe("a -p task that runs bash and finishes", () => {
  test("the answer and a newline are all of stdout; $ command is all of stderr; exit 0", () =>
    withHarness("plain", script(), async (h) => {
      const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: `${answer}\n`, stderr: `$ ${command}\n`, status: 0 });
      expect(h.server.requests).toHaveLength(2);
    }));

  test("the second request carries the tool call and its result as a pair", () =>
    withHarness("pairing", script(), async (h) => {
      await h.run(["-p", "count files here"], { timeoutMs: 15000 });
      const first = JSON.parse(h.server.requests[0]!.body).messages;
      expect(first[0].role).toBe("system");
      expect(first.at(-1)).toMatchObject({ role: "user", content: "count files here" });
      const second = JSON.parse(h.server.requests[1]!.body).messages;
      const at = second.findIndex((m: any) => m.role === "assistant" && m.tool_calls?.[0]?.id === "call_ls");
      expect(at).toBeGreaterThanOrEqual(0);
      expect(second[at + 1]).toMatchObject({ role: "tool", tool_call_id: "call_ls" });
      expect(second[at + 1].content).toMatch(/\[exit 0, \d+(?:\.\d)?s\]$/);
    }));

  test("--json prints one valid event per line of the design types and ends with done", () =>
    withHarness("json", script(), async (h) => {
      const r = await h.run(["-p", "count files here", "--json"], { timeoutMs: 15000 });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      expect(r.stdout.endsWith("\n")).toBe(true);
      const events = lines(r.stdout).map((l) => JSON.parse(l));
      for (const e of events) expect(eventTypes).toContain(e.type);
      expect(events.at(-1)).toEqual({ type: "done", reply: answer });
      expect(events.find((e) => e.type === "tool_start")).toEqual({ type: "tool_start", id: "call_ls", description: "Count files in this folder", command });
      expect(events.find((e) => e.type === "tool_end")).toMatchObject({ type: "tool_end", id: "call_ls", exit: 0, killed: false });
      expect(events.filter((e) => e.type === "status").map((e) => elapsed(e.line))).toEqual([
        "[mizero] turn 1 · context 100/400k · in 100 out 20 · <elapsed>",
        "[mizero] turn 2 · context 1.3k/400k · in 1.4k out 50 · <elapsed>",
      ]);
      expect(events.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe(answer);
    }));
});

describe("a 401 from the provider", () => {
  const refuse = (): Step[] => [{ status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}' }];

  test("prints the golden auth message on stderr, nothing on stdout, exit 1", () =>
    withHarness("auth", refuse(), async (h, session) => {
      const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "", stderr: AUTH, status: 1 });
      expect(h.server.requests).toHaveLength(1);
      const rows = journalOf(session());
      expect(rows.map((x) => x.type)).toEqual(["start", "request", "error", "end"]);
      expect(rows[2]).toMatchObject({ kind: "auth", status: 401, message: "HTTP 401" });
      expect(rows[3]).toMatchObject({ reason: "error" });
    }));

  test("with --json the error is one event line and the exit is 1", () =>
    withHarness("auth-json", refuse(), async (h) => {
      const r = await h.run(["-p", "count files here", "--json"], { timeoutMs: 15000 });
      expect(r.status).toBe(1);
      expect(lines(r.stdout).map((l) => JSON.parse(l))).toEqual([
        { type: "error", kind: "auth", message: AUTH.slice("error: ".length, -1) },
      ]);
      expect(r.stderr).toBe("");
    }));
});

describe("the session files after the success path", () => {
  test("the journal holds start, request, usage, tool, request, usage, end with the golden fields", () =>
    withHarness("journal", script(), async (h, session) => {
      const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
      expect(r.status).toBe(0);
      const dir = session();
      const raw = lines(readFileSync(join(dir, "journal.jsonl"), "utf8"));
      const rows = raw.map((l) => JSON.parse(l));
      expect(rows.map((x) => x.type)).toEqual(["start", "request", "usage", "tool", "request", "usage", "end"]);
      for (const row of rows) {
        expect(Object.keys(row)[0]).toBe("t");
        expect(row.t).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      }
      const body = ({ t, type, ...rest }: any) => rest;
      expect(body(rows[0])).toEqual({ model: "anthropic/claude-opus-5.5", cwd: realpathSync(h.work), resumed: false });
      expect(body(rows[1])).toEqual({ turn: 1, messages: 1, tools: 1 });
      expect(body(rows[2])).toEqual({ input: 100, output: 20 });
      expect(Object.keys(rows[2])).toEqual(["t", "type", "input", "output"]);
      expect(body(rows[3])).toMatchObject({ id: "call_ls", command, exit: 0, killed: false, output: join(dir, "outputs", "t001_c1.txt") });
      expect(Object.keys(rows[3])).toEqual(["t", "type", "id", "command", "exit", "seconds", "killed", "output"]);
      expect(raw[3]).not.toMatch(/"seconds":\d+\.0[,}]/);
      expect(body(rows[4])).toEqual({ turn: 2, messages: 4, tools: 1 });
      expect(body(rows[5])).toEqual({ input: 1250, output: 30, cachedInput: 64 });
      expect(body(rows[6])).toEqual({ reason: "done" });
      expect(readFileSync(join(dir, "outputs", "t001_c1.txt"), "utf8")).toMatch(/\d/);
    }));

  test("the status note is the last message of each turn and the files agree", () =>
    withHarness("status-note", script(), async (h, session) => {
      await h.run(["-p", "count files here"], { timeoutMs: 15000 });
      const dir = session();
      const text = readFileSync(join(dir, "transcript.json"), "utf8");
      const messages = JSON.parse(text);
      expect(text).toBe(JSON.stringify(messages, null, 2));
      expect(messages.map((m: any) => m.role)).toEqual(["user", "assistant", "tool", "user", "assistant", "user"]);
      expect(messages[1]).toEqual({
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_ls", name: "bash", arguments: JSON.stringify({ command, description: "Count files in this folder" }) }],
      });
      expect(messages[2].content).toMatch(/\n\[exit 0, \d+(?:\.\d)?s\]$/);
      expect(elapsed(messages[3].content)).toBe("[mizero] turn 1 · context 100/400k · in 100 out 20 · <elapsed>");
      expect(messages[4]).toEqual({ role: "assistant", content: answer });
      expect(elapsed(messages[5].content)).toBe("[mizero] turn 2 · context 1.3k/400k · in 1.4k out 50 · <elapsed>");
      const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
      expect(Object.keys(meta)).toEqual(["id", "cwd", "model", "createdAt", "turns", "inputTokens", "outputTokens", "transcriptHash", "trackedCwd"]);
      expect(meta).toMatchObject({ turns: 2, inputTokens: 1350, outputTokens: 50, trackedCwd: realpathSync(h.work) });
      expect(meta.id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
      expect(meta.transcriptHash).toBe(createHash("sha256").update(text).digest("hex"));
    }));

  test("the canary key is in no output, request body or file", () =>
    withHarness("canary", script(), async (h) => {
      const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
      expect(r.stdout + r.stderr).not.toContain(h.canary);
      for (const request of h.server.requests) expect(request.body).not.toContain(h.canary);
      await h.verify();
    }));
});
