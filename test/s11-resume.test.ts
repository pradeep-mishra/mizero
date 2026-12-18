import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S11", process.env.EVIDENCE_VERSION ?? "local", "t6-resume");
const term = ["TERM=xterm-256color", process.env.MIZERO_BIN!, "--resume"];

let h: H;
let wide: D;
let narrow: D;
let id = "";
let work = "";

beforeAll(async () => {
  h = await createHarness([{ text: "first answer" }]);
  await h.run(["-p", "first"], { timeoutMs: 15000 });
  id = readdirSync(join(h.home, ".mizero", "sessions"))[0]!;
  work = realpathSync(h.work);
  wide = await drive(h, { bin: "env", args: term, cols: 100, rows: 46, timeoutMs: 12000, steps: [{ until: "❯ ", after: 500 }] });
  narrow = await drive(h, { bin: "env", args: term, cols: 40, rows: 12, timeoutMs: 12000, steps: [{ until: "❯ ", after: 500 }] });
}, 60000);

afterAll(async () => {
  const dir = join(h.home, ".mizero", "sessions", id);
  if (existsSync(dir)) {
    mkdirSync(base, { recursive: true });
    for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, f));
  }
  await h?.cleanup(base);
}, 30000);

const view = (r: D, cols: number, rows: number) => {
  const v = screen(Buffer.from(r.stdout).subarray(0, r.marks[0]).toString(), cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v;
};

test("the session id is a timestamped folder name", () => {
  expect(id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
});

test("--resume prints one dim resumed row as the first content row, then only blank rows, then the strip", () => {
  const v = view(wide, 100, 46);
  const n = v.lines.length;
  expect(v.lines).toHaveLength(46);
  const row = v.lines[0]!;
  expect(v.lines.slice(1, n - 4).every((l) => l === "")).toBe(true);
  const full = `resumed session ${id} · ${/ · (\d+) turns/.exec(row)?.[1]} turns · ${work}`;
  expect(row.startsWith(`resumed session ${id} · `)).toBe(true);
  expect(row).toMatch(/ · \d+ turns · /);
  if (stringWidth(full) <= 100) expect(row).toBe(full);
  else {
    expect(row.endsWith("…")).toBe(true);
    expect(full.startsWith(row.slice(0, -1))).toBe(true);
    expect(stringWidth(row)).toBeLessThanOrEqual(100);
  }
  expect(v.lines[n - 4]).toBe("─".repeat(100));
  expect(v.lines.filter((l) => l.startsWith("resumed session"))).toHaveLength(1);
  expect(Buffer.from(wide.stdout).toString()).toContain(`\x1b[2mresumed session ${id} · `);
});

test("at 40 columns the resumed row is cut to one row with an ellipsis", () => {
  const v = view(narrow, 40, 12);
  const n = v.lines.length;
  expect(v.lines).toHaveLength(12);
  expect(v.lines.slice(1, n - 4).every((l) => l === "")).toBe(true);
  expect(v.lines[0]!.startsWith(`resumed session ${id}`)).toBe(true);
  expect(v.lines[0]!.endsWith("…")).toBe(true);
  expect(stringWidth(v.lines[0]!)).toBeLessThanOrEqual(40);
  expect(v.lines[n - 4]).toBe("─".repeat(40));
});

test("a wide character straddling the cut edge ends the row there and adds no later narrow character", async () => {
  const wideHarness = await createHarness([{ text: "first answer" }]);
  try {
    const folder = "abcdefg中ijkl";
    mkdirSync(join(wideHarness.work, folder));
    const inFolder = ["-c", 'cd "$1" && exec "$0" "${@:2}"'];
    await wideHarness.run([...inFolder, process.env.MIZERO_BIN!, folder, "-p", "first"], { bin: "bash", timeoutMs: 15000 });
    const sessionId = readdirSync(join(wideHarness.home, ".mizero", "sessions"))[0]!;
    const cwd = realpathSync(join(wideHarness.work, folder));
    const first = `resumed session ${sessionId} · 1 turns · ${cwd}`;
    const prefix = first.slice(0, first.indexOf("中"));
    const cols = stringWidth(prefix) + 2;
    const r = await drive(wideHarness, {
      bin: "env",
      args: ["TERM=xterm-256color", "bash", "-c", 'cd "$1" && exec "$0" --resume', process.env.MIZERO_BIN!, join(wideHarness.work, folder)],
      cols,
      rows: 12,
      timeoutMs: 12000,
      steps: [{ until: "❯ ", after: 500 }],
    });
    const v = screen(Buffer.from(r.stdout).subarray(0, r.marks[0]).toString(), cols, 12);
    while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
    expect(v.lines).toHaveLength(12);
    expect(v.lines.slice(1, 8).every((l) => l === "")).toBe(true);
    expect(v.lines[0]).toBe(prefix + "…");
  } finally {
    await wideHarness.cleanup();
  }
}, 40000);

type Message = { role: string; content: string; toolCalls?: { arguments: string }[] };
const goldenTokens: { count: number; text: string }[] = JSON.parse(readFileSync(new URL("./golden/status.json", import.meta.url), "utf8")).formatTokens;
const messageEstimate = (m: Message) => (m.content.length + (m.role === "assistant" ? (m.toolCalls ?? []).reduce((total, call) => total + call.arguments.length, 0) : 0)) / 4;
const stored = () => {
  const system = (JSON.parse(h.server.requests[0]!.body).messages as Message[]).find((m) => m.role === "system")!.content;
  const messages: Message[] = JSON.parse(readFileSync(join(h.home, ".mizero", "sessions", id, "transcript.json"), "utf8"));
  const count = Math.round(system.length / 4 + messages.reduce((total, m) => total + messageEstimate(m), 0));
  expect(count).toBeLessThan(1000);
  expect(goldenTokens.filter((c) => c.count < 1000).every((c) => c.text === String(c.count))).toBe(true);
  return String(count);
};

test("--resume shows the context figure of the stored session's system prompt and messages, above 0 and not 0/400k", () => {
  const figure = stored();
  expect(Number.parseFloat(figure)).toBeGreaterThan(0);
  const status = view(wide, 100, 46).lines.at(-1)!;
  expect(status.startsWith("0/400k")).toBe(false);
  expect(status.startsWith(`${figure}/400k · `)).toBe(true);
});

test("at 40 columns the resumed status still leads with the stored session's context figure", () => {
  const status = view(narrow, 40, 12).lines.at(-1)!;
  expect(status.startsWith("0/400k")).toBe(false);
  expect(status.startsWith(`${stored()}/400k`)).toBe(true);
});
