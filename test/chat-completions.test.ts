import { afterEach, describe, expect, test } from "vitest";
import { ProviderError } from "../src-ts/llm/types";
import type { Message, StreamEvent } from "../src-ts/llm/types";
import { startFakeServer } from "./fake-server";
import type { Step } from "./fake-server";

const KEY = "sk-canary-7f3a9c";
const servers: { close(): Promise<void> }[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function setup(script: Step[], baseURL?: string) {
  const s = await startFakeServer(script);
  servers.push(s);
  const { createChatCompletions } = await import("../src-ts/llm/providers/chat-completions.js");
  const provider = createChatCompletions({
    baseURL: baseURL ?? s.url,
    auth: async () => ({ authorization: `Bearer ${KEY}` }),
  });
  return { s, provider };
}

const tool = {
  name: "bash",
  description: "run a command",
  parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
};

async function run(provider: { stream(r: any): AsyncIterable<StreamEvent> }, messages: Message[] = [{ role: "user", content: "hi" }]) {
  const events: StreamEvent[] = [];
  for await (const e of provider.stream({
    model: "m1",
    system: "SYS",
    messages,
    tools: [tool],
    maxOutputTokens: 100,
    signal: new AbortController().signal,
  }))
    events.push(e);
  return events;
}

async function fail(provider: { stream(r: any): AsyncIterable<StreamEvent> }, messages?: Message[]) {
  try {
    await run(provider, messages);
  } catch (e) {
    return e as ProviderError;
  }
  throw new Error("did not throw");
}

const twoTurn: Message[] = [
  { role: "user", content: "list files" },
  {
    role: "assistant",
    content: "",
    reasoning: "SECRET_THOUGHT",
    toolCalls: [{ id: "c1", name: "bash", arguments: '{"command":"ls"}' }],
  },
  { role: "tool", toolCallId: "c1", content: "a.txt" },
];

describe("request", () => {
  test("id is chat-completions", async () => {
    const { provider } = await setup([]);
    expect(provider.id).toBe("chat-completions");
  });

  test("body follows the wire mapping", async () => {
    const { s, provider } = await setup([{ text: "ok" }]);
    await run(provider, twoTurn);
    const r = s.requests[0];
    expect(r.method).toBe("POST");
    expect(r.path).toBe("/v1/chat/completions");
    const b = JSON.parse(r.body);
    expect(b.model).toBe("m1");
    expect(b.stream).toBe(true);
    expect(b.stream_options).toEqual({ include_usage: true });
    expect(b.tools).toHaveLength(1);
    expect(b.tools[0].type).toBe("function");
    expect(b.tools[0].function.name).toBe("bash");
    expect(b.messages[0]).toEqual({ role: "system", content: "SYS" });
    expect(b.messages[1]).toMatchObject({ role: "user", content: "list files" });
    expect(b.messages[2].role).toBe("assistant");
    expect(b.messages[2].tool_calls).toEqual([
      { id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
    ]);
    expect(b.messages[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "a.txt" });
  });

  test("reasoning is not sent", async () => {
    const { s, provider } = await setup([{ text: "ok" }]);
    await run(provider, twoTurn);
    expect(s.requests[0].body).not.toContain("SECRET_THOUGHT");
  });

  test("a two-turn tool exchange is never answered invariant", async () => {
    const { s, provider } = await setup([{ toolCalls: [{ id: "c1", name: "bash", arguments: '{"command":"ls"}' }] }, { text: "done" }]);
    const first = await run(provider, [{ role: "user", content: "list files" }]);
    const call = first.find((e) => e.type === "tool_call");
    expect(call).toBeDefined();
    const c = (call as Extract<StreamEvent, { type: "tool_call" }>).call;
    await run(provider, [
      { role: "user", content: "list files" },
      { role: "assistant", content: "", toolCalls: [c] },
      { role: "tool", toolCallId: c.id, content: "a.txt" },
    ]);
    expect(s.requests).toHaveLength(2);
    expect(s.requests.some((r) => r.invariant)).toBe(false);
    expect(s.requests.map((r) => r.status)).toEqual([200, 200]);
  });

  test("the key comes from auth() and goes only in the header", async () => {
    const { s, provider } = await setup([{ text: "ok" }]);
    await run(provider);
    expect(s.requests[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(s.requests[0].body).not.toContain(KEY);
  });

  test("with no auth headers no authorization is sent", async () => {
    const s = await startFakeServer([{ text: "ok" }]);
    servers.push(s);
    const { createChatCompletions } = await import("../src-ts/llm/providers/chat-completions.js");
    await run(createChatCompletions({ baseURL: s.url, auth: async () => ({}) }));
    expect(s.requests[0].headers.authorization).toBeUndefined();
  });

  test("a throwing auth() surfaces its message and sends no request", async () => {
    const s = await startFakeServer([{ text: "ok" }]);
    servers.push(s);
    const { createChatCompletions } = await import("../src-ts/llm/providers/chat-completions.js");
    const provider = createChatCompletions({
      baseURL: s.url,
      auth: async () => {
        throw new Error("no key: set MIZERO_API_KEY");
      },
    });
    await expect(run(provider)).rejects.toThrow("no key: set MIZERO_API_KEY");
    expect(s.requests).toHaveLength(0);
  });
});

describe("stream", () => {
  test("maps text, reasoning, usage and done", async () => {
    const { provider } = await setup([
      { reasoning: "think", text: "hello", usage: { prompt_tokens: 12, completion_tokens: 3 } },
    ]);
    const ev = await run(provider);
    expect(ev.filter((e) => e.type === "text")).toEqual([{ type: "text", delta: "hello" }]);
    expect(ev.filter((e) => e.type === "reasoning")).toEqual([{ type: "reasoning", delta: "think" }]);
    expect(ev.filter((e) => e.type === "usage")).toHaveLength(1);
    expect(ev.find((e) => e.type === "usage")).toMatchObject({ input: 12, output: 3 });
    expect(ev[ev.length - 1]).toEqual({ type: "done", finish: "stop" });
  });

  test("text split across chunks arrives whole in order", async () => {
    const { provider } = await setup([{ text: "hello world", split: [7, 31, 60] }]);
    const ev = await run(provider);
    expect(ev.filter((e) => e.type === "text").map((e: any) => e.delta).join("")).toBe("hello world");
  });

  test("tool calls are merged by index and emitted once, complete", async () => {
    const { provider } = await setup([
      {
        toolCalls: [
          { id: "a1", name: "bash", arguments: '{"command":"echo one"}' },
          { id: "a2", name: "bash", arguments: '{"command":"echo two"}' },
        ],
      },
    ]);
    const ev = await run(provider);
    const calls = ev.filter((e) => e.type === "tool_call");
    expect(calls).toEqual([
      { type: "tool_call", call: { id: "a1", name: "bash", arguments: '{"command":"echo one"}' } },
      { type: "tool_call", call: { id: "a2", name: "bash", arguments: '{"command":"echo two"}' } },
    ]);
    expect(ev[ev.length - 1]).toEqual({ type: "done", finish: "tool_calls" });
  });

  test("tool calls with no index are keyed by id and stay separate", async () => {
    const { provider } = await setup([
      sse(
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { id: "a1", function: { name: "bash", arguments: '{"command":"echo 1"}' } },
                  { id: "a2", function: { name: "bash", arguments: '{"command":"echo 2"}' } },
                ],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ),
    ]);
    const calls = (await run(provider)).filter((e) => e.type === "tool_call");
    expect(calls).toEqual([
      { type: "tool_call", call: { id: "a1", name: "bash", arguments: '{"command":"echo 1"}' } },
      { type: "tool_call", call: { id: "a2", name: "bash", arguments: '{"command":"echo 2"}' } },
    ]);
  });

  test("finish reason length maps to length", async () => {
    const { provider } = await setup([{ text: "cut", finishReason: "length" }]);
    const ev = await run(provider);
    expect(ev[ev.length - 1]).toEqual({ type: "done", finish: "length" });
  });

  test("an unknown finish reason maps to other", async () => {
    const { provider } = await setup([{ text: "x", finishReason: "content_filter" }]);
    const ev = await run(provider);
    expect(ev[ev.length - 1]).toEqual({ type: "done", finish: "other" });
  });
});

const sse = (...frames: object[]) => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n",
});

describe("stream faults", () => {
  test("an error chunk mid-stream raises a retryable ProviderError", async () => {
    const { provider } = await setup([
      sse({ choices: [{ index: 0, delta: { content: "par" } }] }, { error: { message: "upstream boom" } }),
    ]);
    const e = await fail(provider);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe("retryable");
  });

  test("finish_reason error raises a retryable ProviderError", async () => {
    const { provider } = await setup([
      sse({ choices: [{ index: 0, delta: { content: "par" }, finish_reason: "error" }] }),
    ]);
    const e = await fail(provider);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe("retryable");
  });

  test("a tool call without an id is rejected_input, never emitted with an empty id", async () => {
    const { provider } = await setup([
      sse(
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "bash", arguments: '{"command":"ls"}' } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ),
    ]);
    const events: StreamEvent[] = [];
    let err: ProviderError | undefined;
    try {
      for await (const e of provider.stream({ model: "m1", system: "SYS", messages: [{ role: "user", content: "hi" }], tools: [tool], maxOutputTokens: 100, signal: new AbortController().signal })) events.push(e);
    } catch (e) {
      err = e as ProviderError;
    }
    expect(events.some((e) => e.type === "tool_call" && e.call.id === "")).toBe(false);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err?.kind).toBe("rejected_input");
  });
});

