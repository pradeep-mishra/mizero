import { test } from "vitest";
import { RESERVE, compact, estimate, tailStart } from "@ts/agent/compact";
import { writeGolden } from "./support.mjs";

const call = (id, args) => ({ id, name: "bash", arguments: args });
const user = (content) => ({ role: "user", content });
const assistant = (content, extra = {}) => ({ role: "assistant", content, ...extra });
const tool = (id, content) => ({ role: "tool", toolCallId: id, content });

const lists = {
  ascii: [user("hello world"), assistant("hi there"), user("count the files")],
  astral: [user("😀😀😀😀"), assistant("é𝄞 naïve"), user("日本語のテキスト")],
  toolCalls: [user("go"), assistant("", { toolCalls: [call("a", '{"command":"ls -la","description":"List"}'), call("b", '{"command":"pwd","description":"Dir"}')] }), tool("a", "x".repeat(401)), tool("b", "/tmp")],
  reasoning: [user("go"), assistant("answer", { reasoning: "thinking about it ".repeat(20) })],
  empty: [],
};
const systems = ["", "You are mizero.", "sys 😀 é"];

const estimates = [];
for (const [name, messages] of Object.entries(lists)) for (const system of systems) estimates.push({ name, system, messages, value: estimate(system, messages) });

const long = [];
for (let i = 0; i < 40; i++) {
  long.push(user(`question ${i} ` + "q".repeat(900 + i * 37)));
  long.push(assistant("", { toolCalls: [call(`c${i}`, JSON.stringify({ command: "echo " + "z".repeat(300 + i), description: "Run" }))] }));
  long.push(tool(`c${i}`, "o".repeat(2000 + i * 61)));
  long.push(assistant("done " + "d".repeat(500 + i * 11)));
}
const windows = [20000, 32768, 40000, 64000, 128000, 400000];
const tails = [];
for (const window of windows) {
  const budget = Math.min(20000, (window - RESERVE) / 2);
  for (const [name, messages] of [["long", long], ["short", lists.toolCalls], ["empty", []]]) tails.push({ name, window, budget, index: tailStart(messages, budget), length: messages.length });
}
for (const budget of [0, 1, 250, 20000]) tails.push({ name: "long", window: null, budget, index: tailStart(long, budget), length: long.length });
const tailInputs = { long, short: lists.toolCalls };

async function summary(messages, replyText) {
  const seen = [];
  const session = {
    messages,
    contextWindow: 40000,
    system: "SYSTEM",
    model: "m",
    maxOutputTokens: 100,
    provider: {
      async *stream(request) {
        seen.push(request);
        yield { type: "text", delta: replyText };
      },
    },
  };
  try {
    const result = await compact(session, new AbortController().signal, () => {});
    return { request: seen[0], result };
  } catch (error) {
    return { request: seen[0], error: error.message };
  }
}

test("capture compact", async () => {
  const withSummary = await summary(long, "  the summary  ");
  const emptySummary = await summary(long, "   ");
  const tooShort = await summary([user("hi")], "unused");
  writeGolden("compact", {
    reserve: RESERVE,
    estimates,
    tailInputs,
    tails,
    summaryPrompt: withSummary.request.messages.at(-1).content,
    summaryRequestHasTools: withSummary.request.tools.length,
    summaryWrapped: withSummary.result.messages[0].content,
    summaryKeptTail: withSummary.result.messages.length - 1,
    summaryBefore: withSummary.result.before,
    summaryAfter: withSummary.result.after,
    emptyError: emptySummary.error,
    tooShortResult: tooShort.result ?? null,
    tooShortRequested: tooShort.request !== undefined,
  });
});
