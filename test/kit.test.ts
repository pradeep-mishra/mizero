import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";

const servers: { close(): Promise<void> }[] = [];
const harnesses: { cleanup(): Promise<void> }[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const h of harnesses.splice(0)) await h.cleanup();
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
  expect(JSON.stringify(cfg)).not.toContain(h.canary);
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
  await h.cleanup();
  expect(spawnSync("pgrep", ["-f", h.marker]).status).toBe(1);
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
