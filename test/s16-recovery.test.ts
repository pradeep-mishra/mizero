import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

type Wire = { role?: string; content?: unknown };
const answer = "Recovered fine.";
const empty: Step = { text: "" };
const rejected = (status: number): Step => ({ status, body: '{"error":{"message":"invalid message"}}' });
const echo: Step = { toolCalls: [{ id: "call_e", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Print a short greeting" }) }] };
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");
const lines = (s: string) => s.split("\n").filter((l) => l.trim() !== "");
const rejectedNote = (status: number) => `[harness] the provider rejected the request (HTTP ${status}); transcript.json was restored from transcript.last_good.json`;
const cutOffNote = "[harness] Your reply was cut off at the output limit. Continue exactly where it stopped.";

async function start(script: Step[], args = ["-p", "go"]) {
  const h = await createHarness(script);
  harnesses.push(h);
  const r = await h.run(args, { timeoutMs: 30000 });
  const root = join(h.home, ".mizero", "sessions");
  const id = existsSync(root) ? readdirSync(root)[0] : undefined;
  const file = id ? join(root, id, "journal.jsonl") : "";
  const journal = existsSync(file) ? lines(readFileSync(file, "utf8")).map((l) => JSON.parse(l)) : [];
  const wire = (i: number): Wire[] => (JSON.parse(h.server.requests[i]?.body ?? "{}").messages ?? []).filter((m: Wire) => m?.role !== "system");
  return { h, r, journal, wire, invariant: h.server.requests.some((q) => q.invariant) };
}

test.each([400, 422])("a %i after a good model call restores the last good messages plus the note and retries once", async (status) => {
  const x = await start([echo, rejected(status), { text: answer }]);
  expect(x.r.status).toBe(0);
  expect(x.r.stdout.trim()).toBe(answer);
  expect(x.h.server.requests).toHaveLength(3);
  const third = x.wire(2);
  expect(third.map((m) => m.role)).toEqual(["user", "user"]);
  expect(text(third[0].content)).toBe("go");
  expect(text(third[1].content)).toBe(rejectedNote(status));
  const types = x.journal.map((e) => e.type);
  expect(lines(x.r.stderr)).toContain("the provider rejected the request; restored the last good transcript");
  expect(x.journal.find((e) => e.type === "revert")).toMatchObject({ reason: "rejected_input" });
  expect(types.indexOf("error")).toBeLessThan(types.indexOf("revert"));
  expect(x.invariant).toBe(false);
}, 40000);

test("a second rejection in the same call stops with the rejected-request text", async () => {
  const x = await start([echo, rejected(400), rejected(400)]);
  expect(x.r.status).toBe(1);
  expect(x.h.server.requests).toHaveLength(3);
  expect(lines(x.r.stderr).filter((l) => l.startsWith("error: "))).toEqual(["error: the provider rejected the request (HTTP 400); check model and baseURL in ~/.mizero/config.json"]);
  expect(x.journal.filter((e) => e.type === "revert")).toHaveLength(1);
  expect(x.invariant).toBe(false);
}, 40000);

test("a rejection on the very first request has nothing to restore and stops at once", async () => {
  const x = await start([rejected(400)]);
  expect(x.r.status).toBe(1);
  expect(x.h.server.requests).toHaveLength(1);
  expect(x.journal.filter((e) => e.type === "revert")).toHaveLength(0);
}, 40000);

test("an empty reply is retried with no wait up to 4 tries, then exit 1 with the empty-reply text", async () => {
  const x = await start([empty, empty, empty, empty]);
  expect(x.r.status).toBe(1);
  expect(x.h.server.requests).toHaveLength(4);
  const times = x.h.server.requests.map((q) => q.time);
  expect(times[3] - times[0]).toBeLessThan(2500);
  expect(lines(x.r.stderr).filter((l) => l.startsWith("error: "))).toEqual(["error: the model returned an empty reply 4 times; try again, or check model in ~/.mizero/config.json"]);
  expect(x.journal.filter((e) => e.type === "retry").map((e) => e.kind)).toEqual(["empty", "empty", "empty"]);
}, 40000);

test("three empty replies then a good one finishes", async () => {
  const x = await start([empty, empty, empty, { text: answer }]);
  expect(x.r.status).toBe(0);
  expect(x.r.stdout.trim()).toBe(answer);
  expect(x.h.server.requests).toHaveLength(4);
}, 40000);

test("a length finish adds the cut-off note and continues from the partial reply", async () => {
  const x = await start([{ text: "Part one, ", finishReason: "length" }, { text: "part two." }]);
  expect(x.r.status).toBe(0);
  expect(x.r.stdout.trim()).toBe("Part one, part two.");
  expect(x.h.server.requests).toHaveLength(2);
  const second = x.wire(1);
  const at = second.findIndex((m) => m.role === "assistant" && text(m.content) === "Part one, ");
  expect(at).toBeGreaterThanOrEqual(0);
  expect(text(second[at + 1].content)).toBe(cutOffNote);
  expect(x.journal.some((e) => e.type === "error" || e.type === "retry")).toBe(false);
  expect(x.invariant).toBe(false);
}, 40000);
