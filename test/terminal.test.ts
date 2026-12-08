import { describe, expect, test } from "vitest";

async function decode(text: string) {
  return (await import("../src/tui/terminal")).decode(text);
}

const t = (text: string) => ({ kind: "text", text });
const enter = { kind: "enter" };
const backspace = { kind: "backspace" };
const ctrlC = { kind: "ctrl-c" };

describe("decode", () => {
  test("printable run is one text key", async () => {
    expect(await decode("ab")).toEqual([t("ab")]);
  });

  test("CR splits text around Enter", async () => {
    expect(await decode("a\rb")).toEqual([t("a"), enter, t("b")]);
  });

  test("DEL is Backspace", async () => {
    expect(await decode("\x7f")).toEqual([backspace]);
  });

  test("ETX is Ctrl+C", async () => {
    expect(await decode("\x03")).toEqual([ctrlC]);
  });

  test("non-ASCII text stays one text key", async () => {
    expect(await decode("é字")).toEqual([t("é字")]);
  });

  test("CSI arrow gives nothing", async () => {
    expect(await decode("\x1b[A")).toEqual([]);
  });

  test("SS3 function key gives nothing", async () => {
    expect(await decode("\x1bOP")).toEqual([]);
  });

  test("lone ESC gives nothing", async () => {
    expect(await decode("\x1b")).toEqual([]);
  });

  test("escape sequence inside text is dropped whole", async () => {
    expect(await decode("x\x1b[Ay")).toEqual([t("x"), t("y")]);
  });

  test("other control bytes give nothing", async () => {
    const others = [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 28, 29, 30, 31];
    for (const c of others) expect([c, (await decode(String.fromCharCode(c))).length]).toEqual([c, 0]);
  });
});
