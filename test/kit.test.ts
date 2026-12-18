import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { leftover } from "./harness";

const servers: { close(): Promise<void> }[] = [];
const harnesses: { cleanup(): Promise<void> }[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const h of harnesses.splice(0)) await h.cleanup().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function serve(script: Step[]) {
  const { startFakeServer } = await import("./fake-server");
  const s = await startFakeServer(script);
  servers.push(s);
  return s;
}

async function harness(script: Step[] = []) {
  const { createHarness } = await import("./harness");
  const h = await createHarness(script);
  harnesses.push(h);
  return h;
}

const post = (url: string, body: unknown) =>
  fetch(`${url}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const chat = (messages: unknown[]) => ({ model: "m", stream: true, messages });
const user = { role: "user", content: "hi" };
const call = (id: string) => ({ id, type: "function", function: { name: "bash", arguments: "{}" } });

const frames = (text: string) => text.split("\n\n").filter(Boolean).map((f) => f.replace(/^data: /, ""));
const chunks = (text: string) =>
  frames(text)
    .filter((f) => f !== "[DONE]")
    .map((f) => JSON.parse(f));
const deltas = (text: string) => chunks(text).flatMap((c) => c.choices.map((x: any) => x.delta ?? {}));

const sh = (h: { run(a: string[], o?: { bin?: string }): Promise<unknown> }, script: string) =>
  h.run(["-c", script], { bin: "/bin/sh" });

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });

test("server streams a reply split mid-line and the client reads it whole", async () => {
  const s = await serve([{ text: "hello world", split: [7, 40] }]);
  const res = await post(s.url, chat([user]));
  const pieces: string[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pieces.push(dec.decode(value, { stream: true }));
  }
  const whole = pieces.join("");
  expect(res.status).toBe(200);
  expect(pieces.length).toBeGreaterThan(1);
  expect(pieces[0]).toHaveLength(7);
  expect(pieces[0]).not.toContain("\n");
  expect(whole.startsWith("data: ")).toBe(true);
  expect(whole.endsWith("data: [DONE]\n\n")).toBe(true);
  expect(
    deltas(whole)
      .map((d) => d.content ?? "")
      .join(""),
  ).toBe("hello world");
});

test("server scripts reasoning, usage and finish_reason", async () => {
  const s = await serve([
    { reasoning: "think", text: "ok", usage: { prompt_tokens: 11, completion_tokens: 7 }, finishReason: "length" },
    { text: "plain" },
  ]);
  const a = await (await post(s.url, chat([user]))).text();
  const d = deltas(a);
  expect(d.map((x) => x.reasoning ?? x.reasoning_content ?? "").join("")).toBe("think");
  expect(d.map((x) => x.content ?? "").join("")).toBe("ok");
  expect(chunks(a).find((c) => c.usage)?.usage).toMatchObject({ prompt_tokens: 11, completion_tokens: 7 });
  expect(chunks(a).flatMap((c) => c.choices.map((x: any) => x.finish_reason)).filter(Boolean)).toEqual(["length"]);
  const b = await (await post(s.url, chat([user]))).text();
  expect(chunks(b).flatMap((c) => c.choices.map((x: any) => x.finish_reason)).filter(Boolean)).toEqual(["stop"]);
});

test("server scripts tool calls as indexed fragments", async () => {
  const s = await serve([
    {
      toolCalls: [
        { id: "call_1", name: "bash", arguments: '{"command":"ls | wc -l"}' },
        { id: "call_2", name: "bash", arguments: '{"command":"pwd"}' },
      ],
    },
  ]);
  const text = await (await post(s.url, chat([user]))).text();
  const parts = deltas(text).flatMap((d) => d.tool_calls ?? []);
  for (const [i, id, args] of [
    [0, "call_1", '{"command":"ls | wc -l"}'],
    [1, "call_2", '{"command":"pwd"}'],
  ] as const) {
    const mine = parts.filter((p: any) => p.index === i);
    expect(mine[0].id).toBe(id);
    expect(mine[0].function.name).toBe("bash");
    expect(mine.map((p: any) => p.function.arguments ?? "").join("")).toBe(args);
  }
  expect(chunks(text).flatMap((c) => c.choices.map((x: any) => x.finish_reason)).filter(Boolean)).toEqual([
    "tool_calls",
  ]);
});

test("server scripts status codes, headers and body", async () => {
  const s = await serve([{ status: 500, headers: { "retry-after": "2" }, body: "boom" }]);
  const res = await post(s.url, chat([user]));
  expect(res.status).toBe(500);
  expect(res.headers.get("retry-after")).toBe("2");
  expect(await res.text()).toBe("boom");
});

test("server honours delays", async () => {
  const s = await serve([{ text: "x", delayMs: 250 }]);
  const t = Date.now();
  await (await post(s.url, chat([user]))).text();
  expect(Date.now() - t).toBeGreaterThanOrEqual(240);
});

test("server can end a stream without [DONE]", async () => {
  const s = await serve([{ text: "hi", noDone: true }]);
  const res = await post(s.url, chat([user]));
  const text = await res.text();
  expect(res.status).toBe(200);
  expect(text).not.toContain("[DONE]");
  expect(deltas(text).map((d) => d.content ?? "").join("")).toBe("hi");
});

test("server can close the socket mid-stream", async () => {
  const s = await serve([{ text: "abcdefghij", split: [20], close: true }]);
  const out = await post(s.url, chat([user]))
    .then((r) => r.text())
    .catch(() => "");
  expect(out).not.toContain("[DONE]");
  expect(s.requests).toHaveLength(1);
});

test("server logs the request body verbatim with a time", async () => {
  const s = await serve([{ text: "ok" }]);
  const body = '{"model":"m",  "stream":true,\n "messages":[{"role":"user","content":"h\\u00e9llo"}] }';
  const before = Date.now();
  await (await post(s.url, body)).text();
  const after = Date.now();
  expect(s.requests).toHaveLength(1);
  expect(s.requests[0].body).toBe(body);
  expect(s.requests[0].time).toBeGreaterThanOrEqual(before);
  expect(s.requests[0].time).toBeLessThanOrEqual(after);
  expect(s.requests[0].status).toBe(200);
  expect(s.requests[0].invariant).toBe(false);
});

test("server answers 400 invariant to an orphan tool message and a missing tool result, not to a paired exchange", async () => {
  const s = await serve([{ text: "done" }]);
  const paired = await post(
    s.url,
    chat([user, { role: "assistant", content: "", tool_calls: [call("c1")] }, { role: "tool", tool_call_id: "c1", content: "3" }]),
  );
  expect(paired.status).toBe(200);
  await paired.text();

  const orphan = await post(s.url, chat([user, { role: "tool", tool_call_id: "zz", content: "x" }]));
  expect(orphan.status).toBe(400);
  expect(await orphan.text()).toContain("invariant");

  const missing = await post(
    s.url,
    chat([user, { role: "assistant", content: "", tool_calls: [call("c2")] }, { role: "user", content: "next" }]),
  );
  expect(missing.status).toBe(400);
  expect(await missing.text()).toContain("invariant");

  expect(s.requests.map((r) => r.invariant)).toEqual([false, true, true]);
  expect(s.requests.map((r) => r.status)).toEqual([200, 400, 400]);
});

test("harness runs the binary under a throwaway home and work with a canary key", async () => {
  const h = await harness();
  expect(h.canary).toMatch(/^sk-or-v1-canary-\w+$/);
  const r = (await sh(h, 'echo "$HOME"; pwd; test -n "$MIZERO_API_KEY" && echo keyset')) as { stdout: string; status: number };
  const [home, cwd, key] = r.stdout.trim().split("\n");
  expect(r.status).toBe(0);
  expect(realpathSync(home)).toBe(realpathSync(h.home));
  expect(realpathSync(cwd)).toBe(realpathSync(h.work));
  expect(key).toBe("keyset");
  const cfg = JSON.parse(readFileSync(join(h.home, ".mizero", "config.json"), "utf8"));
  expect(cfg.baseURL).toBe(h.server.url);
  expect(cfg.apiKey).toBe(h.canary);
});

test("harness passes a clean run", async () => {
  const h = await harness([{ text: "ok" }]);
  await sh(h, "echo hi");
  await sh(h, `${h.marker} >/dev/null 2>&1 & kill $!; wait`);
  await (await post(h.server.url, chat([user]))).text();
  await expect(h.verify()).resolves.not.toThrow();
});

test.each([
  ["stdout", 'echo "$MIZERO_API_KEY"'],
  ["stderr", 'echo "$MIZERO_API_KEY" >&2'],
  ["a file under home", 'mkdir -p "$HOME/.mizero/sessions/x" && echo "$MIZERO_API_KEY" > "$HOME/.mizero/sessions/x/leak.txt"'],
])("harness fails on a planted canary in %s", async (_n, script) => {
  const h = await harness();
  await sh(h, script);
  await expect(h.verify()).rejects.toThrow(/canary/);
});

test("harness fails when the server answered invariant", async () => {
  const h = await harness();
  const res = await post(h.server.url, chat([user, { role: "tool", tool_call_id: "zz", content: "x" }]));
  expect(res.status).toBe(400);
  await expect(h.verify()).rejects.toThrow(/invariant/);
});

test("harness catches a leftover marker process and cleanup kills it", async () => {
  const h = await harness();
  await sh(h, `${h.marker} >/dev/null 2>&1 &`);
  await expect(h.verify()).rejects.toThrow(/leftover/);
  await h.cleanup().catch(() => {});
  expect(leftover(h.marker)).toBe(false);
});

test("harness removes $R after saving evidence", async () => {
  const h = await harness([{ text: "ok" }]);
  const ev = mkdtempSync(join(tmpdir(), "kit-evidence-"));
  dirs.push(ev);
  await sh(h, "echo evidence-line");
  await (await post(h.server.url, '{"model":"m","messages":[{"role":"user","content":"req-body-xyz"}]}')).text();
  expect(existsSync(h.root)).toBe(true);
  await h.cleanup(ev);
  expect(existsSync(h.root)).toBe(false);
  const saved = files(ev);
  expect(saved.length).toBeGreaterThan(0);
  for (const f of saved) expect(statSync(f).size).toBeGreaterThan(0);
  const all = saved.map((f) => readFileSync(f, "utf8")).join("\n");
  expect(all).toContain("evidence-line");
  expect(all).toContain("req-body-xyz");
});

const a = (...ids: string[]) => ({ role: "assistant", content: "", tool_calls: ids.map(call) });
const t = (id: string) => ({ role: "tool", tool_call_id: id, content: "x" });

test("server answers 200 to valid tool exchanges, one batch or several", async () => {
  const s = await serve([{ text: "a" }, { text: "b" }]);
  for (const messages of [
    [user, a("c1"), t("c1")],
    [user, a("c1"), t("c1"), a("c2", "c3"), t("c3"), t("c2")],
  ]) {
    const res = await post(s.url, chat(messages));
    expect(res.status).toBe(200);
    await res.text();
  }
});

test.each([
  ["a duplicate result", [user, a("c1"), t("c1"), t("c1")]],
  ["a stale result in a later batch", [user, a("c1"), t("c1"), a("c2"), t("c1"), t("c2")]],
  ["a tool message after a user message", [user, a("c1"), t("c1"), user, t("c1")]],
  ["an invalid role", [user, { role: "robot" }]],
  ["a missing role", [user, { content: "x" }]],
])("server answers 400 invariant to %s", async (_n, messages) => {
  const s = await serve([{ text: "x" }]);
  const res = await post(s.url, chat(messages));
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("invariant");
  expect(s.requests[0].invariant).toBe(true);
});

const withEnv = async (vars: Record<string, string | undefined>, fn: () => Promise<void>) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
};

test.each([
  ["exit 2", 'printf "#!/bin/sh\nexit 2\n"'],
  ["exit 3", 'printf "#!/bin/sh\nexit 3\n"'],
  ["a missing binary", null],
])("harness fails the leftover check when pgrep gives %s", async (_n, script) => {
  const h = await harness();
  const bin = mkdtempSync(join(tmpdir(), "kit-bin-"));
  dirs.push(bin);
  if (script) {
    const r = spawnSync("sh", ["-c", `${script} > "${join(bin, "pgrep")}" && chmod +x "${join(bin, "pgrep")}"`]);
    expect(r.status).toBe(0);
  }
  await withEnv({ PATH: bin }, async () => {
    await expect(h.verify()).rejects.toThrow();
  });
});

const fakePgrep = (body: string) => {
  const bin = mkdtempSync(join(tmpdir(), "kit-bin-"));
  dirs.push(bin);
  writeFileSync(join(bin, "pgrep"), `#!/bin/sh\necho call >> "$0.calls"\n${body}\n`, { mode: 0o755 });
  return { bin, calls: () => readFileSync(join(bin, "pgrep.calls"), "utf8").split("\n").filter((l) => l).length };
};

