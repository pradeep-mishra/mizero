import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness, leftover } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base = join(repo, ".ril", "evidence", "S18", process.env.EVIDENCE_VERSION ?? "local", "round1");
const rustBin = process.env.MIZERO_BIN!;
const tsBin = process.env.MIZERO_TS_BIN!;
const term = (bin: string, extra: string[] = []) => ({ bin: "env", args: ["TERM=xterm-256color", bin, ...extra] });
const ready = { until: "❯ ", after: 400 };
const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

const hs: H[] = [];
const make = async (script: Step[]) => {
  const h = await createHarness(script);
  hs.push(h);
  return h;
};

const sessionFiles = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).sort().map((id) => join(root, id)) : [];
};
const journal = (h: H) => {
  const dir = sessionFiles(h)[0];
  const file = dir ? join(dir, "journal.jsonl") : "";
  return file && existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line) => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        })
    : [];
};
const stop = (marker: string) => spawnSync("pkill", ["-f", marker]);

afterAll(async () => {
  const problems: unknown[] = [];
  for (const [i, h] of hs.entries()) {
    const out = join(base, String(i));
    const dir = sessionFiles(h)[0];
    if (dir) {
      mkdirSync(out, { recursive: true });
      for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    }
    stop(h.marker);
    await h.cleanup(out).catch((e) => problems.push(String(e)));
  }
  if (problems.length) throw new Error(problems.join("; "));
}, 120000);

const longLines: Record<string, string> = {
  "a bracketed list": `[${Array.from({ length: 4000 }, (_, i) => i).join(", ")}]`,
  "an open html tag": `<a b ${"b ".repeat(7000)}`,
  "a very long address": `https://${"a.".repeat(6000)}com`,
};
const longRuns: Record<string, { h: H; r: D }> = {};

const bytesOf = (r: D, mark?: number) => Buffer.from(r.stdout).subarray(0, mark === undefined ? undefined : r.marks[mark]).toString();

beforeAll(async () => {
  for (const [name, line] of Object.entries(longLines)) {
    const h = await make([{ text: `Here is the line:\n\n${line}\n\nDone.` }]);
    const r = await drive(h, { ...term(rustBin), cols: 100, rows: 30, timeoutMs: 40000, steps: [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "Done.", after: 1500 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }] });
    longRuns[name] = { h, r };
  }
}, 240000);

for (const name of Object.keys(longLines)) {
  test(`must-fix 1: a reply holding ${name} on one line renders, exits 0, restores the terminal and journals end`, () => {
    const { h, r } = longRuns[name]!;
    expect([r.exit, r.icanon, r.echo]).toEqual([0, true, true]);
    const lines = screen(bytesOf(r), 100, 30).lines;
    expect(lines.some((l) => l.includes("Here is the line:"))).toBe(true);
    expect(lines.some((l) => l.includes("Done."))).toBe(true);
    expect(journal(h).at(-1)).toMatchObject({ type: "end", reason: "done" });
  });
}

const words = ["the", "model", "writes", "a", "long", "paragraph", "with", "**bold**", "and", "`code`", "plus", "some", "words,", "then", "more."];
const paragraph = (() => {
  let text = "";
  for (let i = 0; text.length < 4000; i++) text += `${words[i % words.length]} `;
  return `${text}ENDMARK`;
})();
const deltas = Array.from({ length: Math.ceil(paragraph.length / 4) }, (_, i) => paragraph.slice(i * 4, i * 4 + 4));

const timed = async (bin: string) => {
  const h = await make([{ text: deltas }]);
  const r = await drive(h, { ...term(bin), cols: 100, rows: 30, timeoutMs: 170000, steps: [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "ENDMARK" }, { after: 500, send: "/exit" }, { after: 300, send: "\r" }] });
  const rows = journal(h);
  const start = rows.find((e) => e.type === "request");
  const end = rows.find((e) => e.type === "end");
  return { exit: r.exit, ms: start && end ? Date.parse(end.t) - Date.parse(start.t) : Number.NaN };
};

test("must-fix 2: a 4,000-character paragraph streamed in 4-character deltas finishes within 3x TS's time plus one second", async () => {
  const ts = [await timed(tsBin), await timed(tsBin)];
  const rust = [await timed(rustBin), await timed(rustBin)];
  expect([...ts, ...rust].map((x) => x.exit)).toEqual([0, 0, 0, 0]);
  const slowestAllowed = 3 * Math.min(...ts.map((x) => x.ms)) + 1000;
  expect(Math.min(...rust.map((x) => x.ms)), `ts ${JSON.stringify(ts)} rust ${JSON.stringify(rust)}`).toBeLessThanOrEqual(slowestAllowed);
}, 600000);

