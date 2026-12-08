import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const answer = "Output checked.";
const suffix = /\[exit 0, \d+(\.\d+)?s\]$/;
const markerRe = /\[(\d+) bytes truncated; full output: ([^\]]+)\]/;
const bytes = (n: number, c: string) => `head -c ${n} /dev/zero | tr '\\0' ${c}`;
const call = (id: string, command: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Print some test output" }) });
const count = (s: string, c: string) => s.split(c).length - 1;

async function go(commands: string[]) {
  const h = await createHarness([{ toolCalls: commands.map((c, i) => call(`call_${i + 1}`, c)) }, { text: answer }]);
  harnesses.push(h);
  const r = await h.run(["-p", "print output"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim() === answer).toBe(true);
  expect(h.server.requests).toHaveLength(2);
  const msgs = JSON.parse(h.server.requests[1].body).messages;
  const results = commands.map((_, i) => String(msgs.find((m: any) => m.role === "tool" && m.tool_call_id === `call_${i + 1}`)?.content));
  const sessions = readdirSync(join(h.home, ".mizero", "sessions"));
  expect(sessions).toHaveLength(1);
  return { h, results, outputs: join(h.home, ".mizero", "sessions", sessions[0], "outputs") };
}

function marked(content: string, outputs: string) {
  const m = content.match(markerRe);
  expect(m === null).toBe(false);
  const path = m![2];
  expect(path).toMatch(/\/t\d{3}_c\d+\.txt$/);
  const name = path.split("/").pop()!;
  expect(realpathSync(path) === realpathSync(join(outputs, name))).toBe(true);
  return { n: Number(m![1]), path, name, rest: content.replace(m![0], "") };
}

test("path 2: exactly 30,000 bytes gives no marker and the whole output", async () => {
  const { results } = await go([bytes(30000, "a")]);
  const c = results[0];
  expect(markerRe.test(c)).toBe(false);
  expect(c.includes("truncated")).toBe(false);
  expect(c.includes("a".repeat(30000))).toBe(true);
  expect(count(c, "a")).toBe(30000);
  expect(suffix.test(c)).toBe(true);
}, 20000);

test.each([
  [30001, 1],
  [100000, 70000],
])("path 2: %i bytes gives head, [%i bytes truncated; full output: <path>], tail, and the full file", async (size, n) => {
  const { results, outputs } = await go([bytes(size, "a")]);
  const c = results[0];
  const m = marked(c, outputs);
  expect(m.n).toBe(n);
  expect(c.startsWith("a")).toBe(true);
  expect(c.indexOf("a") < c.indexOf("[" + n + " bytes truncated")).toBe(true);
  expect(/a\s*\[\d+ bytes truncated[^\]]*\]\s*a/.test(c)).toBe(true);
  expect(count(m.rest, "a")).toBe(size - n);
  expect(suffix.test(c)).toBe(true);
  expect(statSync(m.path).size).toBe(size);
  const full = readFileSync(m.path, "utf8");
  expect(count(full, "a")).toBe(size);
}, 20000);

test("break-it: two calls in one step write tNNN_c1.txt and tNNN_c2.txt, each with its own output", async () => {
  const { results, outputs } = await go([bytes(40000, "b"), bytes(50000, "c")]);
  const one = marked(results[0], outputs);
  const two = marked(results[1], outputs);
  expect(one.name).toMatch(/^t\d{3}_c1\.txt$/);
  expect(two.name).toMatch(/^t\d{3}_c2\.txt$/);
  expect(one.name.slice(0, 4)).toBe(two.name.slice(0, 4));
  expect(one.n).toBe(10000);
  expect(two.n).toBe(20000);
  expect(statSync(one.path).size).toBe(40000);
  expect(statSync(two.path).size).toBe(50000);
  expect(count(readFileSync(one.path, "utf8"), "b")).toBe(40000);
  expect(count(readFileSync(two.path, "utf8"), "c")).toBe(50000);
  expect(suffix.test(results[0]) && suffix.test(results[1])).toBe(true);
}, 20000);

test("break-it: non-UTF-8 bytes give a result ending [exit 0, Xs] and the run finishes", async () => {
  const { results } = await go(["printf '\\xff\\xfe\\x80'"]);
  expect(suffix.test(results[0])).toBe(true);
}, 20000);

test("break-it: a single 100,000-byte line without a newline gives a result ending [exit 0, Xs] and the run finishes", async () => {
  const { results } = await go([bytes(100000, "z")]);
  expect(suffix.test(results[0])).toBe(true);
  expect(markerRe.test(results[0])).toBe(true);
}, 20000);
