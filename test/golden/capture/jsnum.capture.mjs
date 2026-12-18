import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { journal } from "@ts/session/journal";
import { writeGolden } from "./support.mjs";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.UTC(2026, 11, 18, 12, 3, 4, 567)));
});

afterEach(() => {
  vi.useRealTimers();
});

const secondsOf = (ms) => Math.round(ms / 100) / 10;

test("capture jsnum", () => {
  const durations = [0, 1, 40, 49, 50, 51, 99, 100, 149, 150, 151, 950, 1949, 1950, 1951, 1999, 2000, 2049, 2050, 12500, 12549, 12550, 59950, 60000, 60050, 119999, 3600000, 3723456];
  const seconds = durations.map((ms) => ({ ms, seconds: secondsOf(ms), json: JSON.stringify(secondsOf(ms)) }));
  expect(seconds.find((c) => c.ms === 2000).json).toBe("2");

  const toFixedValues = new Set([1.25, 48.25, 48.75, 1.75, 0.25, 0.75, 2.5, 12.25, 1234.5, 99.95, 0.005, 0.04, 0.045, 1.005, 2.675, 8.345, 10.55, 123.45]);
  for (let step = 0; step <= 100; step++) toFixedValues.add(step * 0.05);
  for (let step = 0; step <= 40; step++) toFixedValues.add(step * 0.25);
  for (const count of [999, 1000, 1049, 1050, 1051, 1150, 1250, 1350, 1450, 1550, 1650, 1750, 1850, 1950, 48200, 48250, 48750, 99950]) toFixedValues.add(count / 1000);
  const toFixed1 = [...toFixedValues].sort((a, b) => a - b).map((value) => ({ value, text: value.toFixed(1) }));

  const shapes = [
    [0, null],
    [0.1, 0],
    [2, 0],
    [12.5, 0],
    [2, "SIGTERM"],
    [0.1, 3],
    [60, null],
  ];
  const toolEnd = shapes.map(([secs, exit]) => ({ seconds: secs, exit, line: JSON.stringify({ type: "tool_end", id: "call_1", output: "x\n[exit 0, 0s]", exit, seconds: secs, killed: false }) }));
  toolEnd.push({ seconds: 5, exit: null, line: JSON.stringify({ type: "tool_end", id: "call_2", output: "[killed after 5s timeout]", exit: null, seconds: 5, killed: true }) });

  const scratch = mkdtempSync(join(tmpdir(), "mizero-jsnum-"));
  const lineOf = (type, fields) => {
    journal(scratch, type, fields);
    const lines = readFileSync(join(scratch, "journal.jsonl"), "utf8").trimEnd().split("\n");
    return lines[lines.length - 1];
  };
  const journalTool = shapes.map(([secs, exit]) => ({ seconds: secs, exit, line: lineOf("tool", { id: "call_1", command: "ls", exit, seconds: secs, killed: false, output: "<DIR>/outputs/t001_c1.txt" }) }));
  const journalLines = [
    ["start", { model: "anthropic/claude-opus-5.5", cwd: "<CWD>", resumed: false }],
    ["start", { model: "anthropic/claude-opus-5.5", cwd: "<CWD>", resumed: true }],
    ["request", { turn: 1, messages: 1, tools: 1 }],
    ["usage", { input: 100, output: 20, cachedInput: undefined }],
    ["usage", { input: 100, output: 20, cachedInput: 64 }],
    ["usage", { input: 100, output: 20, cachedInput: 0 }],
    ["tool", { id: "call_1", command: "echo é€😀", exit: 0, seconds: 0, killed: false, output: "<DIR>/outputs/t001_c1.txt" }],
    ["tool", { id: "call_2", command: "sleep 60", exit: null, seconds: 5, killed: true, output: "<DIR>/outputs/t001_c2.txt" }],
    ["retry", { kind: "retryable", attempt: 1, waitMs: 1234.5, status: 503 }],
    ["retry", { kind: "empty", attempt: 1, waitMs: 0, status: undefined }],
    ["error", { kind: "auth", status: 401, message: "HTTP 401" }],
    ["error", { kind: "fatal", status: undefined, message: "boom" }],
    ["end", { reason: "done" }],
    ["end", { reason: "error" }],
    ["end", { reason: "aborted" }],
  ].map(([type, fields]) => ({ type, fields: JSON.parse(JSON.stringify(fields)), line: lineOf(type, fields) }));
  rmSync(scratch, { recursive: true, force: true });

  writeGolden("jsnum", { seconds, toFixed1, toolEnd, journalTool, journal: journalLines });
});
