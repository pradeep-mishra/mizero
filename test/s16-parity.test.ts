import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bash = (id: string, command: string): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify({ command, description: "d" }) }] });
const ok = (): Step => ({ text: "ok" });

async function scenario<T>(name: string, steps: Step[], body: (h: H, s: { session: () => string; journal: () => any[]; rawJournal: () => string[]; meta: () => any; transcript: () => any[]; system: () => string }) => Promise<T>, setup?: (h: H) => void) {
  const h = await createHarness(steps);
  setup?.(h);
  const evidence = join(repo, ".ril", "evidence", "S16", process.env.EVIDENCE_VERSION || "local", "parity", name);
  const sessions = join(h.home, ".mizero", "sessions");
  const session = () => join(sessions, readdirSync(sessions)[0]!);
  const rawJournal = () => readFileSync(join(session(), "journal.jsonl"), "utf8").split("\n").filter((l) => l);
  try {
    return await body(h, {
      session,
      journal: () => rawJournal().map((l) => JSON.parse(l)),
      rawJournal,
      meta: () => JSON.parse(readFileSync(join(session(), "meta.json"), "utf8")),
      transcript: () => JSON.parse(readFileSync(join(session(), "transcript.json"), "utf8")),
      system: () => JSON.parse(h.server.requests[0]!.body).messages[0].content,
    });
  } finally {
    if (existsSync(sessions))
      for (const id of readdirSync(sessions)) {
        const outputs = join(sessions, id, "outputs");
        if (existsSync(outputs)) chmodSync(outputs, 0o700);
        for (const file of ["transcript.json", "journal.jsonl", "meta.json"])
          if (existsSync(join(sessions, id, file))) {
            mkdirSync(evidence, { recursive: true });
            cpSync(join(sessions, id, file), join(evidence, file));
          }
      }
    await h.cleanup(evidence);
  }
}

