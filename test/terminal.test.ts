import { describe, expect, test } from "vitest";

async function decode(text: string) {
  return (await import("../src-ts/tui/terminal")).decode(text);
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

  test("CSI right arrow is a right key", async () => {
    expect(await decode("\x1b[C")).toEqual(done({ kind: "right" }));
  });

  test("SS3 function key gives nothing", async () => {
    expect(await decode("\x1bOP")).toEqual(done());
  });

  test("escape sequence inside text is dropped whole", async () => {
    expect(await decode("x\x1b[Zy")).toEqual(done(t("x"), t("y")));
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

  test("t4: Shift+Enter in both encodings is one shift-enter key", async () => {
    const shiftEnter = { kind: "shift-enter" };
    expect(await decode("\x1b[13;2u")).toEqual(done(shiftEnter));
    expect(await decode("\x1b[27;2;13~")).toEqual(done(shiftEnter));
    expect(await decode("a\x1b[13;2ub\x1b[27;2;13~c")).toEqual(done(t("a"), shiftEnter, t("b"), shiftEnter, t("c")));
  });

  test("t4: Home and End give nothing", async () => {
    expect(await decode("\x1b[H")).toEqual(done());
    expect(await decode("\x1b[F")).toEqual(done());
  });

  test("t4: Option+Left and Option+Right (ESC b, ESC f) give no key and no text", async () => {
    expect(await decode("\x1bb")).toEqual(done());
    expect(await decode("\x1bf")).toEqual(done());
    expect(await decode("x\x1bby\x1bfz")).toEqual(done(t("x"), t("y"), t("z")));
  });

  test("t4: keys a terminal re-encodes under modifyOtherKeys still work: Alt+Enter, Ctrl+J, Ctrl+C, Ctrl+O", async () => {
    const altEnter = { kind: "alt-enter" };
    for (const text of ["\x1b[27;3;13~", "\x1b[13;3u", "\x1b[27;5;106~", "\x1b[106;5u"]) expect([text, await decode(text)]).toEqual([text, done(altEnter)]);
    for (const text of ["\x1b[27;5;99~", "\x1b[99;5u"]) expect([text, await decode(text)]).toEqual([text, done(ctrlC)]);
    for (const text of ["\x1b[27;5;111~", "\x1b[111;5u"]) expect([text, await decode(text)]).toEqual([text, done({ kind: "ctrl-o" })]);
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

describe("decode as separate reads, the way startTerminal feeds it", () => {
  const feed = async (chunks: string[]) => {
    let rest = "";
    const steps: { kinds: string[]; text: string }[] = [];
    const all: { kind: string; text?: string }[] = [];
    for (const chunk of chunks) {
      const d = await decode(rest + chunk);
      rest = d.rest;
      all.push(...d.keys);
      steps.push({ kinds: all.map((k) => k.kind), text: all.filter((k) => k.kind === "text").map((k) => (k as { text: string }).text).join("") });
    }
    return { steps, all, rest };
  };

  test("Alt+] then h, i, Enter, Ctrl-C as separate reads delivers h, i, Enter and Ctrl-C promptly and holds nothing", async () => {
    const { steps, all, rest } = await feed(["\x1b]", "h", "i", "\r", "\x03"]);
    expect(steps[1]!.text.endsWith("h")).toBe(true);
    expect(steps[2]!.text.replace(/^\]/, "")).toBe("hi");
    expect(steps[3]!.kinds.includes("enter")).toBe(true);
    expect(steps[4]!.kinds.at(-1)).toBe("ctrl-c");
    expect(all.filter((k) => k.kind === "text").map((k) => k.text).join("").replace(/^\]/, "")).toBe("hi");
    expect(rest).toBe("");
  });

  test("Esc and ] in one read, then typing in later reads, is delivered at once", async () => {
    const { steps, rest } = await feed(["\x1b]", "ab", "\r"]);
    expect(steps[1]!.text.replace(/^\]/, "")).toBe("ab");
    expect(steps[2]!.kinds.at(-1)).toBe("enter");
    expect(rest).toBe("");
  });

  test("Esc, ] and the typing in one read gives the text, Enter and Ctrl-C with nothing held", async () => {
    const d = await decode("\x1b]hi\r\x03");
    expect(d.rest).toBe("");
    expect(d.keys.at(-2)).toEqual(enter);
    expect(d.keys.at(-1)).toEqual(ctrlC);
    expect(d.keys.filter((k) => k.kind === "text").map((k) => (k as { text: string }).text).join("").replace(/^\]/, "")).toBe("hi");
  });

  test("an OSC 11 reply prefix followed by a byte that cannot continue it releases the held bytes and the key", async () => {
    const { steps, rest } = await feed(["\x1b]11;rgb:00", "\r", "\x03"]);
    expect(steps[1]!.kinds.includes("enter")).toBe(true);
    expect(steps[2]!.kinds.at(-1)).toBe("ctrl-c");
    expect(rest).toBe("");
  });
});
