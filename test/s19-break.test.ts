import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S19", process.env.EVIDENCE_VERSION ?? "local", "t4", "break");
const bin = process.env.MIZERO_BIN!;
const term = { bin: "env", args: ["TERM=xterm-256color", bin], cols: 100, rows: 30 };
const eventBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const long = Array.from({ length: 300 }, (_, i) => `row ${String(i + 1).padStart(3, "0")}\n`).join("");
const longPieces = long.match(/[\s\S]{1,4}/g)!;
const streaming = (): Step => {
  let sum = 0;
  return { text: longPieces, split: longPieces.slice(0, -1).map((p) => (sum += eventBytes(p))), gapMs: 8 };
};
const ready = { until: "❯ ", after: 300 };
const midStream = [{ ...ready, send: "go" }, { after: 300, send: "\r" }, { until: "row 020" }];

const hs: [string, H][] = [];
const runs: Record<string, D> = {};
const journals: Record<string, Record<string, unknown>[]> = {};
const sessionFiles: Record<string, Record<string, string>> = {};
let sleeping: H;
let pipeCode = "";

const journalOf = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root)[0] : undefined;
  return dir ? readFileSync(join(root, dir, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};
const filesOf = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? join(root, readdirSync(root)[0]!) : undefined;
  return Object.fromEntries(["transcript.json", "journal.jsonl"].map((f) => [f, dir && existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : ""]));
};
const withoutTimes = (text: string) => text.replace(/"t":"[^"]*"/g, '"t":""').replace(/"cwd":"[^"]*"/g, '"cwd":""').replace(/"(?:ms|elapsedMs|durationMs)":\d+/g, '"ms":0');

const plan = async (name: string, steps: Step[], spec: object) => {
  const h = await createHarness(steps);
  hs.push([name, h]);
  runs[name] = await drive(h, { ...term, timeoutMs: 30000, ...spec } as Parameters<typeof drive>[1]);
  journals[name] = journalOf(h);
  sessionFiles[name] = filesOf(h);
  return h;
};

const stalled = (): Step => ({ text: ["first words here", " and the LATETAIL"], split: [eventBytes("first words here")], gapMs: 1500 });
const escSteps = (quietMs: number) => [
  { ...ready, send: "go" },
  { after: 300, send: "\r" },
  { until: "first words here" },
  { after: 300, send: "\x1b" },
  { until: "stopped by esc", after: 600 },
  { after: quietMs },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];

const hostile = "\x1b[31mred alarm\x1b[0m and \x1b]0;title\x07 and 字字字字字字字字字字字字 and " + "w".repeat(150) + " end\n";

beforeAll(async () => {
  await plan("pipe", [], { extra: "pipe", steps: [{ after: 1000 }] });
  await plan("eio", [streaming()], { extra: "stdout", steps: [...midStream, { closeExtra: true }, { after: 1500 }] });
  await plan("esc-short", [stalled(), { text: "unused" }], { steps: escSteps(300) });
  await plan("esc-long", [stalled(), { text: "unused" }], { steps: escSteps(2300) });
  const slow: Step = {};
  sleeping = await createHarness([slow]);
  hs.push(["sleep", sleeping]);
  slow.toolCalls = [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: sleeping.marker, description: "Wait a while" }) }];
  runs.sleep = await drive(sleeping, { ...term, timeoutMs: 20000, steps: [{ ...ready, send: "go" }, { after: 300, send: "\r" }, { until: "running sleep", after: 500 }, { signal: 9 }, { after: 200 }] });
  await plan("hostile", [{ text: hostile }], { cols: 40, steps: [{ ...ready, send: "go" }, { after: 300, send: "\r" }, { until: "end", after: 600 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }] });
}, 150000);

