import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { writeGolden } from "./support.mjs";

const state = vi.hoisted(() => ({ randomHex: "abcd" }));

vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal()),
  randomBytes: () => Buffer.from(state.randomHex, "hex"),
}));

const { isMessageList, saveTranscript, insertToolResult } = await import("@ts/session/transcript");
const { createSession } = await import("@ts/session/store");

const saved = { ...process.env };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, saved);
});

const call = (id, command = "ls") => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "list" }) });
const assistantWithCall = (id) => ({ role: "assistant", content: "", toolCalls: [call(id)] });

const sha = (input) => createHash("sha256").update(input).digest("hex");

test("capture transcript", async () => {
  const shaInputs = [
    { name: "empty", input: "" },
    { name: "abc", input: "abc" },
    { name: "million-a", repeat: { char: "a", count: 1000000 } },
    { name: "quick-brown-fox", input: "The quick brown fox jumps over the lazy dog" },
    { name: "multibyte", input: "é€😀" },
    { name: "a-55", repeat: { char: "a", count: 55 } },
    { name: "a-56", repeat: { char: "a", count: 56 } },
    { name: "a-63", repeat: { char: "a", count: 63 } },
    { name: "a-64", repeat: { char: "a", count: 64 } },
    { name: "a-65", repeat: { char: "a", count: 65 } },
    { name: "a-119", repeat: { char: "a", count: 119 } },
    { name: "a-120", repeat: { char: "a", count: 120 } },
    { name: "newline-json", input: '[\n  {\n    "role": "user",\n    "content": "hi"\n  }\n]' },
  ].map((entry) => ({ ...entry, hex: sha(entry.repeat ? entry.repeat.char.repeat(entry.repeat.count) : entry.input) }));

  const lists = [
    { name: "empty-list", value: [] },
    { name: "one-user", value: [{ role: "user", content: "hi" }] },
    { name: "empty-content-ok", value: [{ role: "user", content: "" }] },
    { name: "assistant-with-reasoning", value: [{ role: "assistant", content: "a", reasoning: "r" }] },
    { name: "assistant-with-calls-and-result", value: [{ role: "user", content: "x" }, assistantWithCall("c1"), { role: "tool", toolCallId: "c1", content: "out" }] },
    { name: "two-results-for-two-calls", value: [{ role: "assistant", content: "", toolCalls: [call("a"), call("b")] }, { role: "tool", toolCallId: "b", content: "2" }, { role: "tool", toolCallId: "a", content: "1" }] },
    { name: "extra-fields-ok", value: [{ role: "user", content: "x", extra: 1 }] },
    { name: "reasoning-not-checked", value: [{ role: "assistant", content: "a", reasoning: 5 }] },
    { name: "empty-tool-calls-array-ok", value: [{ role: "assistant", content: "a", toolCalls: [] }] },
    { name: "tool-id-matches-any-earlier-call", value: [assistantWithCall("c1"), { role: "user", content: "x" }, { role: "tool", toolCallId: "c1", content: "late" }] },
    { name: "tool-before-its-call", value: [{ role: "tool", toolCallId: "c1", content: "out" }, assistantWithCall("c1")] },
    { name: "tool-without-any-call", value: [{ role: "tool", toolCallId: "c1", content: "out" }] },
    { name: "tool-without-id", value: [assistantWithCall("c1"), { role: "tool", content: "out" }] },
    { name: "tool-id-not-a-string", value: [assistantWithCall("c1"), { role: "tool", toolCallId: 1, content: "out" }] },
    { name: "unknown-role", value: [{ role: "system", content: "x" }] },
    { name: "missing-role", value: [{ content: "x" }] },
    { name: "content-missing", value: [{ role: "user" }] },
    { name: "content-not-a-string", value: [{ role: "user", content: 5 }] },
    { name: "content-null", value: [{ role: "user", content: null }] },
    { name: "content-array", value: [{ role: "user", content: ["x"] }] },
    { name: "tool-calls-null", value: [{ role: "assistant", content: "a", toolCalls: null }] },
    { name: "tool-calls-not-an-array", value: [{ role: "assistant", content: "a", toolCalls: {} }] },
    { name: "tool-call-missing-id", value: [{ role: "assistant", content: "a", toolCalls: [{ name: "bash", arguments: "{}" }] }] },
    { name: "tool-call-missing-name", value: [{ role: "assistant", content: "a", toolCalls: [{ id: "c", arguments: "{}" }] }] },
    { name: "tool-call-missing-arguments", value: [{ role: "assistant", content: "a", toolCalls: [{ id: "c", name: "bash" }] }] },
    { name: "tool-call-arguments-object", value: [{ role: "assistant", content: "a", toolCalls: [{ id: "c", name: "bash", arguments: {} }] }] },
    { name: "tool-call-null", value: [{ role: "assistant", content: "a", toolCalls: [null] }] },
    { name: "entry-null", value: [null] },
    { name: "entry-string", value: ["x"] },
    { name: "entry-number", value: [5] },
    { name: "entry-array", value: [[]] },
    { name: "second-entry-bad", value: [{ role: "user", content: "x" }, { role: "user" }] },
    { name: "not-a-list-object", value: {} },
    { name: "not-a-list-null", value: null },
    { name: "not-a-list-string", value: "x" },
    { name: "not-a-list-number", value: 5 },
  ].map((entry) => ({ ...entry, valid: isMessageList(entry.value) }));
  expect(lists.filter((entry) => entry.valid).length).toBeGreaterThanOrEqual(5);

  const scratch = mkdtempSync(join(tmpdir(), "mizero-transcript-"));
  const prettyInputs = [
    { name: "empty", messages: [] },
    { name: "one-user", messages: [{ role: "user", content: "hi" }] },
    {
      name: "full-turn",
      messages: [
        { role: "user", content: "list files" },
        { role: "assistant", content: "", reasoning: "I should run ls", toolCalls: [call("call_1")] },
        { role: "tool", toolCallId: "call_1", content: "a.txt\n[exit 0, 0s]" },
        { role: "assistant", content: "done" },
        { role: "user", content: "[mizero] turn 1 · context 10/400k · in 10 out 2 · 1s" },
      ],
    },
    { name: "empty-tool-calls-array", messages: [{ role: "assistant", content: "x", toolCalls: [] }] },
    { name: "escapes", messages: [{ role: "user", content: 'tab\t "quote" back\\slash \n é€😀 \u2028 \u0001' }] },
    { name: "two-calls", messages: [{ role: "assistant", content: "", toolCalls: [call("a"), call("b", "pwd")] }, { role: "tool", toolCallId: "a", content: "1" }, { role: "tool", toolCallId: "b", content: "2" }] },
  ];
  const pretty = [];
  for (const entry of prettyInputs) {
    const path = join(scratch, `${entry.name}.json`);
    const hash = await saveTranscript(path, entry.messages);
    const text = readFileSync(path, "utf8");
    expect(hash).toBe(sha(text));
    pretty.push({ name: entry.name, messages: entry.messages, text, hash });
  }

  const sessionIds = [];
  for (const [when, randomHex] of [
    [new Date(2026, 11, 18, 12, 3, 4), "abcd"],
    [new Date(2026, 0, 5, 6, 7, 8), "0a0b"],
    [new Date(2026, 11, 31, 23, 59, 59), "0000"],
    [new Date(2027, 8, 9, 0, 0, 0), "ffff"],
  ]) {
    process.env.HOME = join(scratch, `home-${randomHex}`);
    state.randomHex = randomHex;
    vi.setSystemTime(when);
    const session = await createSession({ cwd: "<ROOT>/work", model: "anthropic/claude-opus-5.5" });
    const metaText = readFileSync(join(session.dir, "meta.json"), "utf8").replace(/"createdAt": "[^"]*"/, '"createdAt": "<ISO>"');
    sessionIds.push({ localTime: `${when.getFullYear()}-${when.getMonth() + 1}-${when.getDate()} ${when.getHours()}:${when.getMinutes()}:${when.getSeconds()}`, randomHex, id: session.id, metaText });
  }

  const insertions = [
    { name: "after-its-call", messages: [{ role: "user", content: "x" }, assistantWithCall("c1")], tool: { role: "tool", toolCallId: "c1", content: "r" } },
    { name: "after-earlier-results", messages: [{ role: "assistant", content: "", toolCalls: [call("a"), call("b")] }, { role: "tool", toolCallId: "a", content: "1" }], tool: { role: "tool", toolCallId: "b", content: "2" } },
    { name: "before-later-messages", messages: [assistantWithCall("c1"), { role: "user", content: "note" }], tool: { role: "tool", toolCallId: "c1", content: "r" } },
    { name: "latest-call-with-same-id", messages: [assistantWithCall("c1"), { role: "tool", toolCallId: "c1", content: "old" }, { role: "user", content: "x" }, assistantWithCall("c1")], tool: { role: "tool", toolCallId: "c1", content: "new" } },
    { name: "no-matching-call", messages: [{ role: "user", content: "x" }], tool: { role: "tool", toolCallId: "zzz", content: "r" } },
  ].map((entry) => {
    const messages = JSON.parse(JSON.stringify(entry.messages));
    insertToolResult(messages, entry.tool);
    return { ...entry, result: messages };
  });

  rmSync(scratch, { recursive: true, force: true });
  writeGolden("transcript", { sha256: shaInputs, isMessageList: lists, pretty, sessionIds, insertToolResult: insertions });
});
