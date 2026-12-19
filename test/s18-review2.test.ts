import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness, leftover } from "./harness";
import { drive } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base = join(repo, ".ril", "evidence", "S18", process.env.EVIDENCE_VERSION ?? "local", "round2");
const rustBin = process.env.MIZERO_BIN!;
const tsBin = process.env.MIZERO_TS_BIN || join(repo, "bin", "mizero");
const term = (bin: string, extra: string[] = []) => ({ bin: "env", args: ["TERM=xterm-256color", bin, ...extra] });
const ready = { until: "❯ ", after: 400 };

const hs: H[] = [];
const make = async (script: Step[]) => {
  const h = await createHarness(script);
  hs.push(h);
  return h;
};
const sessionDir = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  const first = existsSync(root) ? readdirSync(root).sort()[0] : undefined;
  return first ? join(root, first) : undefined;
};
const journalTypes = (h: H) => {
  const dir = sessionDir(h);
  const file = dir ? join(dir, "journal.jsonl") : "";
  return file && existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line) => {
          try {
            return [JSON.parse(line).type as string];
          } catch {
            return [];
          }
        })
    : [];
};
const outputFiles = (h: H) => {
  const dir = sessionDir(h);
  return dir && existsSync(join(dir, "outputs")) ? readdirSync(join(dir, "outputs")) : [];
};
const stop = (marker: string) => spawnSync("pkill", ["-f", marker]);

afterAll(async () => {
  const problems: unknown[] = [];
  for (const [i, h] of hs.entries()) {
    const out = join(base, String(i));
    const dir = sessionDir(h);
    if (dir) {
      mkdirSync(out, { recursive: true });
      for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    }
    stop(h.marker);
    await h.cleanup(out).catch((e) => problems.push(String(e)));
  }
  if (problems.length) throw new Error(problems.join("; "));
}, 180000);

const floods: Record<string, string> = {
  "an opening-bracket flood": "[".repeat(4000),
  "a less-than flood": "<".repeat(4000),
};

const timed = async (bin: string, flood: string) => {
  const text = `${flood}\n\nENDMARK`;
  const deltas = Array.from({ length: Math.ceil(text.length / 4) }, (_, i) => text.slice(i * 4, i * 4 + 4));
  const h = await make([{ text: deltas }]);
  const r = await drive(h, { ...term(bin), cols: 100, rows: 30, timeoutMs: 170000, steps: [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "ENDMARK" }, { after: 500, send: "/exit" }, { after: 300, send: "\r" }] });
  const events = readFileSync(join(sessionDir(h)!, "journal.jsonl"), "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  const start = events.find((e) => e.type === "request");
  const end = events.find((e) => e.type === "end");
  return { exit: r.exit, ms: start && end ? Date.parse(end.t) - Date.parse(start.t) : Number.NaN };
};

for (const [name, flood] of Object.entries(floods)) {
  test(`must-fix 1: ${name} of 4,000 characters streamed in 4-character deltas finishes within 3x TS's time plus one second`, async () => {
    const ts = [await timed(tsBin, flood), await timed(tsBin, flood)];
    const rust = [await timed(rustBin, flood), await timed(rustBin, flood)];
    expect([...ts, ...rust].map((x) => x.exit)).toEqual([0, 0, 0, 0]);
    const allowed = 3 * Math.min(...ts.map((x) => x.ms)) + 1000;
    expect(Math.min(...rust.map((x) => x.ms)), `ts ${JSON.stringify(ts)} rust ${JSON.stringify(rust)}`).toBeLessThanOrEqual(allowed);
  }, 600000);
}

const modes: Record<string, { rounds: number; tail: object[]; exit: number; noOutputFile: boolean }> = {
  "y and Ctrl+C in one write": { rounds: 10, tail: [{ send: "y\x03" }, { after: 800 }], exit: 0, noOutputFile: true },
  "y then SIGTERM": { rounds: 5, tail: [{ send: "y" }, { signal: 15 }, { after: 800 }], exit: 143, noOutputFile: false },
  "y then SIGHUP": { rounds: 5, tail: [{ send: "y" }, { signal: 1 }, { after: 800 }], exit: 129, noOutputFile: false },
};

for (const [name, mode] of Object.entries(modes)) {
  test(`must-fix 2: with --confirm, ${name} journals exactly start, request, end${mode.noOutputFile ? ", leaves no output file" : ""} and leaves no process (${mode.rounds} rounds)`, async () => {
    const results: { exit: number; journal: string[]; outputs: number; left: boolean }[] = [];
    for (let round = 0; round < mode.rounds; round++) {
      const step: Step = {};
      const h = await make([step, { text: "done" }]);
      Object.assign(step, { toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: h.marker, description: "wait" }) }] });
      const r = await drive(h, { ...term(rustBin, ["--confirm"]), cols: 80, rows: 20, timeoutMs: 15000, steps: [ready, { send: "go" }, { after: 300, send: "\r" }, { until: "[y/N]", after: 600 }, ...mode.tail] });
      await new Promise((done) => setTimeout(done, 400));
      const left = leftover(h.marker);
      stop(h.marker);
      results.push({ exit: r.exit, journal: journalTypes(h), outputs: outputFiles(h).length, left });
    }
    const bad = results.filter((x) => x.exit !== mode.exit || x.journal.join() !== "start,request,end" || (mode.noOutputFile && x.outputs !== 0) || x.left);
    expect(bad, JSON.stringify(results)).toEqual([]);
  }, 240000);
}
