import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const answer = "Retried fine.";
const prompt = ["-p", "count files here"];
const failure = (status: number, retryAfter?: string): Step => ({
  status,
  headers: retryAfter === undefined ? undefined : { "retry-after": retryAfter },
  body: '{"error":{"message":"server error"}}',
});

async function harness(script: Step[]) {
  const h = await createHarness(script);
  harnesses.push(h);
  return h;
}

const lines = (text: string) => text.split("\n").filter((l) => l.trim() !== "");

function journal(h: { home: string }) {
  const root = join(h.home, ".mizero", "sessions");
  const id = existsSync(root) ? readdirSync(root)[0] : undefined;
  const file = id ? join(root, id, "journal.jsonl") : "";
  return existsSync(file) ? lines(readFileSync(file, "utf8")).map((l) => JSON.parse(l)) : [];
}

test("a 500 then success finishes with one retry line on stderr and one retry journal line", async () => {
  const h = await harness([failure(500, "1"), { text: answer }]);
  const r = await h.run(prompt, { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(h.server.requests).toHaveLength(2);
  expect(lines(r.stderr).filter((l) => /^retry 1 in (<1|\d+)s/.test(l))).toHaveLength(1);
  const retries = journal(h).filter((e) => e.type === "retry");
  expect(retries).toHaveLength(1);
  expect(retries[0]).toMatchObject({ kind: "retryable", attempt: 1, waitMs: 1000 });
}, 20000);

test("five 500s make exactly 5 requests and exit 1 with the after-5-tries text", async () => {
  const h = await harness(Array.from({ length: 5 }, () => failure(500, "0")));
  const r = await h.run(prompt, { timeoutMs: 15000 });
  expect(r.timedOut).toBe(false);
  expect(r.status).toBe(1);
  expect(h.server.requests).toHaveLength(5);
  const errors = lines(r.stderr).filter((l) => l.startsWith("error: "));
  expect(errors).toEqual(["error: HTTP 500 after 5 tries; try again later, or check baseURL in ~/.mizero/config.json or MIZERO_BASE_URL"]);
  expect(journal(h).filter((e) => e.type === "retry")).toHaveLength(4);
}, 20000);

test("retry-after 2 is waited before the next request", async () => {
  const h = await harness([failure(500, "2"), { text: answer }]);
  const r = await h.run(prompt, { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  const t = h.server.requests.map((q) => q.time);
  expect(t[1] - t[0]).toBeGreaterThanOrEqual(1950);
  expect(t[1] - t[0]).toBeLessThan(6000);
  expect(journal(h).find((e) => e.type === "retry")).toMatchObject({ waitMs: 2000 });
}, 20000);

test("a 429 is retried and finishes", async () => {
  const h = await harness([failure(429, "0"), { text: answer }]);
  const r = await h.run(prompt, { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(h.server.requests).toHaveLength(2);
}, 20000);

test.each([401, 403])("a %i stops at once with one request and the refused-key text", async (status) => {
  const h = await harness([{ status, body: '{"error":{"message":"nope"}}' }]);
  const r = await h.run(prompt, { timeoutMs: 15000 });
  expect(r.status).toBe(1);
  expect(h.server.requests).toHaveLength(1);
  expect(lines(r.stderr)).toEqual([`error: the provider refused the API key (HTTP ${status}); set MIZERO_API_KEY or apiKey in ~/.mizero/config.json`]);
  expect(journal(h).filter((e) => e.type === "retry")).toHaveLength(0);
}, 20000);

test("an unclassified 418 is fatal with the rejected-request text and one request", async () => {
  const h = await harness([{ status: 418, body: '{"error":{"message":"teapot"}}' }]);
  const r = await h.run(prompt, { timeoutMs: 15000 });
  expect(r.status).toBe(1);
  expect(h.server.requests).toHaveLength(1);
  expect(lines(r.stderr)).toEqual(["error: the provider rejected the request (HTTP 418); check model and baseURL in ~/.mizero/config.json"]);
}, 20000);

test("--json shows retry events with status and then an error event", async () => {
  const h = await harness(Array.from({ length: 5 }, () => failure(503, "0")));
  const r = await h.run([...prompt, "--json"], { timeoutMs: 15000 });
  expect(r.status).not.toBe(0);
  const events = lines(r.stdout).map((l) => JSON.parse(l));
  const retries = events.filter((e) => e.type === "retry");
  expect(retries).toHaveLength(4);
  for (const [i, e] of retries.entries()) expect(e).toMatchObject({ kind: "retryable", attempt: i + 1, status: 503 });
  const last = events.filter((e) => e.type === "error");
  expect(last).toHaveLength(1);
  expect(last[0].message).toContain("after 5 tries");
}, 20000);

test.each([[[1]], [[3, 7, 2]], [[1, 1, 1, 50]]])("an event stream cut at repeating steps of %j finishes with the same reply", async (sizes) => {
  let at = 0;
  const split = Array.from({ length: 150 }, (_, i) => (at += sizes[i % sizes.length]));
  const h = await harness([{ text: answer, split }]);
  const r = await h.run(prompt, { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(h.server.requests).toHaveLength(1);
}, 20000);
