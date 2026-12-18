import { describe, expect, test } from "vitest";

const enc = new TextEncoder();

async function collect(chunks: Uint8Array[]): Promise<string[]> {
  async function* src() {
    for (const c of chunks) yield c;
  }
  const { parseSse } = await import("../src-ts/llm/sse.js");
  const out: string[] = [];
  for await (const p of parseSse(src())) out.push(p);
  return out;
}

function splitAt(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
  const edges = [0, ...cuts, bytes.length];
  return edges.slice(1).map((e, i) => bytes.slice(edges[i], e));
}

const a = '{"choices":[{"delta":{"content":"hel lo"}}]}';
const b = '{"choices":[{"delta":{"content":"wörld"}}]}';
const stream = `data: ${a}\n\ndata: ${b}\n\ndata: [DONE]\n\n`;
const bytes = enc.encode(stream);
const expected = [a, b];

describe("parseSse", () => {
  test("unsplit stream gives the payloads and stops at [DONE]", async () => {
    expect(await collect([bytes])).toEqual(expected);
  });

  test("split inside a data: line gives the same payloads", async () => {
    const cut = stream.indexOf("data:") + 3;
    expect(await collect(splitAt(bytes, [cut]))).toEqual(expected);
  });

  test("split inside a JSON string gives the same payloads", async () => {
    const cut = enc.encode(stream.slice(0, stream.indexOf("hel lo") + 3)).length;
    expect(await collect(splitAt(bytes, [cut]))).toEqual(expected);
  });

  test("split between the two newlines gives the same payloads", async () => {
    const cut = enc.encode(stream.slice(0, stream.indexOf("\n\n") + 1)).length;
    expect(await collect(splitAt(bytes, [cut]))).toEqual(expected);
  });

  test("split inside a multi-byte character gives the same payloads", async () => {
    const cut = enc.encode(stream.slice(0, stream.indexOf("ö"))).length + 1;
    expect(await collect(splitAt(bytes, [cut]))).toEqual(expected);
  });

  test("one byte at a time gives the same payloads", async () => {
    const chunks = Array.from(bytes, (_, i) => bytes.slice(i, i + 1));
    expect(await collect(chunks)).toEqual(expected);
  });

  test("stops at [DONE] and ignores what follows", async () => {
    const more = enc.encode(`${stream}data: ${a}\n\n`);
    expect(await collect([more])).toEqual(expected);
  });

  test("a stream with no [DONE] ends cleanly with its payloads", async () => {
    const open = enc.encode(`data: ${a}\n\ndata: ${b}\n\n`);
    expect(await collect([open])).toEqual(expected);
  });

  test("an empty stream ends cleanly with no payloads", async () => {
    expect(await collect([])).toEqual([]);
  });
});