test("must-fix 3: while 'running' shows, the status row holds the live tokens, context and cwd as in TS", async () => {
  const h = await make([
    { toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: "cd / && sleep 2", description: "wait" }) }], usage: { prompt_tokens: 48200, completion_tokens: 40 } },
    { text: "done", usage: { prompt_tokens: 50000, completion_tokens: 7 } },
  ]);
  const r = await drive(h, { ...term(rustBin), cols: 100, rows: 20, timeoutMs: 25000, steps: [ready, { send: "go" }, { after: 300, send: "\r" }, { until: "running", after: 800 }, { until: "done", after: 800 }, { send: "\x03" }, { after: 500 }] });
  const all = bytesOf(r);
  const seen: string[] = [];
  for (let at = all.indexOf("\x1b[?2026l"); at >= 0; at = all.indexOf("\x1b[?2026l", at + 8)) {
    const lines = screen(all.slice(0, at + 8), 100, 20).lines;
    const row = lines.filter((l) => /\/400k|running/.test(l)).join(" | ").replace(new RegExp(`[${spinner}]`, "gu"), "*");
    if (seen.at(-1) !== row) seen.push(row);
  }
  const running = seen.filter((row) => row.includes("running cd / && sleep 2"));
  expect(running.length, JSON.stringify(seen)).toBeGreaterThan(0);
  expect(running.every((row) => /esc to stop · 48\.2k\/400k · \S+ · in 48\.2k out 40$/.test(row)), JSON.stringify(running)).toBe(true);
  expect(seen.some((row) => /esc to stop · 48\.2k\/400k · \S+ · in 48\.2k out 40 · \/$/.test(row)), JSON.stringify(seen)).toBe(true);
  expect(seen.some((row) => /esc to stop · 50k\/400k · \S+ · in 98\.2k out 47 · \/$/.test(row)), JSON.stringify(seen)).toBe(true);
}, 90000);

const confirmed = async (extra: (h: H) => Promise<void> | void, send: string, until: string[]) => {
  const step: Step = {};
  const h = await make([step, { text: "done zz" }]);
  Object.assign(step, { toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: h.marker, description: "wait" }) }] });
  await extra(h);
  const r = await drive(h, { ...term(rustBin, ["--confirm"]), cols: 80, rows: 20, timeoutMs: 15000, steps: [ready, { send: "go" }, { after: 300, send: "\r" }, { until: "[y/N]", after: 600 }, { send }, ...until.map((after) => ({ after: Number(after) }))] });
  return { h, r };
};

test("must-fix 4: with --confirm, 'y' and Ctrl+C in one write leave no process, ten times over", async () => {
  const results: { exit: number; left: boolean; end: boolean }[] = [];
  for (let round = 0; round < 10; round++) {
    const { h, r } = await confirmed(() => undefined, "y\x03", ["800"]);
    await new Promise((done) => setTimeout(done, 300));
    const left = leftover(h.marker);
    stop(h.marker);
    results.push({ exit: r.exit, left, end: journal(h).some((e) => e.type === "end") });
  }
  expect(results.filter((x) => x.left || x.exit !== 0 || !x.end), JSON.stringify(results)).toEqual([]);
}, 240000);

test("must-fix 5: the first 'running' frames after 'y' continue from the last spinner frame drawn before the ask, as in TS", async () => {
  const frames = [...spinner];
  const rounds: { before: string; glyphs: string[]; delayMs: number }[] = [];
  for (let round = 0; round < 3; round++) {
    const h = await make([{ delayMs: 300, toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: "sleep 1", description: "w" }) }] }, { text: "done zz" }]);
    const steps = [ready, { send: "go" }, { after: 300, send: "\r" }, { until: "[y/N]", after: 500 }, { after: 2000 + 240 * round }, { send: "y" }, { until: "running", after: 100 }, { until: "done zz", after: 500 }, { send: "\x03" }];
    const r = await drive(h, { ...term(rustBin, ["--confirm"]), cols: 80, rows: 20, timeoutMs: 20000, steps });
    const text = bytesOf(r);
    const ask = text.indexOf("[y/N]");
    const before = [...text.slice(0, ask)].filter((c) => frames.includes(c)).pop() ?? "";
    const found = [...text.matchAll(new RegExp(`([${spinner}]) running`, "gu"))].slice(0, 3);
    const offset = Buffer.byteLength(text.slice(0, found[0]!.index));
    const arrived = r.chunks.find((chunk) => chunk[0]! > offset)![1]!;
    rounds.push({ before, glyphs: found.map((m) => m[1]!), delayMs: (arrived - r.markTimes[steps.findIndex((step) => step.send === "y")]!) * 1000 });
  }
  for (const { before, glyphs, delayMs } of rounds) {
    const start = frames.indexOf(glyphs[0]!);
    expect(before, JSON.stringify(rounds)).not.toBe("");
    expect(glyphs, JSON.stringify(rounds)).toEqual([0, 1, 2].map((i) => frames[(start + i) % frames.length]));
    expect((start - frames.indexOf(before) + frames.length) % frames.length, JSON.stringify(rounds)).toBeLessThanOrEqual(Math.floor(delayMs / 80) + 1);
  }
}, 120000);