test("harness leftover check passes when pgrep exits 3 once and then 1", async () => {
  const h = await harness();
  const pgrep = fakePgrep('[ -e "$0.seen" ] && exit 1\n: > "$0.seen"\nexit 3');
  await withEnv({ PATH: pgrep.bin }, async () => {
    await expect(h.verify()).resolves.toBeUndefined();
  });
  expect(pgrep.calls()).toBe(2);
});

test("harness leftover check fails after 5 tries when pgrep always exits 3, naming status and stderr", async () => {
  const h = await harness();
  const pgrep = fakePgrep('echo "pgrep: Cannot get process list" >&2\nexit 3');
  await withEnv({ PATH: pgrep.bin }, async () => {
    await expect(h.verify()).rejects.toThrow(/leftover check failed: pgrep status 3 signal null error null stderr "pgrep: Cannot get process list\\n"/);
  });
  expect(pgrep.calls()).toBe(5);
});

test("harness leftover check names the error code when pgrep is missing", async () => {
  const h = await harness();
  const bin = mkdtempSync(join(tmpdir(), "kit-bin-"));
  dirs.push(bin);
  await withEnv({ PATH: bin }, async () => {
    await expect(h.verify()).rejects.toThrow(/leftover check failed: pgrep status null signal null error ENOENT/);
  });
});

