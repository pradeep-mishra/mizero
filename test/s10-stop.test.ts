import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Spec = { until?: string; after?: number; send?: string };

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "stop");
const stopped = "  stopped by esc, the reply above is incomplete";
const frameBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const held = (parts: string[]): Step => ({ text: parts, split: [frameBytes(parts[0]!)], gapMs: 4000 });
const start: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }];
const finish: Spec[] = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const esc = (until: string): Spec[] => [{ until }, { after: 400, send: "\x1b" }, { after: 1200 }];

const hs: H[] = [];
const go = async (script: Step[], steps: Spec[], timeoutMs = 30000) => {
  const h = await createHarness(script);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: 100, rows: 46, timeoutMs, steps });
  return { h, r };
};

let stream: Awaited<ReturnType<typeof go>>;
let table: Awaited<ReturnType<typeof go>>;
let header: Awaited<ReturnType<typeof go>>;
let dies: Awaited<ReturnType<typeof go>>;

beforeAll(async () => {
  const tableText = "intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
  const dying: Step = { text: [tableText], split: [frameBytes(tableText)], close: true };
  [stream, table, header, dies] = await Promise.all([
    go([held(["alpha line\nbeta line\ngamma part", "ial rest\n"])], [...start, ...esc("gamma part"), ...finish]),
    go([held([tableText, "| 3 | 4 |\n"])], [...start, ...esc("┌"), ...finish]),
    go([held(["intro\n\n| h1 | h2 |\n", "more\n"])], [...start, ...esc("| h1"), ...finish]),
    go(Array.from({ length: 5 }, () => ({ ...dying })), [...start, { until: "error:", after: 600 }, ...finish], 60000),
  ]);
}, 150000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) {
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    if (dir) {
      mkdirSync(join(base, String(i)), { recursive: true });
      for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, String(i), f));
    }
    await h.cleanup(join(base, String(i)));
  }
}, 60000);

const upto = (r: D, m: number) => Buffer.from(r.stdout).subarray(0, r.marks[m]).toString();
const after = (c: typeof stream, mark: number) => {
  const lines = screen(upto(c.r, mark), 100, 46).lines;
  while (lines.length && lines.at(-1) === "") lines.pop();
  return lines;
};
const idle = (lines: string[]) => {
  const n = lines.length;
  return /^─+$/.test(lines[n - 4]!) && lines[n - 3] === "❯" && /^─+$/.test(lines[n - 2]!) && /\/400k/.test(lines[n - 1]!) && !lines[n - 1]!.includes("esc to stop") && !lines.some((l) => /^[⠀-⣿] /u.test(l));
};
const stoppedAt = (lines: string[], last: number) => {
  const at = lines.indexOf(stopped);
  expect(at, JSON.stringify(lines)).toBeGreaterThan(last);
  expect(lines.slice(last + 1, at).filter((l) => l !== "").length).toBe(0);
  expect(at - last).toBeLessThanOrEqual(2);
  const rest = lines.slice(at + 1, lines.length - 4);
  expect(rest.filter((l) => l !== "").length).toBe(0);
  expect(rest.length).toBeLessThanOrEqual(1);
  return at;
};

test("every run finished its steps and exited 0", () => {
  expect([stream, table, header].map((c) => [c.r.marks.length, c.r.exit])).toEqual([[3 + 3 + 2, 0], [3 + 3 + 2, 0], [3 + 3 + 2, 0]]);
  expect([dies.r.marks.length, dies.r.exit]).toEqual([3 + 1 + 2, 0]);
});

test("path 9: Esc mid-stream commits the live rows as rendered, then one dim stopped row, then idle", () => {
  const lines = after(stream, 5);
  const gamma = lines.indexOf("  gamma part");
  expect(lines.slice(lines.indexOf("● alpha line"), gamma + 1)).toEqual(["● alpha line", "  beta line", "  gamma part"]);
  expect(lines.filter((l) => l.includes("gamma part")).length).toBe(1);
  stoppedAt(lines, gamma);
  expect(lines.filter((l) => l === stopped).length).toBe(1);
  expect(idle(lines)).toBe(true);
  expect(stream.r.stdout.includes("ial rest")).toBe(false);
  expect(stream.h.server.requests.length).toBe(1);
  expect(upto(stream.r, 5)).toMatch(/\x1b\[2m[^\x1b]*stopped by esc, the reply above is incomplete/);
});

test("path 9 break-it: Esc while a table is live commits the table as rendered, then the stopped row", () => {
  const lines = after(table, 5);
  const top = lines.findIndex((l) => /^ {2}┌/.test(l));
  const bottom = lines.findIndex((l) => /^ {2}└/.test(l));
  expect(top).toBeGreaterThan(0);
  expect(bottom).toBeGreaterThan(top + 2);
  expect(lines.filter((l) => /┌/.test(l)).length).toBe(1);
  expect(lines.slice(top, bottom + 1).join("\n")).toContain("1");
  expect(lines.join("\n")).not.toMatch(/\|---|\| 1 \|/);
  expect(lines.join("\n")).not.toContain("3");
  stoppedAt(lines, bottom);
  expect(idle(lines)).toBe(true);
});

test("path 9 break-it: a header row with no delimiter row, ended by Esc, commits as paragraph text with no '|---' row, then the stopped row", () => {
  const lines = after(header, 5);
  const row = lines.indexOf("  | h1 | h2 |");
  expect(row).toBeGreaterThan(0);
  expect(lines.join("\n")).not.toMatch(/\|---|[┌┬┐├┼┤└┴┘]/);
  stoppedAt(lines, row);
  expect(idle(lines)).toBe(true);
});

test("path 9 break-it: the server dying mid-table commits the table rows as rendered, then one error block", () => {
  const lines = after(dies, 4);
  const errors = lines.filter((l) => l.startsWith("● error:"));
  expect(errors.length).toBe(1);
  expect(errors[0]).toContain("stream interrupted after 5 tries");
  const at = lines.indexOf(errors[0]!);
  const tops = lines.filter((l) => /^ {2}┌/.test(l)).length;
  expect(tops).toBeGreaterThan(0);
  expect(lines.filter((l) => /^ {2}└/.test(l)).length).toBe(tops);
  expect(lines.findLastIndex((l) => /^ {2}└/.test(l))).toBeLessThan(at);
  expect(lines.join("\n")).not.toMatch(/\|---|\| 1 \| 2 \|/);
  expect(lines[at - 1]).toBe("");
  expect(idle(lines)).toBe(true);
});
