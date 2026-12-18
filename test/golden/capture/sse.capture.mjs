import { expect, test } from "vitest";
import { parseSse } from "@ts/llm/sse";
import { hex, writeGolden } from "./support.mjs";

const bytes = (text) => [...Buffer.from(text, "utf8")];

async function payloadsOf(chunks) {
  const out = [];
  const source = (async function* () {
    for (const chunk of chunks) yield Uint8Array.from(chunk);
  })();
  for await (const data of parseSse(source)) out.push(data);
  return out;
}

const textChunks = (...parts) => parts.map(bytes);

test("capture sse", async () => {
  const sampleText = [
    ": keep-alive\n",
    'data: {"choices":[{"delta":{"content":"héllo €"}}]}\r\n',
    "\r\n",
    "event: ping\n",
    'data:{"a":1}\n',
    'data: {"choices":[{"delta":{"content":"😀"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"bash","arguments":""}}]}}]}\r\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"command\\":\\"ls\\"}"}}]},"finish_reason":"tool_calls"}]}\n',
    'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n',
    "data: [DONE]\n",
    "data: after\n",
  ].join("");
  const sampleBytes = bytes(sampleText);
  const whole = await payloadsOf([sampleBytes]);
  let allSplitsEqual = true;
  for (let at = 0; at <= sampleBytes.length; at++) {
    const split = await payloadsOf([sampleBytes.slice(0, at), sampleBytes.slice(at)]);
    if (JSON.stringify(split) !== JSON.stringify(whole)) allSplitsEqual = false;
  }
  const bytewise = await payloadsOf(sampleBytes.map((b) => [b]));
  expect(JSON.stringify(bytewise)).toBe(JSON.stringify(whole));
  expect(allSplitsEqual).toBe(true);

  const definitions = [
    ["single-chunk", textChunks("data: a\n\n")],
    ["crlf", textChunks("data: a\r\ndata: b\r\n")],
    ["non-data-lines", textChunks("event: x\nid: 1\n: comment\nretry: 5\ndata: y\n\n")],
    ["data-prefix-not-at-line-start", textChunks("x data: a\ndata: b\n")],
    ["no-space-after-colon", textChunks("data:z\n")],
    ["two-spaces-after-colon", textChunks("data:  two\n")],
    ["empty-data", textChunks("data:\n")],
    ["space-only-data", textChunks("data: \n")],
    ["after-done", textChunks("data: a\ndata: [DONE]\ndata: b\n")],
    ["done-without-space", textChunks("data:[DONE]\ndata: b\n")],
    ["done-then-more-chunks", textChunks("data: a\ndata: [DONE]\n", "data: b\n")],
    ["no-trailing-newline", textChunks("data: a\ndata: b")],
    ["lone-carriage-return", textChunks("data: a\rdata: b\n")],
    ["prefix-split-across-chunks", textChunks("da", "ta: q", "\n")],
    ["newline-alone-in-a-chunk", textChunks("data: q", "\n", "data: r", "\n")],
    ["crlf-split-between-cr-and-lf", textChunks("data: q\r", "\ndata: r\r\n")],
    ["empty-chunks", [[], textChunks("data: q\n")[0], []]],
    ["no-chunks", []],
    ["multibyte-split-across-chunks", bytes("data: é€😀\n").map((b) => [b])],
    ["invalid-utf8", [[...bytes("data: "), 0xff, 0xfe, ...bytes(" ok\n")]]],
    ["json-payload", textChunks('data: {"a":"b c","d":[1,2]}\n\n')],
  ];
  const cases = [];
  for (const [name, chunks] of definitions) cases.push({ name, chunksHex: chunks.map(hex), payloads: await payloadsOf(chunks) });

  writeGolden("sse", {
    sample: { bytes: hex(sampleBytes), payloads: whole, allSplitsEqual, splitCount: sampleBytes.length + 1 },
    cases,
  });
});
