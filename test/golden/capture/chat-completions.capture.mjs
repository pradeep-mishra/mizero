import { afterEach, expect, test, vi } from "vitest";
import { createChatCompletions } from "@ts/llm/providers/chat-completions";
import { bashSpec } from "@ts/tools/bash";
import { writeGolden } from "./support.mjs";

afterEach(() => {
  vi.unstubAllGlobals();
});

const BASE_URL = "http://fake.test/v1";
const frame = (object) => `data: ${JSON.stringify(object)}\n\n`;
const sse = (...objects) => objects.map(frame).join("") + "data: [DONE]\n\n";
const choice = (delta, finish_reason) => ({ choices: [{ index: 0, delta, ...(finish_reason && { finish_reason }) }] });

const provider = (cacheControl) => createChatCompletions({ baseURL: BASE_URL, auth: async () => ({ authorization: "Bearer sk-test" }), cacheControl });
const signal = () => new AbortController().signal;

async function drive(responder, { cacheControl = false, messages = [{ role: "user", content: "hi" }], tools = [bashSpec] } = {}) {
  const seen = [];
  vi.stubGlobal("fetch", async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, bodyText: init.body });
    return responder(url, init);
  });
  const events = [];
  let error;
  try {
    for await (const event of provider(cacheControl).stream({ model: "anthropic/claude-opus-5.5", system: "SYS PROMPT", messages, tools, maxOutputTokens: 32000, signal: signal() })) events.push(event);
  } catch (caught) {
    error = { kind: caught.kind, message: caught.message, status: caught.status, retryAfterMs: caught.retryAfterMs, body: caught.body, name: caught.constructor.name };
  }
  return { seen: seen[0], events, error };
}

const okBody = sse(choice({ content: "ok" }, "stop"));
const respond = (body, init) => () => new Response(body, { status: 200, ...init });

const call = (id, command) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: `run ${command}` }) });

const conversations = {
  "tool-call-and-result": [
    { role: "user", content: "list files" },
    { role: "assistant", content: "", toolCalls: [call("call_1", "ls")] },
    { role: "tool", toolCallId: "call_1", content: "a.txt\n[exit 0, 0s]" },
  ],
  "single-user-message": [{ role: "user", content: "hi" }],
  "assistant-reasoning-dropped": [
    { role: "user", content: "think" },
    { role: "assistant", content: "answer", reasoning: "secret thoughts" },
    { role: "user", content: "again" },
  ],
  "assistant-empty-tool-calls-array": [
    { role: "user", content: "x" },
    { role: "assistant", content: "plain", toolCalls: [] },
    { role: "user", content: "y" },
  ],
  "assistant-text-with-tool-call": [
    { role: "user", content: "x" },
    { role: "assistant", content: "running it", toolCalls: [call("call_9", "pwd")] },
    { role: "tool", toolCallId: "call_9", content: "/work\n[exit 0, 0.1s]" },
    { role: "user", content: "[mizero] turn 1 · context 10/400k · in 10 out 2 · 1s" },
  ],
  "two-tool-calls": [
    { role: "user", content: "x" },
    { role: "assistant", content: "", toolCalls: [call("call_a", "ls"), call("call_b", "pwd")] },
    { role: "tool", toolCallId: "call_a", content: "one" },
    { role: "tool", toolCallId: "call_b", content: "two" },
  ],
  "empty-last-content": [
    { role: "user", content: "first" },
    { role: "assistant", content: "", toolCalls: [call("call_1", "true")] },
    { role: "tool", toolCallId: "call_1", content: "" },
  ],
  "empty-user-content": [{ role: "user", content: "" }],
  "unicode-and-escapes": [{ role: "user", content: 'é€😀 "quoted" back\\slash\nnewline\ttab \u2028 \u0001' }],
};