describe("stream faults, nameless call", () => {
  test("a tool call with an id but no name is rejected_input", async () => {
    const { provider } = await setup([
      sse(
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c9", function: { arguments: '{"command":"ls"}' } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ),
    ]);
    const e = await fail(provider);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe("rejected_input");
  });
});

describe("errors", () => {
  test.each([
    [429, "retryable"],
    [500, "retryable"],
    [502, "retryable"],
    [503, "retryable"],
    [401, "auth"],
    [403, "auth"],
    [422, "rejected_input"],
    [404, "fatal"],
    [418, "fatal"],
  ])("status %i is %s", async (status, kind) => {
    const { provider } = await setup([{ status, body: "nope" }]);
    const e = await fail(provider);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe(kind);
    expect(e.status).toBe(status);
  });

  test("400 with context-length wording is overflow", async () => {
    const { provider } = await setup([
      { status: 400, body: '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}' },
    ]);
    const e = await fail(provider);
    expect(e.kind).toBe("overflow");
    expect(e.status).toBe(400);
  });

  test("400 with too long wording is overflow", async () => {
    const { provider } = await setup([{ status: 400, body: "prompt is too long: 300000 tokens" }]);
    expect((await fail(provider)).kind).toBe("overflow");
  });

  test.each([
    "This request exceeds the maximum context window of 200000 tokens",
    "input exceeds maximum context",
  ])("400 saying %j is overflow", async (body) => {
    const { provider } = await setup([{ status: 400, body }]);
    expect((await fail(provider)).kind).toBe("overflow");
  });

  test("other 400 is rejected_input", async () => {
    const { provider } = await setup([{ status: 400, body: '{"error":"bad message shape"}' }]);
    expect((await fail(provider)).kind).toBe("rejected_input");
  });

  test("nothing listening is retryable", async () => {
    const s = await startFakeServer([]);
    const url = s.url;
    await s.close();
    const { provider } = await setup([], url);
    const e = await fail(provider);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe("retryable");
  });

  test("a socket closed mid-stream is retryable", async () => {
    const { provider } = await setup([{ text: "partial answer", close: true }]);
    const e = await fail(provider);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe("retryable");
  });

  test("retry-after seconds become retryAfterMs", async () => {
    const { provider } = await setup([{ status: 429, headers: { "retry-after": "2" }, body: "slow" }]);
    expect((await fail(provider)).retryAfterMs).toBe(2000);
  });

  test("retry-after of 30 is kept", async () => {
    const { provider } = await setup([{ status: 503, headers: { "retry-after": "30" }, body: "slow" }]);
    expect((await fail(provider)).retryAfterMs).toBe(30000);
  });

  test.each(["abc", "3600", "-5", ""])("retry-after %j is ignored", async (v) => {
    const { provider } = await setup([{ status: 429, headers: { "retry-after": v }, body: "slow" }]);
    const e = await fail(provider);
    expect(e.kind).toBe("retryable");
    expect(e.retryAfterMs).toBeUndefined();
  });

  test("no retry-after header leaves retryAfterMs unset", async () => {
    const { provider } = await setup([{ status: 429, body: "slow" }]);
    expect((await fail(provider)).retryAfterMs).toBeUndefined();
  });

  test("body is the response body only, with no request or key", async () => {
    const { provider } = await setup([{ status: 500, body: "server exploded" }]);
    const e = await fail(provider, [{ role: "user", content: "REQ_MARKER_PROMPT" }]);
    expect(e.body).toBe("server exploded");
    for (const text of [e.message, e.body ?? ""]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain("REQ_MARKER_PROMPT");
    }
  });
});
