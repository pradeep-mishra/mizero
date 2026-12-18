import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { platform, release } from "node:os";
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
  const mizero = join(h.home, ".mizero");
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
    chmodSync(mizero, 0o700);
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

const okStream = (text = "ok") =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n` +
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
  "data: [DONE]\n\n";

type Logged = { method: string; url: string; authorization: string | undefined; body: string };

async function againstRoutes(
  name: string,
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
  basePath = "/v1",
  configureWith?: (h: H, url: string) => void,
) {
  return scenario(name, [], async (h, s) => {
    const log: Logged[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        log.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization, body });
        handler(req, body, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      if (configureWith) configureWith(h, origin + basePath);
      else writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: origin + basePath, apiKey: h.canary, cacheControl: false }));
      const r = await h.run(["-p", "hi"], { timeoutMs: 20000 });
      const sessionDir = s.session();
      const files = {
        meta: readFileSync(join(sessionDir, "meta.json"), "utf8"),
        journal: s.rawJournal(),
        status: (JSON.parse(readFileSync(join(sessionDir, "transcript.json"), "utf8")) as { content: string }[]).at(-1)!.content,
        system: log.length ? JSON.parse(log[0]!.body).messages?.[0]?.content ?? "" : "",
      };
      return { result: { stdout: r.stdout, stderr: r.stderr, status: r.status }, log, files, canary: h.canary };
    } finally {
      server.close();
      server.closeAllConnections();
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
        expect(tool).toMatchObject({ exit: "SIGKILL", killed: true });
        expect(tool.seconds).toBeGreaterThanOrEqual(0.5);
        expect(tool.seconds).toBeLessThan(1);
        expect(String(tool.seconds)).toMatch(/^\d+(\.\d)?$/);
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

  test.each([
    [301, "GET"],
    [302, "GET"],
    [303, "GET"],
    [307, "POST"],
    [308, "POST"],
  ])("12: a baseURL answering %s is followed and keeps authorization on the same origin", async (code, method) => {
    const seen = await againstRoutes(`redirect-${code}`, (req, _body, res) => {
      if (req.url!.startsWith("/old")) {
        res.writeHead(code, { location: "/v1/chat/completions" });
        res.end();
      } else {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(okStream());
      }
    }, "/old");
    expect(seen.result).toEqual({ stdout: "ok\n", stderr: "", status: 0 });
    expect(seen.log.map((x) => [x.method, x.url, x.authorization === `Bearer ${seen.canary}`, x.body.length > 0])).toEqual([
      ["POST", "/old/chat/completions", true, true],
      [method, "/v1/chat/completions", true, method === "POST"],
    ]);
  });

  test("13: whole floats written raw in config and on the wire print as integers, and index 0 then 0.0 merges", async () => {
    const frames = [
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"bash","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0.0,"function":{"arguments":"{\\"command\\":\\"echo hi\\",\\"description\\":\\"d\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":1e3,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":5.0}}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    let calls = 0;
    const seen = await againstRoutes(
      "raw-numbers",
      (_req, _body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(calls++ === 0 ? frames : okStream("fin"));
      },
      "/v1",
      (h, url) => writeFileSync(join(h.home, ".mizero", "config.json"), `{"baseURL":"${url}","apiKey":"${h.canary}","cacheControl":false,"maxOutputTokens":32000.0,"model":1.0}`),
    );
    expect(seen.result).toEqual({ stdout: "fin\n", stderr: "$ echo hi\n", status: 0 });
    expect(seen.log).toHaveLength(2);
    expect(seen.log[0]!.body.startsWith('{"model":1,"stream":true,"stream_options":{"include_usage":true},"max_tokens":32000,')).toBe(true);
    expect(seen.files.meta).toContain('"model": 1,');
    expect(seen.files.meta).toContain('"inputTokens": 1000,');
    expect(seen.files.meta).toContain('"outputTokens": 2,');
    const rows = seen.files.journal.map((l) => l.replace(/^\{"t":"[^"]+",/, "{"));
    expect(rows[0]).toMatch(/^\{"type":"start","model":1,/);
    expect(rows).toContain('{"type":"usage","input":1000,"output":2,"cachedInput":5}');
    expect(seen.files.system).toContain("\n- Model: 1\n");
  });

  test("13: huge whole usage counts print in full in meta", async () => {
    const stream = okStream().replace("data: [DONE]", 'data: {"choices":[],"usage":{"prompt_tokens":1e16,"completion_tokens":1e20}}\n\ndata: [DONE]');
    const seen = await againstRoutes("usage-1e16", (_req, _body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(stream);
    });
    expect(seen.result).toEqual({ stdout: "ok\n", stderr: "", status: 0 });
    expect(seen.files.meta).toContain('"inputTokens": 10000000000000000,');
    expect(seen.files.meta).toContain('"outputTokens": 100000000000000000000,');
  });

  test.each([
    [100.5, (path: string) => `${"x".repeat(50)}\n[200 bytes truncated; full output: ${path}]\n${"x".repeat(50)}\n[exit 0, <s>]`],
    [-10, () => "[exit 0, <s>]"],
  ])("14: toolOutputMaxChars %s cuts as the TypeScript build cuts", (limit, expected) =>
    scenario(
      `max-chars-${limit}`,
      [bash("c1", "head -c 300 /dev/zero | tr '\\0' x"), ok()],
      async (h, s) => {
        const r = await h.run(["-p", "x"], { timeoutMs: 15000 });
        expect({ stdout: r.stdout, status: r.status }).toEqual({ stdout: "ok\n", status: 0 });
        const content: string = s.transcript()[2].content;
        expect(content.replace(/\[exit 0, \d+(?:\.\d)?s\]$/, "[exit 0, <s>]")).toBe(expected(join(s.session(), "outputs", "t001_c1.txt")));
      },
      configure({ toolOutputMaxChars: limit }),
    ));

  test("15: an unwritable session folder fails with the Node wording on stderr and in the journal", () =>
    scenario("errno-session-dir", [bash("c1", 'chmod 500 "$MIZERO_SESSION"'), bash("c2", "echo hi"), ok()], async (h, s) => {
      const r = await h.run(["-p", "x"], { timeoutMs: 15000 });
      const dir = s.session();
      const tmp = (text: string) => text.replace(/\.\d+\.tmp'/g, ".<pid>.tmp'");
      expect({ stdout: r.stdout, stderr: tmp(r.stderr), status: r.status }).toEqual({
        stdout: "",
        stderr: `$ chmod 500 "$MIZERO_SESSION"\nerror: EACCES: permission denied, open '${dir}/transcript.json.<pid>.tmp'\n`,
        status: 1,
      });
      chmodSync(dir, 0o700);
      const rows = s.journal().map(({ t, ...rest }) => rest);
      expect(rows.slice(-2).map((x) => ({ ...x, message: x.message && tmp(x.message) }))).toEqual([
        { type: "error", kind: "fatal", message: `EACCES: permission denied, open '${dir}/transcript.json.<pid>.tmp'` },
        { type: "end", reason: "error" },
      ]);
    }));

  test("15: a read-only ~/.mizero fails with the Node mkdir wording", () =>
    scenario("errno-mkdir", [ok()], async (h) => {
      const r = await h.run(["-p", "x"], { bin: wrapper(h, 'chmod 500 "$HOME/.mizero"'), timeoutMs: 15000 });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({
        stdout: "",
        stderr: `error: EACCES: permission denied, mkdir '${h.home}/.mizero/sessions'\n`,
        status: 1,
      });
    }));

  test("15: a removed working folder fails with the Node uv_cwd wording", () =>
    scenario("errno-cwd", [ok()], async (h) => {
      const r = await h.run(["-p", "x"], { bin: wrapper(h, 'mkdir "$HOME/gone" && cd "$HOME/gone" && rmdir "$HOME/gone"'), timeoutMs: 15000 });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({
        stdout: "",
        stderr: "error: ENOENT: process.cwd failed with error no such file or directory, the current working directory was likely removed without changing the working directory, uv_cwd\n",
        status: 1,
      });
    }));

  test("16: a 400 error body over 10 MB that ends in context length exceeded is an overflow", async () => {
    const body = Buffer.concat([Buffer.alloc(11 * 1024 * 1024, 120), Buffer.from(" context length exceeded")]);
    const r = await againstRaw("huge-error-body", () => ({ status: 400, type: "application/json", body }));
    expect(r).toEqual({
      stdout: "",
      stderr: "error: the conversation is too long for the model; start a new run with a shorter prompt\n",
      status: 1,
    });
  }, 60000);

  test("17: a key variable named like a harness variable is removed from the child", () =>
    scenario(
      "key-var-ci",
      [bash("c1", 'echo "CI=${CI-unset}"'), ok()],
      async (h, s) => {
        const r = await h.run(["-p", "x"], { bin: wrapper(h, "export CI=secret\nunset MIZERO_API_KEY"), timeoutMs: 15000 });
        expect({ stdout: r.stdout, status: r.status }).toEqual({ stdout: "ok\n", status: 0 });
        expect(s.transcript()[2].content.replace(/\[exit 0, \d+(?:\.\d)?s\]$/, "[exit 0, <s>]")).toBe("CI=unset\n[exit 0, <s>]");
      },
      (h) => writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: "$CI", cacheControl: false })),
    ));

  test("18: the OS line does not depend on PATH holding uname", () =>
    scenario("os-line-path", [ok()], async (h, s) => {
      const only = join(h.root, "only-node");
      mkdirSync(only);
      symlinkSync(process.execPath, join(only, "node"));
      const r = await h.run(["-p", "x"], { bin: wrapper(h, `export PATH='${only}'`), timeoutMs: 15000 });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "ok\n", stderr: "", status: 0 });
      expect(s.system()).toContain(`\n- OS: ${platform()} ${release()}\n`);
    }));

  test("19: a 400 body with an emoji between context and length is a rejected input", async () => {
    const r = await againstRaw("emoji-error-body", () => ({ status: 400, type: "application/json", body: Buffer.from("context\u{1F600}length") }));
    expect(r).toEqual({
      stdout: "",
      stderr: "error: the provider rejected the request (HTTP 400); check model and baseURL in ~/.mizero/config.json\n",
      status: 1,
    });
  });

  test.each([
    ["?x=1", "/v1/chat/completions?x=1"],
    ["../w/chat", "/v1/w/chat"],
    ["/v1/next?u=http://x/y", "/v1/next?u=http://x/y"],
    ["HTTP://127.0.0.1:{port}/v1/up", "/v1/up"],
    ["mailto:x@y", "/v1/chat/completions"],
  ])("20: a 307 Location of %s resolves as fetch resolves it", async (location, landed) => {
    let first = true;
    const seen = await againstRoutes(`location-${landed.replace(/\W/g, "_")}`, (req, _body, res) => {
      if (first) {
        first = false;
        res.writeHead(307, { location: location.replace("{port}", String(req.socket.localPort)) });
        res.end();
      } else {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(okStream());
      }
    });
    const network = location.startsWith("mailto:");
    expect(seen.result).toEqual({ stdout: "ok\n", stderr: network ? "retry 1 in <1s\n" : "", status: 0 });
    expect(seen.log.map((x) => [x.method, x.url, x.authorization === `Bearer ${seen.canary}`])).toEqual([
      ["POST", "/v1/chat/completions", true],
      ["POST", landed, true],
    ]);
  });

  test("21: values below 1e-5 print as plain decimals in the request, the journal, meta and the status note", async () => {
    const stream = okStream().replace("data: [DONE]", 'data: {"choices":[],"usage":{"prompt_tokens":0.000002,"completion_tokens":2.5e-6}}\n\ndata: [DONE]');
    const seen = await againstRoutes(
      "tiny-numbers",
      (_req, _body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(stream);
      },
      "/v1",
      (h, url) => writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: url, apiKey: h.canary, cacheControl: false, maxOutputTokens: 0.000001 })),
    );
    expect(seen.result).toEqual({ stdout: "ok\n", stderr: "", status: 0 });
    expect(seen.log[0]!.body).toContain('"max_tokens":0.000001,');
    const rows = seen.files.journal.map((l) => l.replace(/^\{"t":"[^"]+",/, "{"));
    expect(rows).toContain('{"type":"usage","input":0.000002,"output":0.0000025}');
    expect(seen.files.meta).toContain('"inputTokens": 0.000002,');
    expect(seen.files.meta).toContain('"outputTokens": 0.0000025,');
    expect(seen.files.status.replace(/ · \d+s$/, "")).toBe("[mizero] turn 1 · context 0.000002/400k · in 0.000002 out 0.0000025");
  });

  test("22: a 400 body with a dotted capital I between context and length is an overflow", async () => {
    const r = await againstRaw("dotted-i-error-body", () => ({ status: 400, type: "application/json", body: Buffer.from("context\u0130length") }));
    expect(r).toEqual({
      stdout: "",
      stderr: "error: the conversation is too long for the model; start a new run with a shorter prompt\n",
      status: 1,
    });
  });

  test("23: an environment variable whose name is not UTF-8 is dropped from the child", () =>
    scenario("env-name-bytes", [bash("c1", "env | grep -a '=v$'"), ok()], async (h, s) => {
      const path = join(h.root, "name-wrapper.sh");
      writeFileSync(path, `#!/bin/sh\nexec env "$(printf 'N\\377')=v" '${process.env.MIZERO_BIN}' "$@"\n`);
      chmodSync(path, 0o755);
      const r = await h.run(["-p", "x"], { bin: path, timeoutMs: 15000 });
      expect({ stdout: r.stdout, stderr: r.stderr, status: r.status }).toEqual({ stdout: "ok\n", stderr: "$ env | grep -a '=v$'\n", status: 0 });
      expect(s.transcript()[2].content.replace(/\[exit 1, \d+(?:\.\d)?s\]$/, "[exit 1, <s>]")).toBe("[exit 1, <s>]");
    }));
});
