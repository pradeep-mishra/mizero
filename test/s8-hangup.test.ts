import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;

const term = { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: 100, rows: 30 };
const harnesses: H[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const harness = async (steps: Step[]) => {
  const h = await createHarness(steps);
  harnesses.push(h);
  return h;
};

const journal = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root)[0] : undefined;
  return dir ? readFileSync(join(root, dir, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};

const goneWithin = async (marker: string, ms: number) => {
  const end = Date.now() + ms;
  while (spawnSync("pgrep", ["-f", marker]).status === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return spawnSync("pgrep", ["-f", marker]).status !== 0;
};

test("idle: mizero exits within 2 s of its terminal closing", async () => {
  const h = await harness([]);
  const r = await drive(h, { ...term, timeoutMs: 15000, steps: [{ until: "❯ " }, { after: 300, hangup: true }] });
  expect(r.marks).toHaveLength(2);
  expect(r.exited).toBe(true);
  expect(r.exitMs).toBeLessThanOrEqual(2000);
}, 30000);

test("mid-turn: mizero exits within 2 s and the journal ends aborted", async () => {
  const parts = ["first line\n", "second line\n", "third line"];
  const h = await harness([{ text: parts, gapMs: 1500 }]);
  const r = await drive(h, {
    ...term,
    timeoutMs: 15000,
    steps: [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "first line" }, { after: 200, hangup: true }],
  });
  expect(r.marks).toHaveLength(4);
  expect(r.exited).toBe(true);
  expect(r.exitMs).toBeLessThanOrEqual(2000);
  const last = journal(h).at(-1);
  expect([last?.type, last?.reason]).toEqual(["end", "aborted"]);
}, 30000);

test("running command: mizero and its sleep are gone within 2 s", async () => {
  const slow: Step = {};
  const h = await harness([slow]);
  slow.toolCalls = [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: h.marker, description: "Wait a while" }) }];
  const r = await drive(h, {
    ...term,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "running sleep" }, { after: 500, hangup: true }],
  });
  expect(r.marks).toHaveLength(4);
  expect(r.exited).toBe(true);
  expect(r.exitMs).toBeLessThanOrEqual(2000);
  expect(await goneWithin(h.marker, 2000 - r.exitMs!)).toBe(true);
}, 40000);

const journalEnds = async (h: H, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const last = journal(h).at(-1);
    if (last?.type === "end") return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  return journal(h).at(-1);
};

test("under a shell (sh -c), idle: the shell and mizero exit within 2 s of the terminal closing and the journal ends aborted", async () => {
  const hs = await Promise.all(Array.from({ length: 4 }, () => harness([])));
  const runs = await Promise.all(
    hs.map((h) => drive(h, { bin: "sh", args: ["-c", `TERM=xterm-256color ${process.env.MIZERO_BIN!}; :`], cols: 100, rows: 30, timeoutMs: 15000, steps: [{ until: "❯ " }, { after: 300, hangup: true }] })),
  );
  for (const [i, r] of runs.entries()) {
    expect([r.exited, r.exitMs! <= 2000], `run ${i}`).toEqual([true, true]);
    const last = await journalEnds(hs[i]!, 2000);
    expect([last?.type, last?.reason], `run ${i}`).toEqual(["end", "aborted"]);
  }
}, 60000);

test("a key sent in the same moment as the terminal closing: mizero exits within 2 s and the journal ends aborted", async () => {
  const hs = await Promise.all(Array.from({ length: 8 }, () => harness([])));
  const runs = await Promise.all(hs.map((h) => drive(h, { ...term, timeoutMs: 15000, steps: [{ until: "❯ " }, { after: 300, send: "a", hangup: true }] })));
  for (const [i, r] of runs.entries()) {
    expect([r.exited, r.exitMs! <= 2000], `run ${i}`).toEqual([true, true]);
    const last = await journalEnds(hs[i]!, 2000);
    expect([last?.type, last?.reason], `run ${i}`).toEqual(["end", "aborted"]);
  }
}, 90000);

test("idle, started directly: the journal ends aborted when the terminal closes", async () => {
  const h = await harness([]);
  const r = await drive(h, { ...term, timeoutMs: 15000, steps: [{ until: "❯ " }, { after: 300, hangup: true }] });
  expect(r.exited).toBe(true);
  const last = await journalEnds(h, 2000);
  expect([last?.type, last?.reason]).toEqual(["end", "aborted"]);
}, 30000);