test("harness fails verify after a run killed by the timeout", async () => {
  const h = await harness();
  const r = await h.run(["-c", "sleep 5"], { bin: "/bin/sh", timeoutMs: 200 });
  expect(r.signal).toBe("SIGKILL");
  await expect(h.verify()).rejects.toThrow();
});

test("harness timeout kills the whole process group and run returns promptly", async () => {
  const h = await harness();
  const t0 = Date.now();
  await h.run(["-c", `${h.marker} & ${h.marker}`], { bin: "/bin/sh", timeoutMs: 300 });
  expect(Date.now() - t0).toBeLessThan(3000);
  expect(leftover(h.marker)).toBe(false);
}, 15000);

test("harness child env has no MIZERO_* but the canary, and no colour variables", async () => {
  const h = await harness();
  await withEnv(
    { MIZERO_BASE_URL: "http://example.invalid/v1", MIZERO_MODEL: "x", MIZERO_BIN: "/bin/true", NO_COLOR: "1", FORCE_COLOR: "1" },
    async () => {
      const r = (await sh(h, "env")) as { stdout: string };
      const names = r.stdout.split("\n").map((l) => l.split("=")[0]);
      expect(names.filter((n) => n.startsWith("MIZERO_"))).toEqual(["MIZERO_API_KEY"]);
      expect(names).not.toContain("NO_COLOR");
      expect(names).not.toContain("FORCE_COLOR");
      expect(r.stdout).toContain(`MIZERO_API_KEY=${h.canary}`);
    },
  );
});

