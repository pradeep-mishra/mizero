import { describe, expect, test } from "vitest";

async function decode(text: string) {
  return (await import("../src/tui/terminal")).decode(text);
}

const t = (text: string) => ({ kind: "text", text });
const enter = { kind: "enter" };
const backspace = { kind: "backspace" };
const ctrlC = { kind: "ctrl-c" };
const up = { kind: "up" };
const down = { kind: "down" };
const done = (...keys: object[]) => ({ keys, rest: "" });

describe("decode", () => {
  test("printable run is one text key", async () => {
    expect(await decode("ab")).toEqual(done(t("ab")));
  });

  test("CR splits text around Enter", async () => {
    expect(await decode("a\rb")).toEqual(done(t("a"), enter, t("b")));
  });

  test("DEL is Backspace", async () => {
    expect(await decode("\x7f")).toEqual(done(backspace));
  });

  test("ETX is Ctrl+C", async () => {
    expect(await decode("\x03")).toEqual(done(ctrlC));
  });

  test("non-ASCII text stays one text key", async () => {
    expect(await decode("é字")).toEqual(done(t("é字")));
  });

  test("CSI right arrow gives nothing", async () => {
    expect(await decode("\x1b[C")).toEqual(done());
  });

  test("SS3 function key gives nothing", async () => {
    expect(await decode("\x1bOP")).toEqual(done());
  });

  test("escape sequence inside text is dropped whole", async () => {
    expect(await decode("x\x1b[Cy")).toEqual(done(t("x"), t("y")));
  });

  test("other control bytes give nothing", async () => {
    const others = [0, 1, 2, 4, 5, 6, 7, 8, 9, 11, 12, 14, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 28, 29, 30, 31];
    for (const c of others) expect([c, await decode(String.fromCharCode(c))]).toEqual([c, done()]);
  });

  test("t4: SI (0x0f) is one ctrl-o key", async () => {
    expect(await decode("\x0f")).toEqual(done({ kind: "ctrl-o" }));
  });

  test("t5: ESC CR is one alt-enter key", async () => {
    expect(await decode("\x1b\r")).toEqual(done({ kind: "alt-enter" }));
  });

  test("t3: Ctrl+J (LF) is one alt-enter key", async () => {
    expect(await decode("\n")).toEqual(done({ kind: "alt-enter" }));
    expect(await decode("a\nb")).toEqual(done(t("a"), { kind: "alt-enter" }, t("b")));
  });

  test("t5: CSI A and SS3 A are up", async () => {
    expect(await decode("\x1b[A")).toEqual(done(up));
    expect(await decode("\x1bOA")).toEqual(done(up));
  });

  test("t5: CSI B and SS3 B are down", async () => {
    expect(await decode("\x1b[B")).toEqual(done(down));
    expect(await decode("\x1bOB")).toEqual(done(down));
  });

  test("t5: a bracketed paste is one paste key with CR and CRLF as newlines", async () => {
    expect(await decode("\x1b[200~a\rb\r\nc\x1b[201~")).toEqual(done({ kind: "paste", text: "a\nb\nc" }));
  });

  test("t5: a paste split over two inputs is held as rest until its end marker", async () => {
    const first = await decode("x\x1b[200~ab");
    expect(first).toEqual({ keys: [t("x")], rest: "\x1b[200~ab" });
    expect(await decode(first.rest + "c\rd\x1b[201~y")).toEqual(done({ kind: "paste", text: "abc\nd" }, t("y")));
  });

  test("t5: a paste holding ESC and a lone '[' keeps both bytes", async () => {
    expect(await decode("\x1b[200~a\x1b[b[\x1b[201~")).toEqual(done({ kind: "paste", text: "a\x1b[b[" }));
  });

  test("t6: a lone ESC is held as unfinished rest with no key", async () => {
    expect(await decode("\x1b")).toEqual({ keys: [], rest: "\x1b" });
    expect(await decode("ab\x1b")).toEqual({ keys: [t("ab")], rest: "\x1b" });
  });

  test("t6: a held ESC decoded with the next chunk is still an arrow", async () => {
    const first = await decode("\x1b");
    expect(await decode(first.rest + "[A")).toEqual(done(up));
  });
});
