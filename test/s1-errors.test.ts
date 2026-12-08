import { chmodSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const answer = "There are 3 files here.";
const fail500: Step = { status: 500, headers: { "retry-after": "1" }, body: '{"error":{"message":"server error"}}' };

async function harness(script: Step[]) {
  const h = await createHarness(script);
  harnesses.push(h);
  return h;
}

const fail500now: Step = { ...fail500, headers: { "retry-after": "0" } };

function noKeyBin(h: { home: string; root: string; server: { url: string } }) {
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url }));
  const bin = join(h.root, "no-key.sh");
  writeFileSync(bin, `#!/bin/sh\nunset MIZERO_API_KEY\nexec '${process.env.MIZERO_BIN}' "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

const lines = (s: string) => s.split("\n").filter((l) => l.trim() !== "");

function plain(r: { stdout: string; stderr: string }, canary: string) {
  const all = r.stdout + r.stderr;
  for (const w of ["retryable", "overflow", "rejected_input", "fatal"]) expect(all).not.toContain(w);
  expect(all).not.toContain("    at ");
  expect(all).not.toContain(canary);
}

function oneErrorLine(r: { stdout: string; stderr: string }, canary: string) {
  plain(r, canary);
  const err = lines(r.stderr);
  expect(err.filter((l) => l.startsWith("error: "))).toHaveLength(1);
  expect(err.at(-1)!.startsWith("error: ")).toBe(true);
  return err.at(-1)!;
}

function onlyErrorLine(r: { stdout: string; stderr: string }, canary: string) {
  const line = oneErrorLine(r, canary);
  expect(lines(r.stderr)).toHaveLength(1);
  return line;
}

const closedPort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

test("path 3: 500 twice with retry-after then success finishes and honours the wait", async () => {
  const h = await harness([fail500, fail500, { text: answer }]);
  const r = await h.run(["-p", "count files here"], { timeoutMs: 10000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(h.server.requests).toHaveLength(3);
  const t = h.server.requests.map((q) => q.time);
  expect(t[1] - t[0]).toBeGreaterThanOrEqual(1000);
  expect(t[2] - t[1]).toBeGreaterThanOrEqual(1000);
  plain(r, h.canary);
}, 20000);

test("path 4: always 500 makes exactly 5 requests, one plain line, exit 1", async () => {
  const h = await harness(Array.from({ length: 5 }, () => ({ ...fail500 })));
  const r = await h.run(["-p", "count files here"], { timeoutMs: 10000 });
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(1);
  expect(h.server.requests).toHaveLength(5);
  oneErrorLine(r, h.canary);
}, 20000);

test("path 5: 401 exits 1 with one plain line naming the key, no stack, no canary", async () => {
  const h = await harness([{ status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}' }]);
  const r = await h.run(["-p", "count files here"], { timeoutMs: 10000 });
  expect(r.status).toBe(1);
  const line = onlyErrorLine(r, h.canary);
  expect(line).toMatch(/MIZERO_API_KEY|apiKey/);
  expect(h.server.requests).toHaveLength(1);
}, 20000);

test("path 6: no key makes no request, prints the missing-key line, exit 1", async () => {
  const h = await harness([]);
  const r = await h.run(["-p", "count files here"], { bin: noKeyBin(h), timeoutMs: 10000 });
  expect(r.status).toBe(1);
  const line = onlyErrorLine(r, h.canary);
  expect(line).toContain("~/.mizero/config.json");
  expect(line).toContain("MIZERO_API_KEY");
  expect(h.server.requests).toHaveLength(0);
}, 20000);

test("break-it: nothing listening retries then one plain line, exit 1", async () => {
  const h = await harness([]);
  const port = await closedPort();
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: h.canary }));
  const started = Date.now();
  const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(1);
  expect(Date.now() - started).toBeGreaterThanOrEqual(5000);
  oneErrorLine(r, h.canary);
}, 25000);

test("break-it: socket closed mid-stream retries per policy then one plain line, exit 1", async () => {
  const h = await harness(Array.from({ length: 5 }, () => ({ text: answer, close: true })));
  const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(1);
  expect(h.server.requests).toHaveLength(5);
  oneErrorLine(r, h.canary);
}, 25000);

test.each(["3600", "abc"])("break-it: retry-after %s falls back to backoff and finishes", async (v) => {
  const h = await harness([{ ...fail500, headers: { "retry-after": v } }, { text: answer }]);
  const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(h.server.requests).toHaveLength(2);
  plain(r, h.canary);
}, 25000);

test("break-it: a stream with no [DONE] finishes", async () => {
  const h = await harness([{ text: answer, noDone: true }]);
  const r = await h.run(["-p", "count files here"], { timeoutMs: 10000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
}, 20000);

test("break-it: one-byte chunks finish", async () => {
  const h = await harness([{ text: answer, split: Array.from({ length: 250 }, (_, i) => i + 1) }]);
  const r = await h.run(["-p", "count files here"], { timeoutMs: 10000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
}, 20000);

test.each([
  ["empty", ""],
  ["100 KB", "count the files here please. ".repeat(3500)],
])("break-it: a %s prompt ends in a plain line or a normal run, no crash", async (_n, prompt) => {
  const h = await harness([{ text: answer }]);
  const r = await h.run(["-p", prompt], { timeoutMs: 10000 });
  expect(r.timedOut).toBe(false);
  expect(r.signal).toBe(null);
  if (r.status === 0) {
    expect(r.stdout.trim()).toBe(answer);
    expect(h.server.requests[0].body).toContain(JSON.stringify(prompt).slice(1, 200));
  } else {
    expect(r.status).toBe(1);
    onlyErrorLine(r, h.canary);
    expect(h.server.requests).toHaveLength(0);
  }
  plain(r, h.canary);
}, 20000);

test("break-it: the same run twice in the same work/ gives the same result", async () => {
  const h = await harness([{ text: answer }, { text: answer }]);
  const a = await h.run(["-p", "count files here"], { timeoutMs: 10000 });
  const b = await h.run(["-p", "count files here"], { timeoutMs: 10000 });
  expect(a.status).toBe(0);
  expect(b.status).toBe(0);
  expect(a.stdout.trim()).toBe(answer);
  expect(b.stdout).toBe(a.stdout);
  expect(h.server.requests).toHaveLength(2);
}, 30000);

test("break-it: two runs at once with separate HOME do not interfere", async () => {
  const one = await harness([{ text: "first answer", delayMs: 500 }]);
  const two = await harness([{ text: "second answer", delayMs: 500 }]);
  const [a, b] = await Promise.all([
    one.run(["-p", "count files here"], { timeoutMs: 10000 }),
    two.run(["-p", "count files here"], { timeoutMs: 10000 }),
  ]);
  expect(a.status).toBe(0);
  expect(b.status).toBe(0);
  expect(a.stdout.trim()).toBe("first answer");
  expect(b.stdout.trim()).toBe("second answer");
  expect(one.server.requests).toHaveLength(1);
  expect(two.server.requests).toHaveLength(1);
}, 20000);

test("break-it: --json failure gives an error event, non-zero exit, valid lines only", async () => {
  const h = await harness([{ status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}' }]);
  const r = await h.run(["-p", "count files here", "--json"], { timeoutMs: 10000 });
  expect(r.status).not.toBe(0);
  expect(r.status).not.toBe(null);
  const events = lines(r.stdout).map((l) => JSON.parse(l));
  expect(events.some((e) => e.type === "error")).toBe(true);
  expect(r.stdout + r.stderr).not.toContain("    at ");
}, 20000);

test("retry-after 0 never prints a wait of 0s", async () => {
  const h = await harness(Array.from({ length: 5 }, () => ({ ...fail500now })));
  const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(1);
  expect(r.stderr).not.toMatch(/\bin 0s\b/);
  oneErrorLine(r, h.canary);
}, 25000);

test("path 6: no key leaves no session folder", async () => {
  const h = await harness([]);
  const r = await h.run(["-p", "count files here"], { bin: noKeyBin(h), timeoutMs: 10000 });
  expect(r.status).toBe(1);
  const dir = join(h.home, ".mizero", "sessions");
  expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
}, 20000);

test("break-it: -p followed by a flag prints one plain line, exit 1, no request", async () => {
  const h = await harness([{ text: answer }]);
  const r = await h.run(["-p", "--json"], { timeoutMs: 10000 });
  expect(r.status).toBe(1);
  expect(r.stdout).toBe("");
  onlyErrorLine(r, h.canary);
  expect(h.server.requests).toHaveLength(0);
}, 20000);

test("path 4: a try count in the give-up line matches the requests made", async () => {
  const h = await harness(Array.from({ length: 5 }, () => ({ ...fail500now })));
  const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
  expect(r.status).toBe(1);
  const line = oneErrorLine(r, h.canary);
  const n = line.match(/(\d+)\s*(tries|attempts|requests)/);
  expect(n).not.toBe(null);
  expect(Number(n![1])).toBe(5);
  expect(h.server.requests).toHaveLength(5);
}, 25000);

test("path 4: a model that reads env and its session file before the provider fails leaks nothing", async () => {
  const command = 'env; ls "$MIZERO_SESSION/meta.json"; cat "$MIZERO_SESSION/transcript.json"';
  const h = await harness([
    { toolCalls: [{ id: "call_env", name: "bash", arguments: JSON.stringify({ command, description: "Show env and session file" }) }] },
    ...Array.from({ length: 5 }, () => ({ ...fail500now })),
  ]);
  const r = await h.run(["-p", "count files here"], { timeoutMs: 20000 });
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(1);
  expect(h.server.requests).toHaveLength(6);
  expect(h.server.requests[1].body).toContain("MIZERO_SESSION");
  oneErrorLine(r, h.canary);
}, 30000);