const streams = {
  text: sse(choice({ content: "Hel" }), choice({ content: "lo" }, "stop")),
  "reasoning-content": sse(choice({ reasoning_content: "think " }), choice({ content: "done" }, "stop")),
  reasoning: sse(choice({ reasoning: "ponder" }), choice({ content: "done" }, "stop")),
  "reasoning-content-wins-over-reasoning": sse(choice({ reasoning_content: "A", reasoning: "B" }), choice({ content: "x" }, "stop")),
  "tool-call-by-index": sse(
    choice({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: "" } }] }),
    choice({ tool_calls: [{ index: 0, function: { arguments: '{"command":' } }] }),
    choice({ tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] }, "tool_calls"),
  ),
  "tool-call-by-id": sse(
    choice({ tool_calls: [{ id: "call_1", function: { name: "bash", arguments: "{" } }] }),
    choice({ tool_calls: [{ id: "call_1", function: { arguments: '"command":"ls"}' } }] }, "tool_calls"),
  ),
  "tool-call-name-split": sse(
    choice({ tool_calls: [{ index: 0, id: "call_1", function: { name: "ba" } }] }),
    choice({ tool_calls: [{ index: 0, function: { name: "sh", arguments: "{}" } }] }, "tool_calls"),
  ),
  "two-tool-calls": sse(
    choice({ tool_calls: [{ index: 0, id: "call_a", function: { name: "bash", arguments: "" } }, { index: 1, id: "call_b", function: { name: "bash", arguments: "" } }] }),
    choice({ tool_calls: [{ index: 1, function: { arguments: '{"command":"pwd"}' } }, { index: 0, function: { arguments: '{"command":"ls"}' } }] }, "tool_calls"),
  ),
  "tool-call-index-zero-is-a-key": sse(choice({ tool_calls: [{ index: 0, id: "call_z", function: { name: "bash", arguments: "{}" } }] }, "tool_calls")),
  "tool-call-index-then-id-only": sse(
    choice({ tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: "{" } }] }),
    choice({ tool_calls: [{ id: "call_1", function: { arguments: "}" } }] }, "tool_calls"),
  ),
  "tool-call-without-id": sse(choice({ tool_calls: [{ index: 0, function: { name: "bash", arguments: "{}" } }] }, "tool_calls")),
  "tool-call-without-name": sse(choice({ tool_calls: [{ index: 0, id: "call_1", function: { arguments: "{}" } }] }, "tool_calls")),
  "text-then-tool-call": sse(
    choice({ content: "running " }),
    choice({ tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: "{}" } }] }, "tool_calls"),
  ),
  "usage-cached": sse(choice({ content: "x" }, "stop"), { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 64 } } }),
  "usage-cached-zero": sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } } }, choice({ content: "x" }, "stop")),
  "usage-plain": sse(choice({ content: "x" }, "stop"), { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }),
  "usage-missing-fields": sse({ choices: [], usage: {} }, choice({ content: "x" }, "stop")),
  "usage-and-text-in-one-chunk": sse({ choices: [{ index: 0, delta: { content: "x" } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }),
  "usage-twice": sse({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }, { choices: [], usage: { prompt_tokens: 2, completion_tokens: 2 } }),
  "finish-stop": sse(choice({ content: "x" }, "stop")),
  "finish-tool-calls": sse(choice({ content: "x" }, "tool_calls")),
  "finish-length": sse(choice({ content: "x" }, "length")),
  "finish-other": sse(choice({ content: "x" }, "content_filter")),
  "finish-missing": sse(choice({ content: "x" })),
  "finish-last-one-wins": sse(choice({ content: "x" }, "length"), choice({}, "stop")),
  "finish-error": sse(choice({ content: "x" }), choice({}, "error")),
  "error-chunk": sse({ error: { message: "upstream boom", code: 502 } }),
  "error-chunk-without-message": sse({ error: { code: 500 } }),
  "error-chunk-after-text": sse(choice({ content: "partial" }), { error: { message: "later boom" } }),
  "text-and-finish-error-in-one-chunk": sse({ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: "error" }] }),
  "usage-text-and-finish-error-in-one-chunk": sse({ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: "error" }], usage: { prompt_tokens: 5, completion_tokens: 1 } }),
  "reasoning-and-finish-error-in-one-chunk": sse({ choices: [{ index: 0, delta: { reasoning_content: "think" }, finish_reason: "error" }] }),
  "error-object-with-usage-and-text": sse({ error: { message: "boom" }, usage: { prompt_tokens: 5, completion_tokens: 1 }, choices: [{ index: 0, delta: { content: "ignored" } }] }),
  "tool-call-fragment-and-finish-error-in-one-chunk": sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: "{}" } }] }, finish_reason: "error" }] }),
  "valid-call-then-error-chunk": sse(choice({ tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: "{}" } }] }), { error: { message: "late" } }),
  "no-choices-chunk": sse({ id: "x" }, choice({ content: "x" }, "stop")),
  "empty-delta": sse(choice({}), choice({ content: "" }), choice({ content: null, reasoning_content: null }), choice({ content: "x" }, "stop")),
  "only-done": "data: [DONE]\n\n",
  "empty-body": "",
  "bad-json": "data: {not json\n\n",
  "bad-json-after-text": frame(choice({ content: "x" })) + "data: {nope\n\n",
  "crlf-stream": sse(choice({ content: "x" }, "stop")).replace(/\n/g, "\r\n"),
};

