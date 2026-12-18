import { StringDecoder } from "node:string_decoder";
import { expect, test } from "vitest";
import { decode } from "@ts/tui/terminal";
import { hex, writeGolden } from "./support.mjs";

const named = [
  "\r",
  "\x7f",
  "\x03",
  "\x0f",
  "\x1b\r",
  "\n",
  "\x1b[A",
  "\x1bOA",
  "\x1b[B",
  "\x1bOB",
  "\x1b[C",
  "\x1bOC",
  "\x1b[D",
  "\x1bOD",
  "\x1b[3~",
  "\x1b[1;2A",
  "\x1b[1;2B",
  "\x1b[1;2C",
  "\x1b[1;2D",
  "\x1b[13;2u",
  "\x1b[27;2;13~",
  "\x1b[13;3u",
  "\x1b[27;3;13~",
  "\x1b[106;5u",
  "\x1b[27;5;106~",
  "\x1b[99;5u",
  "\x1b[27;5;99~",
  "\x1b[111;5u",
  "\x1b[27;5;111~",
];

const pastes = ["\x1b[200~a\rb\r\nc\x1b[201~", "\x1b[200~line one\nline two\r\nline three\x1b[201~", "\x1b[200~a\x1b[b[\x1b[201~", "\x1b[200~é字\r\n👍🏽\x1b[201~"];
const oscs = ["\x1b]11;rgb:ffff/ffff/ffff\x07", "\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\"];
const texts = ["ab", "é字", "日本語 text", "👍🏽 ok", "e\u0301x", "a🙂b"];
const controls = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).filter((text) => text !== "\x1b" && !named.includes(text));
const others = [
  "a\rb",
  "a\nb",
  "x\x1b[Zy",
  "\x1bOP",
  "\x1b[H",
  "\x1b[F",
  "\x1bb",
  "\x1bf",
  "x\x1bby\x1bfz",
  "a\x1b[13;2ub\x1b[27;2;13~c",
  "hi\x1b[Dthere\x7f\r",
  "\x1b",
  "ab\x1b",
  "\x1b[",
  "\x1b[1;2",
  "\x1bO",
  "x\x1b[200~ab",
  "\x1b]11;rgb:00",
  "\x1b]hi\r\x03",
];

const reads = (chunks) => {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  let fed = 0;
  let decoded = 0;
  return chunks.map((chunk) => {
    fed += chunk.length;
    const text = decoder.write(chunk);
    decoded += Buffer.byteLength(text);
    const result = decode(rest + text);
    rest = result.rest;
    const pending = Buffer.concat(chunks).subarray(decoded, fed);
    return { keys: result.keys, tail: hex(Buffer.concat([Buffer.from(rest), pending])) };
  });
};

const textOf = (keys) => keys.filter((key) => key.kind === "text").map((key) => key.text).join("");

test("capture terminal", () => {
  const whole = [...named, ...pastes, ...oscs, ...texts, ...controls, ...others].map((input) => ({ input, ...decode(input) }));
  for (const input of named) expect(whole.find((c) => c.input === input).keys).toHaveLength(1);

  const splits = [];
  for (const input of [...named, ...pastes, ...oscs, ...texts]) {
    const bytes = Buffer.from(input);
    const unsplit = decode(input).keys;
    for (let at = 1; at < bytes.length; at++) {
      const chunks = [bytes.subarray(0, at), bytes.subarray(at)];
      const steps = reads(chunks);
      const keys = steps.flatMap((step) => step.keys);
      expect(steps.at(-1).tail).toBe("");
      if (texts.includes(input)) expect(textOf(keys)).toBe(input);
      else expect(keys).toEqual(unsplit);
      splits.push({ chunks: chunks.map(hex), steps });
    }
  }

  const byteByByte = (text) => [...Buffer.from(text)].map((byte) => Buffer.from([byte]));
  const sequences = [
    ...[
      ["\x1b]", "h", "i", "\r", "\x03"],
      ["\x1b]", "ab", "\r"],
      ["\x1b]11;rgb:00", "\r", "\x03"],
      ["\x1b", "[A"],
      ["\x1b[", "D"],
      ["x\x1b[200~ab", "c\rd\x1b[201~y"],
    ].map((parts) => parts.map((part) => Buffer.from(part))),
    byteByByte("é字🙂"),
    byteByByte("\x1b[27;2;13~"),
    byteByByte("\x1b[200~a\r\nb\x1b[201~"),
  ];
  const sequenceReads = sequences.map((chunks) => ({ chunks: chunks.map(hex), steps: reads(chunks) }));
  expect(textOf(sequenceReads[6].steps.flatMap((step) => step.keys))).toBe("é字🙂");

  writeGolden("terminal", { decode: whole, splits, sequences: sequenceReads });
});
