import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { writeGolden } from "./support.mjs";

const state = vi.hoisted(() => ({ randomHex: "abcd" }));

vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal()),
  randomBytes: () => Buffer.from(state.randomHex, "hex"),
}));

const { journal } = await import("@ts/session/journal");
const { createSession, saveMeta } = await import("@ts/session/store");
const { saveTranscript } = await import("@ts/session/transcript");
const { runBash } = await import("@ts/tools/bash");

const saved = { ...process.env };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, saved);
});

const sha = (input) => createHash("sha256").update(input).digest("hex");
const call = (id) => ({ id, name: "bash", arguments: JSON.stringify({ command: "ls", description: "list" }) });

test("capture session", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "mizero-session-"));
  const mask = (text) => text.split(scratch).join("<ROOT>");

  vi.setSystemTime(new Date(Date.UTC(2026, 11, 18, 12, 3, 4, 567)));
  const journalDir = join(scratch, "journal");
  mkdirSync(journalDir);
  const journalInputs = [
    ["start", { model: "anthropic/claude-opus-5.5", cwd: "<CWD>", resumed: false }],
    ["request", { turn: 1, messages: 3, tools: 1 }],
    ["usage", { input: 1200, output: 34, cachedInput: undefined }],
    ["usage", { input: 1200, output: 34, cachedInput: 1024 }],
    ["tool", { id: "call_1", command: "ls", exit: 0, seconds: 2, killed: false, output: "<DIR>/outputs/t001_c1.txt" }],
    ["tool", { id: "call_2", command: "sleep 60", exit: null, seconds: 12.5, killed: true, output: "<DIR>/outputs/t001_c2.txt" }],
    ["error", { kind: "rejected_input", status: 400, message: "invalid message" }],
    ["error", { kind: "fatal", status: undefined, message: "boom" }],
    ["retry", { kind: "retryable", attempt: 2, waitMs: 1500, status: 503 }],
    ["compact", { reason: "threshold", before: 40, after: 9 }],
    ["revert", { reason: "rejected_input" }],
    ["transcript_edit", { before: 6, after: 4 }],
    ["transcript_edit", { error: "not a valid message list" }],
    ["end", { reason: "done" }],
  ];
  for (const [type, fields] of journalInputs) journal(journalDir, type, fields);
  const journalText = readFileSync(join(journalDir, "journal.jsonl"), "utf8");
  const journalLines = journalText.trimEnd().split("\n");
  expect(journalLines).toHaveLength(journalInputs.length);
  const journalCases = journalInputs.map(([type, fields], i) => ({ type, fields: JSON.parse(JSON.stringify(fields)), line: journalLines[i] }));
  const journalFiles = readdirSync(journalDir);

  const idTimes = [
    [new Date(2026, 11, 18, 9, 59, 59), "ffff"],
    [new Date(2026, 11, 18, 10, 0, 0), "0000"],
    [new Date(2026, 11, 18, 10, 0, 1), "8a3c"],
    [new Date(2026, 11, 19, 0, 0, 0), "0001"],
    [new Date(2027, 0, 1, 0, 0, 0), "1234"],
  ];
  const sessionIds = [];
  for (const [when, randomHex] of idTimes) {
    process.env.HOME = join(scratch, `home-${randomHex}`);
    state.randomHex = randomHex;
    vi.setSystemTime(when);
    const session = await createSession({ cwd: "<ROOT>/work", model: "anthropic/claude-opus-5.5" });
    sessionIds.push({
      localTime: `${when.getFullYear()}-${when.getMonth() + 1}-${when.getDate()} ${when.getHours()}:${when.getMinutes()}:${when.getSeconds()}`,
      randomHex,
      id: session.id,
      files: readdirSync(session.dir).sort(),
    });
  }

  const metaDir = join(scratch, "meta");
  mkdirSync(metaDir);
  const metaInputs = [
    { id: "20261218-120304-abcd", cwd: "<ROOT>/work", model: "anthropic/claude-opus-5.5", createdAt: "2026-12-18T12:03:04.567Z", turns: 0, inputTokens: 0, outputTokens: 0, transcriptHash: "", trackedCwd: "<ROOT>/work" },
    { id: "20261218-120304-abcd", cwd: "<ROOT>/work", model: "openai/gpt-5", createdAt: "2026-12-18T12:03:04.567Z", turns: 3, inputTokens: 123456, outputTokens: 789, transcriptHash: sha("x"), trackedCwd: "<ROOT>/work/sub dir" },
  ];
  const metas = [];
  for (const meta of metaInputs) {
    await saveMeta(metaDir, meta);
    metas.push({ meta, text: readFileSync(join(metaDir, "meta.json"), "utf8") });
  }

  const transcriptDir = join(scratch, "transcript");
  mkdirSync(transcriptDir);
  const messages = [
    { role: "user", content: "list files" },
    { role: "assistant", content: "", toolCalls: [call("call_1")] },
    { role: "tool", toolCallId: "call_1", content: "a.txt\n[exit 0, 0s]" },
    { role: "assistant", content: "One file." },
  ];
  const hash = await saveTranscript(join(transcriptDir, "transcript.json"), messages);
  const transcriptText = readFileSync(join(transcriptDir, "transcript.json"), "utf8");
  expect(hash).toBe(sha(transcriptText));
  const metaWithHash = { ...metaInputs[0], turns: 1, transcriptHash: hash };
  await saveMeta(transcriptDir, metaWithHash);
  const transcript = { messages, text: transcriptText, hash, metaText: readFileSync(join(transcriptDir, "meta.json"), "utf8") };

  const outputs = [];
  for (const [turn, callIndex] of [
    [3, 1],
    [1, 2],
    [12, 10],
    [999, 1],
    [1234, 7],
  ]) {
    const dir = join(scratch, `out-${turn}-${callIndex}`);
    const work = join(scratch, "work");
    mkdirSync(join(dir, "outputs"), { recursive: true });
    mkdirSync(work, { recursive: true });
    const result = await runBash(JSON.stringify({ command: "echo hi", description: "say hi" }), { dir, turn, call: callIndex, cwd: work, timeoutS: 120, maxChars: 30000 });
    outputs.push({ turn, call: callIndex, path: mask(result.path).replace(`<ROOT>/out-${turn}-${callIndex}`, "<DIR>"), files: readdirSync(join(dir, "outputs")).sort() });
  }

  rmSync(scratch, { recursive: true, force: true });
  writeGolden("session", { journal: journalCases, journalFiles, sessionIds, metas, transcript, outputs });
});