afterAll(async () => {
  const errors: string[] = [];
  for (const [name, h] of hs) {
    const out = join(base, name);
    mkdirSync(out, { recursive: true });
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out).catch((e) => errors.push(`${name}: ${e}`));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

const restored = (r: D) => ({ exit: r.exit, icanon: r.icanon, echo: r.echo });
const gone = async (marker: string, ms: number) => {
  const end = Date.now() + ms;
  while (spawnSync("pgrep", ["-f", marker]).status === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return spawnSync("pgrep", ["-f", marker]).status !== 0;
};

test("every step fired in each run", () => {
  for (const name of ["pipe", "esc-short", "esc-long", "hostile"]) expect([name, runs[name]!.marks.length]).toEqual([name, name === "pipe" ? 0 : name === "hostile" ? 5 : 8]);
});

test("an interactive start with stdout a pipe cannot be broken mid-stream: it is refused at once with one error line, exit 1, the terminal untouched", () => {
  expect(runs.pipe!.stdout).toBe('error: mizero needs an interactive terminal; for a one-shot run use mizero -p "your prompt"\n');
  expect(restored(runs.pipe!)).toEqual({ exit: 1, icanon: true, echo: true });
  expect(hs.find(([n]) => n === "pipe")![1].server.requests).toHaveLength(0);
});

test("-p whose stdout pipe reader closes mid-stream (BrokenPipe) finishes the turn, exits 0 and writes nothing to stderr, as on the TS binary", async () => {
  const h = await createHarness([streaming()]);
  hs.push(["print-pipe", h]);
  const script = `'${bin}' -p go 2>"$0/err.txt" | head -c 1 >/dev/null; echo "\${PIPESTATUS[0]}" >"$0/code.txt"`;
  const r = await h.run(["-c", script, h.work], { bin: "bash", timeoutMs: 20000 });
  expect(r.timedOut).toBe(false);
  pipeCode = readFileSync(join(h.work, "code.txt"), "utf8").trim();
  expect(pipeCode).toBe("0");
  expect(readFileSync(join(h.work, "err.txt"), "utf8")).toBe("");
}, 40000);

test("the interactive run whose pty master closes mid-stream (EIO) exits 129 with the terminal restored", () => {
  expect(runs.eio!.exited).toBe(true);
  expect(restored(runs.eio!)).toEqual({ exit: 129, icanon: true, echo: true });
});

const view = (r: D, i: number) => {
  const v = screen(Buffer.from(r.stdout).subarray(0, r.marks[i]).toString(), 100, 30);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v;
};

test("Esc during a stalled stream then 2 s of quiet changes nothing on screen", () => {
  const r = runs["esc-long"]!;
  const soon = view(r, 4);
  expect(soon.lines.some((l) => l.includes("stopped by esc"))).toBe(true);
  expect(view(r, 5).lines).toEqual(soon.lines);
  expect(view(r, 5).cursor).toEqual(soon.cursor);
  expect(Buffer.from(r.stdout).subarray(r.marks[4], r.marks[5]).length).toBe(0);
  expect(Buffer.from(r.stdout).toString().includes("LATETAIL")).toBe(false);
});

test("Esc during a stalled stream then 2 s of quiet changes nothing in the transcript or the journal", () => {
  expect(withoutTimes(sessionFiles["esc-long"]!["transcript.json"]!)).toBe(withoutTimes(sessionFiles["esc-short"]!["transcript.json"]!));
  expect(withoutTimes(sessionFiles["esc-long"]!["journal.jsonl"]!)).toBe(withoutTimes(sessionFiles["esc-short"]!["journal.jsonl"]!));
  expect(sessionFiles["esc-long"]!["journal.jsonl"]!.includes("LATETAIL")).toBe(false);
  expect(journals["esc-long"]!.filter((e) => e.type === "end")).toHaveLength(1);
  expect(hs.find(([n]) => n === "esc-long")![1].server.requests).toHaveLength(1);
});

test("after SIGKILL of mizero the sleep it was running is still there 3 s later, as on the TS binary, and is reaped here", async () => {
  expect(runs.sleep!.exit).toBe(-9);
  expect(await gone(sleeping.marker, 3000)).toBe(false);
  spawnSync("pkill", ["-f", sleeping.marker]);
  expect(await gone(sleeping.marker, 3000)).toBe(true);
});

test("a long word, a wide character and an ANSI byte sequence in model text never reach the screen raw", () => {
  const r = runs.hostile!;
  const text = Buffer.from(r.stdout).subarray(r.marks[1], r.marks[3]).toString();
  expect(text).not.toContain("\x1b[31m");
  expect(text).not.toContain("\x1b]0;");
  expect(text).not.toContain("\x07");
  const v = screen(Buffer.from(r.stdout).subarray(0, r.marks[3]).toString(), 40, 30);
  const joined = v.lines.join("\n");
  expect(joined).toContain("^[[31mred alarm^[[0m");
  expect(joined).toContain("^[]0;title^G");
  for (const line of v.lines) expect(stringWidth(line), line).toBeLessThanOrEqual(40);
  expect(v.lines.join("").replace(/\s/g, "")).toContain("w".repeat(150));
  expect(v.lines.join("").replace(/\s/g, "")).toContain("字".repeat(12));
});