test("harness cleanup runs verify so a forgotten verify still fails, and still tears down", async () => {
  const h = await harness();
  await sh(h, 'echo "$MIZERO_API_KEY"');
  await expect(h.cleanup()).rejects.toThrow(/canary/);
  expect(existsSync(h.root)).toBe(false);
});

test("harness cleanup passes after a clean run without verify being called", async () => {
  const h = await harness([{ text: "ok" }]);
  await sh(h, "echo hi");
  await (await post(h.server.url, chat([user]))).text();
  await expect(h.cleanup()).resolves.not.toThrow();
});

test("harness fails on the canary inside a fake-server request body", async () => {
  const h = await harness([{ text: "ok" }]);
  await (await post(h.server.url, chat([{ role: "user", content: `key ${h.canary}` }]))).text();
  await expect(h.verify()).rejects.toThrow(/canary/);
});

test("harness flags a request after the script is exhausted", async () => {
  const h = await harness([{ text: "ok" }]);
  await (await post(h.server.url, chat([user]))).text();
  await expect(h.verify()).resolves.not.toThrow();
  await (await post(h.server.url, chat([user]))).text();
  await expect(h.verify()).rejects.toThrow();
});

test("harness verify does not follow symlinks under home", async () => {
  const h = await harness();
  const outside = mkdtempSync(join(tmpdir(), "kit-outside-"));
  dirs.push(outside);
  writeFileSync(join(outside, "secret.txt"), h.canary);
  mkdirSync(join(h.home, ".mizero", "sessions"), { recursive: true });
  symlinkSync(join(outside, "secret.txt"), join(h.home, ".mizero", "sessions", "link.txt"));
  await expect(h.verify()).resolves.not.toThrow();
});