const httpCases = [];
for (const [status, body] of [
  [400, "bad request"],
  [401, "unauthorized"],
  [403, "forbidden"],
  [404, "not found"],
  [408, "timeout"],
  [418, "teapot"],
  [422, "unprocessable"],
  [429, "slow down"],
  [500, "oops"],
  [502, "bad gateway"],
  [503, "unavailable"],
  [504, "gateway timeout"],
  [529, "overloaded"],
  [301, "moved"],
  [400, "This model's maximum context length is 8192 tokens"],
  [400, "context length exceeded"],
  [400, "context_length_exceeded"],
  [400, "CONTEXT LENGTH too big"],
  [400, "prompt is too long"],
  [400, "Input Too Long"],
  [400, "maximum context"],
  [400, "context window"],
  [400, "contextlength"],
  [422, "context length exceeded"],
  [429, "context length exceeded"],
  [500, "too long"],
  [401, "maximum context"],
  [400, ""],
]) {
  httpCases.push({ status, body, header: null });
}
for (const header of ["5", "30", "31", "0", "007", "abc", "-1", "1.5", "1e3", "Wed, 21 Oct 2026 07:28:00 GMT", "99999999999999999999", "2 3"]) httpCases.push({ status: 429, body: "slow", header });
for (const [status, header] of [
  [500, "5"],
  [503, "30"],
  [503, "31"],
  [401, "5"],
  [400, "5"],
  [404, "1"],
]) httpCases.push({ status, body: "x", header });

test("capture chat-completions", async () => {
  const requests = [];
  for (const [name, messages] of Object.entries(conversations))
    for (const cacheControl of [false, true]) {
      const run = await drive(respond(okBody), { cacheControl, messages });
      requests.push({ name, cacheControl, url: run.seen.url, method: run.seen.method, headers: run.seen.headers, bodyText: run.seen.bodyText });
    }
  for (const cacheControl of [false, true]) {
    const run = await drive(respond(okBody), { cacheControl, tools: [] });
    requests.push({ name: "no-tools", cacheControl, url: run.seen.url, method: run.seen.method, headers: run.seen.headers, bodyText: run.seen.bodyText });
  }
  const toolRun = await drive(respond(okBody), { cacheControl: false, messages: conversations["tool-call-and-result"] });
  expect(Object.keys(JSON.parse(toolRun.seen.bodyText))).toEqual(["model", "stream", "stream_options", "max_tokens", "messages", "tools"]);

  const stream = [];
  for (const [name, body] of Object.entries(streams)) {
    const run = await drive(respond(body));
    stream.push({ name, sse: body, events: run.events, ...(run.error && { error: run.error }) });
  }
  const network = await drive(() => {
    throw new TypeError("fetch failed");
  });
  stream.push({ name: "network-error", fetch: "rejects", events: network.events, error: network.error });
  const encoder = new TextEncoder();
  const interrupted = await drive(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(frame(choice({ content: "partial" }))));
            controller.error(new Error("connection reset"));
          },
        }),
        { status: 200 },
      ),
  );
  stream.push({ name: "body-interrupted", fetch: "body fails after one frame", sseBeforeFailure: frame(choice({ content: "partial" })), events: interrupted.events, error: interrupted.error });

  const classify = [];
  for (const { status, body, header } of httpCases) {
    const run = await drive(() => new Response(body, { status, headers: header === null ? {} : { "retry-after": header } }));
    classify.push({ status, body, header, kind: run.error.kind, message: run.error.message, retryAfterMs: run.error.retryAfterMs ?? null, errorBody: run.error.body });
  }

  writeGolden("chat-completions", {
    baseURL: BASE_URL,
    system: "SYS PROMPT",
    model: "anthropic/claude-opus-5.5",
    maxOutputTokens: 32000,
    conversations,
    bashSpec,
    requests,
    stream,
    classify,
  });
});
