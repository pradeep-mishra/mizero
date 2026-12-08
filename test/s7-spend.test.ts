import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { canStart, charge, readTotal, spendOf } from "./real/spend";

const evidence = (name: string) => join(".ril", "evidence", "S7", process.env.EVIDENCE_VERSION ?? "local", "t6-spend", name);
const harnesses: [Awaited<ReturnType<typeof createHarness>>, string][] = [];
const temps: string[] = [];

afterEach(async () => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const [h, name] of harnesses.splice(0)) await h.cleanup(evidence(name));
});

async function journalOf(script: Step[], name: string) {
  const h = await createHarness(script);
  harnesses.push([h, name]);
  const r = await h.run(["-p", "go"], { timeoutMs: 20000 });
  expect(r.status).toBe(0);
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  expect(ids.length).toBe(1);
  return readFileSync(join(root, ids[0], "journal.jsonl"), "utf8");
}

const types = (text: string) => text.split("\n").filter((l) => l).map((l) => JSON.parse(l).type as string);

const tempFile = () => {
  const d = mkdtempSync(join(tmpdir(), "mizero-spend-"));
  temps.push(d);
  return join(d, "spend.json");
};

const shell = (id: string): Step => ({
  toolCalls: [{ id, name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Print a short greeting" }) }],
  usage: { prompt_tokens: 1000, completion_tokens: 10 },
});

test("t6: a 503 and a 429 retried, then an answer: spend is 4.1 USD and the journal holds two retry rows", async () => {
  const text = await journalOf(
    [
      { status: 503, body: '{"error":{"message":"busy"}}' },
      { status: 429, headers: { "retry-after": "0" }, body: '{"error":{"message":"slow down"}}' },
      { text: "Done.", usage: { prompt_tokens: 1000000, completion_tokens: 100000, prompt_tokens_details: { cached_tokens: 500000 } } },
    ],
    "retry",
  );
  expect(types(text).filter((t) => t === "retry").length).toBe(2);
  expect(spendOf(text)).toBeCloseTo(4.1, 9);
}, 60000);

test("t6: two tool-call steps then an answer: spendOf counts all three usage rows", async () => {
  const text = await journalOf([shell("call_a"), shell("call_b"), { text: "Done.", usage: { prompt_tokens: 1000, completion_tokens: 10 } }], "steps");
  expect(types(text).filter((t) => t === "usage").length).toBe(3);
  expect(spendOf(text)).toBeCloseTo(3 * (1000 * 4 + 10 * 20) / 1e6, 9);
}, 60000);

test("t6: a missing spend file reads as total 0", () => {
  const file = tempFile();
  expect(existsSync(file)).toBe(false);
  expect(readTotal(file)).toBe(0);
});

test("t6: charge 4.1 twice leaves {\"total\": 8.2}", () => {
  const file = tempFile();
  charge(file, 4.1);
  charge(file, 4.1);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(Object.keys(saved).join(",")).toBe("total");
  expect(saved.total).toBeCloseTo(8.2, 9);
  expect(readTotal(file)).toBeCloseTo(8.2, 9);
});

test("t6: canStart is true at 14.99 and false at 15", () => {
  expect(canStart(14.99)).toBe(true);
  expect(canStart(15)).toBe(false);
});

test("t6: charge taking the total above 20 throws", () => {
  const file = tempFile();
  charge(file, 19);
  expect(() => charge(file, 1.01)).toThrow();
});

test("t6: a charge above 20 throws and still saves the new total, so canStart is false", () => {
  const file = tempFile();
  charge(file, 14.9);
  expect(() => charge(file, 6)).toThrow();
  expect(readTotal(file)).toBeCloseTo(20.9, 9);
  expect(canStart(readTotal(file))).toBe(false);
});

test("t6: charge NaN throws and leaves the spend file unchanged", () => {
  const file = tempFile();
  charge(file, 4.1);
  const before = readFileSync(file, "utf8");
  expect(() => charge(file, NaN)).toThrow();
  expect(readFileSync(file, "utf8")).toBe(before);
});

test("t6: charge with a negative amount throws and leaves the spend file unchanged", () => {
  const file = tempFile();
  charge(file, 4.1);
  const before = readFileSync(file, "utf8");
  expect(() => charge(file, -1)).toThrow();
  expect(readFileSync(file, "utf8")).toBe(before);
});

test("t6: spendOf skips a half-written last line and sums the good rows", () => {
  const text = '{"type":"usage","input":1000,"output":10}\n{"type":"usage","input":1000,"output":10}\n{"type":"usa';
  expect(spendOf(text)).toBeCloseTo(2 * (1000 * 4 + 10 * 20) / 1e6, 9);
});

test("t6: usage streamed before a mid-stream failure is journaled for that try", async () => {
  const text = await journalOf(
    [
      { text: "Part", usage: { prompt_tokens: 1000000, completion_tokens: 0 }, noDone: true, close: true, split: [1e9] },
      { text: "Done.", usage: { prompt_tokens: 1000, completion_tokens: 10 } },
    ],
    "cut",
  );
  expect(types(text).filter((t) => t === "usage").length).toBe(2);
  expect(spendOf(text)).toBeCloseTo(4 + (1000 * 4 + 10 * 20) / 1e6, 9);
}, 60000);