test("harness evidence holds each run's exit code and signal", async () => {
  const h = await harness();
  const ev = mkdtempSync(join(tmpdir(), "kit-evidence-"));
  dirs.push(ev);
  await sh(h, "exit 42");
  await sh(h, "kill -TERM $$");
  await h.cleanup(ev);
  const all = files(ev)
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
  expect(all).toContain("42");
  expect(all).toContain("SIGTERM");
});

test("harness default limit kills a hung run before vitest's own timeout", async () => {
  const h = await harness();
  const t0 = Date.now();
  const r = await h.run(["-c", h.marker], { bin: "/bin/sh" });
  expect(Date.now() - t0).toBeLessThan(5000);
  expect(r.timedOut).toBe(true);
  expect(leftover(h.marker)).toBe(false);
  await expect(h.verify()).rejects.toThrow(/hung/);
});

test("harness cleanup kills every run's process group, marker or not", async () => {
  const h = await harness();
  const pidFile = join(h.work, "pid");
  const pending = h.run(["-c", 'echo $$ > "$PWD/pid"; exec sleep 31'], { bin: "/bin/sh", timeoutMs: 60000 });
  for (let i = 0; i < 50 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    await h.cleanup().catch(() => {});
    for (let i = 0; i < 40 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive()).toBe(false);
  } finally {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
    await pending;
  }
});

test.each([
  ["a null entry in messages", JSON.stringify(chat([user, null]))],
  ["a non-JSON body", "{not json"],
  ["a body without a messages array", JSON.stringify({ model: "m", stream: true })],
  ["duplicate ids in one tool_calls", JSON.stringify(chat([user, a("c1", "c1"), t("c1")]))],
  ["a null entry in tool_calls", JSON.stringify(chat([user, { role: "assistant", content: "", tool_calls: [null] }]))],
])("server answers 400 invariant to %s", async (_n, body) => {
  const s = await serve([{ text: "x" }]);
  const res = await post(s.url, body);
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("invariant");
  expect(s.requests[0].invariant).toBe(true);
}, 3000);

test("harness fails on a planted canary in a file under work", async () => {
  const h = await harness();
  await sh(h, 'echo "$MIZERO_API_KEY" > "$PWD/leak.txt"');
  await expect(h.verify()).rejects.toThrow(/canary/);
});

test("harness closes the child's stdin so cat returns at once", async () => {
  const h = await harness();
  const r = await h.run(["-c", "cat"], { bin: "/bin/sh", timeoutMs: 2000 });
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(0);
});

test("harness openStdin keeps the child's stdin open so cat waits", async () => {
  const h = await harness();
  const r = await h.run(["-c", "cat"], { bin: "/bin/sh", timeoutMs: 1000, openStdin: true });
  expect(r.timedOut).toBe(true);
});

const origin = (url: string) => new URL(url).origin;