function wrapper(h: H, shell: string) {
  const path = join(h.root, "wrapper.sh");
  writeFileSync(path, `#!/bin/sh\n${shell}\nexec '${process.env.MIZERO_BIN}' "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

const configure = (extra: object) => (h: H) =>
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false, ...extra }));

async function rawServer(respond: () => { status: number; type: string; body: Buffer }) {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const out = respond();
      res.writeHead(out.status, { "content-type": out.type });
      res.end(out.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  return { url, close: () => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections())) };
}

async function againstRaw(name: string, respond: () => { status: number; type: string; body: Buffer }) {
  return scenario(name, [], async (h) => {
    const server = await rawServer(respond);
    try {
      writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: server.url, apiKey: h.canary, cacheControl: false }));
      const r = await h.run(["-p", "x"], { timeoutMs: 15000 });
      return { stdout: r.stdout, stderr: r.stderr, status: r.status };
    } finally {
      await server.close();
    }
  });
}

describe("headless parity with the TypeScript build", () => {
  test("1: a non-UTF-8 environment variable does not stop a bash call or leak into stderr", () =>
    scenario("env-bytes", [bash("c1", "echo hi"), ok()], async (h, s) => {
      const r = await h.run(["-p", "x"], { bin: wrapper(h, "export BADVAR=$(printf '\\377\\376')"), timeoutMs: 15000 });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "ok\n", stderr: "$ echo hi\n", status: 0 });
      expect(r.stderr).not.toContain("panicked");
      expect(s.journal().map((x) => x.type)).toEqual(["start", "request", "tool", "request", "end"]);
    }));

  test("2: a bad-arguments call still takes a number, so the next call writes t001_c2.txt", () =>
    scenario(
      "call-numbering",
      [{ toolCalls: [{ id: "c1", name: "bash", arguments: "{nope" }, { id: "c2", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "d" }) }] }, ok()],
      async (h, s) => {
        const r = await h.run(["-p", "x"], { timeoutMs: 15000 });
        expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "ok\n", stderr: "$ \n$ echo hi\n", status: 0 });
        const dir = s.session();
        expect(readdirSync(join(dir, "outputs"))).toEqual(["t001_c2.txt"]);
        const tools = s.journal().filter((x) => x.type === "tool");
        const rows = tools.map(({ t, ...rest }) => rest);
        expect(rows[0]).toEqual({ type: "tool", id: "c1", command: "", exit: null, seconds: 0, killed: false, output: "" });
        expect(typeof rows[1].seconds).toBe("number");
        expect({ ...rows[1], seconds: 0 }).toEqual({ type: "tool", id: "c2", command: "echo hi", exit: 0, seconds: 0, killed: false, output: join(dir, "outputs", "t001_c2.txt") });
      },
    ));

  test("3: an AGENTS.md with a leading BOM is trimmed as JavaScript trims", () =>
    scenario(
      "agents-bom",
      [ok()],
      async (h, s) => {
        await h.run(["-p", "x"], { timeoutMs: 15000 });
        expect(s.system().endsWith(`\n\n# ${realpathSync(h.work)}/AGENTS.md\n\nUse tabs.`)).toBe(true);
      },
      (h) => writeFileSync(join(h.work, "AGENTS.md"), "\uFEFFUse tabs.\n"),
    ));

  test("3: U+0085 is not whitespace to JavaScript trim and stays in the system prompt", () =>
    scenario(
      "agents-nel",
      [ok()],
      async (h, s) => {
        await h.run(["-p", "x"], { timeoutMs: 15000 });
        expect(s.system().endsWith(`\n\n# ${realpathSync(h.work)}/AGENTS.md\n\n\u0085Use tabs.\u0085`)).toBe(true);
      },
      (h) => writeFileSync(join(h.work, "AGENTS.md"), "\u0085Use tabs.\u0085\n"),
    ));

  test("4: a fractional maxOutputTokens and a numeric model pass through as numbers", () =>
    scenario(
      "config-numbers",
      [ok()],
      async (h, s) => {
        const r = await h.run(["-p", "x"], { timeoutMs: 15000 });
        expect({ stdout: r.stdout, status: r.status }).toEqual({ stdout: "ok\n", status: 0 });
        const body = JSON.parse(h.server.requests[0]!.body);
        expect([body.model, body.max_tokens]).toEqual([123, 77.5]);
        expect(h.server.requests[0]!.body).toContain('"model":123,');
        expect(h.server.requests[0]!.body).toContain('"max_tokens":77.5,');
        expect(s.system()).toContain("\n- Model: 123\n");
        expect(s.meta().model).toBe(123);
        expect(s.journal()[0]).toMatchObject({ type: "start", model: 123 });
      },
      configure({ maxOutputTokens: 77.5, model: 123 }),
    ));

  test.each([
    [1000.5, "1k"],
    [-5, "-5"],
  ])("4: contextWindow %s is used as given in the status note", (window, shown) =>
    scenario(
      `config-window-${shown}`,
      [ok(), ok()],
      async (h, s) => {
        const r = await h.run(["-p", "x"], { timeoutMs: 15000 });
        expect(r.status).toBe(0);
        const last = s.transcript().at(-1);
        expect(last.content).toMatch(new RegExp(`^\\[mizero\\] turn 1 · context 0/${shown} · in 0 out 0 · \\d+s$`));
      },
      configure({ contextWindow: window }),
    ));

  test("4: bashTimeoutS 0.5 kills a sleeping call after half a second", () =>
    scenario(
      "config-timeout",
      [bash("c1", "sleep 3"), ok()],
      async (h, s) => {
        const r = await h.run(["-p", "x"], { timeoutMs: 15000 });
        expect({ stdout: r.stdout, status: r.status }).toEqual({ stdout: "ok\n", status: 0 });
        const tool = s.journal().find((x) => x.type === "tool");
        expect(tool).toMatchObject({ exit: "SIGKILL", seconds: 0.5, killed: true });
        expect(s.transcript()[2]).toEqual({ role: "tool", toolCallId: "c1", content: "[killed after 0.5s timeout]" });
      },
      configure({ bashTimeoutS: 0.5 }),
    ));

  test("5: a null cached_tokens is kept as cachedInput null in the journal", () =>
    scenario("cached-null", [{ text: "ok", usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: null } } }], async (h, s) => {
      await h.run(["-p", "x"], { timeoutMs: 15000 });
      const line = s.rawJournal().find((l) => l.includes('"type":"usage"'))!;
      expect(line.replace(/^\{"t":"[^"]+",/, "{")).toBe('{"type":"usage","input":10,"output":2,"cachedInput":null}');
    }));

  test("6: arguments holding a number too large for a double still run the command", () =>
    scenario(
      "big-number-arguments",
      [{ toolCalls: [{ id: "c1", name: "bash", arguments: '{"command":"echo hi","description":"d","x":1e999}' }] }, ok()],
      async (h, s) => {
        const r = await h.run(["-p", "x"], { timeoutMs: 15000 });
        expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "ok\n", stderr: "$ echo hi\n", status: 0 });
        const tool = s.transcript()[2];
        expect({ ...tool, content: tool.content.replace(/\[exit 0, \d+(?:\.\d)?s\]$/, "[exit 0, <s>]") }).toEqual({ role: "tool", toolCallId: "c1", content: "hi\n[exit 0, <s>]" });
      },
    ));

  test("7: an output file that cannot be created is a fatal error with the OS message", () =>
    scenario("outputs-unwritable", [bash("c1", 'chmod 500 "$MIZERO_SESSION/outputs"'), bash("c2", "echo hi"), ok()], async (h, s) => {
      const r = await h.run(["-p", "x"], { timeoutMs: 15000 });
      const dir = s.session();
      const file = join(dir, "outputs", "t002_c1.txt");
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({
        stdout: "",
        stderr: `$ chmod 500 "$MIZERO_SESSION/outputs"\n$ echo hi\nerror: EACCES: permission denied, open '${file}'\n`,
        status: 1,
      });
      const rows = s.journal().map(({ t, ...rest }) => rest);
      expect(rows.slice(-2)).toEqual([
        { type: "error", kind: "fatal", message: `EACCES: permission denied, open '${file}'` },
        { type: "end", reason: "error" },
      ]);
    }));

  test("8: a fractional usage count is kept as the provider wrote it", () =>
    scenario("usage-fraction", [{ text: "ok", usage: { prompt_tokens: 12.5, completion_tokens: 3 } }], async (h, s) => {
      await h.run(["-p", "x"], { timeoutMs: 15000 });
      const line = s.rawJournal().find((l) => l.includes('"type":"usage"'))!;
      expect(line.replace(/^\{"t":"[^"]+",/, "{")).toBe('{"type":"usage","input":12.5,"output":3}');
      expect(s.meta()).toMatchObject({ inputTokens: 12.5, outputTokens: 3 });
    }));

  test("9: an SSE stream that starts with a BOM parses as the TypeScript build parses it", async () => {
    const frame = (choice: object) => `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
    const body = Buffer.concat([
      Buffer.from("\uFEFF"),
      Buffer.from(frame({ index: 0, delta: { content: "hello" } }) + frame({ index: 0, delta: {}, finish_reason: "stop" }) + "data: [DONE]\n\n"),
    ]);
    const r = await againstRaw("sse-bom", () => ({ status: 200, type: "text/event-stream", body }));
    expect(r).toEqual({ stdout: "hello\n", stderr: "", status: 0 });
  });

  test("10: an error body that is not UTF-8 is still read, so a context-length message is an overflow", async () => {
    const body = Buffer.concat([Buffer.from("maximum context "), Buffer.from([0xff, 0xfe])]);
    const r = await againstRaw("error-body-bytes", () => ({ status: 400, type: "application/json", body }));
    expect(r).toEqual({
      stdout: "",
      stderr: "error: the conversation is too long for the model; start a new run with a shorter prompt\n",
      status: 1,
    });
  });

  test("11: a HOME with // and /./ gives normalised paths in the prompt, the journal and the session folder", () =>
    scenario(
      "home-normalised",
      [bash("c1", "echo hi"), ok()],
      async (h, s) => {
        const r = await h.run(["-p", "x"], { bin: wrapper(h, 'export HOME="$HOME//./"'), timeoutMs: 15000 });
        expect({ stdout: r.stdout, status: r.status }).toEqual({ stdout: "ok\n", status: 0 });
        const sessions = join(h.home, ".mizero", "sessions");
        const id = readdirSync(sessions)[0]!;
        const dir = join(sessions, id);
        expect(s.system()).toContain(`- Your context is in ${dir}/transcript.json:`);
        expect(s.system().endsWith(`\n\n# ${h.home}/.mizero/AGENTS.md\n\nGlobal.`)).toBe(true);
        expect(s.journal().find((x) => x.type === "tool").output).toBe(join(dir, "outputs", "t001_c1.txt"));
        expect(s.meta().id).toBe(id);
      },
      (h) => writeFileSync(join(h.home, ".mizero", "AGENTS.md"), "Global."),
    ));
});