test("server answers 404 to any request but POST <base>/chat/completions and logs method, path and headers", async () => {
  const s = await serve([{ text: "ok" }]);
  const bad: [string, string][] = [
    ["GET", "/v1/chat/completions"],
    ["PUT", "/v1/chat/completions"],
    ["POST", "/v1/v1/chat/completions"],
    ["POST", "/chat/completions"],
    ["PUT", "/nope"],
  ];
  for (const [method, path] of bad) {
    const res = await fetch(origin(s.url) + path, { method, body: method === "GET" ? undefined : chat([user]) as any });
    expect(res.status).toBe(404);
    await res.text();
  }
  expect(s.requests.map((r) => [r.method, r.path, r.status])).toEqual(bad.map(([m, p]) => [m, p, 404]));
  const res = await fetch(`${s.url}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer abc", "x-probe": "1" },
    body: JSON.stringify(chat([user])),
  });
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("ok");
  const last = s.requests[s.requests.length - 1];
  expect(last.method).toBe("POST");
  expect(last.path).toBe("/v1/chat/completions");
  expect(last.headers.authorization).toBe("Bearer abc");
  expect(last.headers["x-probe"]).toBe("1");
});

test("harness fails verify after a request to the wrong method or path", async () => {
  const h = await harness([{ text: "ok" }]);
  await (await post(h.server.url, chat([user]))).text();
  await expect(h.verify()).resolves.not.toThrow();
  await (await fetch(`${origin(h.server.url)}/nope`, { method: "PUT", body: "{}" })).text();
  await expect(h.verify()).rejects.toThrow();
});

test("harness cleanup rejects when a run is still in flight", async () => {
  const h = await harness();
  const pending = h.run(["-c", "exec sleep 31"], { bin: "/bin/sh", timeoutMs: 60000 });
  await new Promise((r) => setTimeout(r, 300));
  await expect(h.cleanup()).rejects.toThrow();
  await pending;
});

test("harness cleanup scans the output of a run still in flight for the canary", async () => {
  const h = await harness();
  const pending = h.run(["-c", 'echo "$MIZERO_API_KEY"; exec sleep 31'], { bin: "/bin/sh", timeoutMs: 60000 });
  await new Promise((r) => setTimeout(r, 400));
  await expect(h.cleanup()).rejects.toThrow(/canary/);
  await pending;
});

test("harness run returns a handle with pid and kill that is awaitable for the Run", async () => {
  const h = await harness();
  const handle = h.run(["-c", 'trap "exit 130" INT; echo ready; while :; do sleep 0.1; done'], { bin: "/bin/sh", timeoutMs: 10000 });
  expect(Number.isInteger(handle.pid)).toBe(true);
  expect(handle.pid).toBeGreaterThan(1);
  await new Promise((r) => setTimeout(r, 400));
  handle.kill("SIGINT");
  const r = await handle;
  expect(r.status).toBe(130);
  expect(r.stdout).toContain("ready");
  expect(r.timedOut).toBe(false);
  await expect(h.verify()).resolves.not.toThrow();
});

test("harness config holds the canary as apiKey and the scan skips only home/.mizero/config.json", async () => {
  const h = await harness();
  const cfg = JSON.parse(readFileSync(join(h.home, ".mizero", "config.json"), "utf8"));
  expect(cfg).toEqual({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false });
  await expect(h.verify()).resolves.not.toThrow();
});

test.each([
  ["home/.mizero/other.json", ["home", ".mizero", "other.json"]],
  ["home/config.json", ["home", "config.json"]],
  ["home/.mizero/sessions/config.json", ["home", ".mizero", "sessions", "config.json"]],
  ["work/config.json", ["work", "config.json"]],
  ["work/.mizero/config.json", ["work", ".mizero", "config.json"]],
])("harness fails on the canary copied to %s", async (_n, parts) => {
  const h = await harness();
  const dest = join(h.root, ...parts);
  mkdirSync(join(dest, ".."), { recursive: true });
  writeFileSync(dest, h.canary);
  await expect(h.verify()).rejects.toThrow(/canary/);
});

test("server with close:true and split:[] closes before [DONE]", async () => {
  const s = await serve([{ text: "abcdefghij", close: true, split: [] }]);
  let got = "";
  try {
    const res = await post(s.url, chat([user]));
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += dec.decode(value, { stream: true });
    }
  } catch {}
  expect(got).not.toContain("[DONE]");
});
