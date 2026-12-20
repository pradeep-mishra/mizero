import { afterEach, expect, test } from "vitest";
import { createHarness, leftover } from "./harness";
import { drive, frames, reverseCells, screen } from "./pty";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const harness = async () => {
  const h = await createHarness();
  harnesses.push(h);
  return h;
};

test("screen wraps at the column limit", () => {
  expect(screen("abcdefghijkl", 10, 5)).toEqual({ lines: ["abcdefghij", "kl"], cursor: { row: 1, col: 2 }, cursorVisible: true, scrollback: 0 });
});

test("screen gives a wide character two columns", () => {
  expect(screen("ab中c", 10, 5)).toEqual({ lines: ["ab中c"], cursor: { row: 0, col: 5 }, cursorVisible: true, scrollback: 0 });
  expect(screen("abcdefghi中", 10, 5).lines).toEqual(["abcdefghi", "中"]);
});

test("screen erases two lines with ESC[2A ESC[J", () => {
  expect(screen("a\r\nb\r\nc\r\n\x1b[2A\x1b[J", 10, 5)).toEqual({ lines: ["a", ""], cursor: { row: 1, col: 0 }, cursorVisible: true, scrollback: 0 });
});

test("screen hides then shows the cursor", () => {
  expect(screen("\x1b[?25lx", 10, 5).cursorVisible).toBe(false);
  expect(screen("\x1b[?25lx\x1b[?25h", 10, 5).cursorVisible).toBe(true);
});

test("screen drops SGR, applies cursor moves and erases, and keeps scrolled lines", () => {
  expect(screen("\x1b[1;36mhi\x1b[22m\x1b[39m", 10, 5).lines).toEqual(["hi"]);
  expect(screen("abcdef\x1b[3D\x1b[K", 10, 5).lines).toEqual(["abc"]);
  expect(screen("abcdef\x1b[2G\x1b[2C\x08X", 10, 5).lines).toEqual(["abXdef"]);
  expect(screen("abc\x1b[2Kd", 10, 5).lines).toEqual(["   d"]);
  expect(screen("1\r\n2\r\n3\r\n4\x1b[9A", 10, 2)).toEqual({ lines: ["1", "2", "3", "4"], cursor: { row: 0, col: 1 }, cursorVisible: true, scrollback: 2 });
  expect(screen("a\x1b[9Bb", 10, 3).cursor).toEqual({ row: 2, col: 2 });
});

test("reverseCells marks cells written between SGR 7 and SGR 27, spaces and wide characters included", () => {
  const cells = reverseCells("ab\x1b[7mc 中\x1b[27md\r\n\x1b[1;7mef\x1b[0mg", 10, 5);
  const on = (row: boolean[]) => row.map((b) => (b ? "1" : "0")).join("");
  expect(on(cells[0]!)).toBe("0011110" + "000");
  expect(on(cells[1]!)).toBe("1100" + "000000");
});

test("reverseCells follows erase and cursor moves and leaves screen unchanged", () => {
  const bytes = "\x1b[7mabcd\x1b[27m\x1b[3D\x1b[K\x1b[7mZ\x1b[27m";
  expect(reverseCells(bytes, 6, 3)[0]!.join()).toBe([true, true, false, false, false, false].join());
  expect(screen(bytes, 6, 3)).toEqual({ lines: ["aZ"], cursor: { row: 0, col: 2 }, cursorVisible: true, scrollback: 0 });
});

test("screen and reverseCells swallow a CSI with the > prefix and never read it as SGR", () => {
  expect(screen("a\x1b[>4;1mb\x1b[>4;0m", 10, 5)).toEqual({ lines: ["ab"], cursor: { row: 0, col: 2 }, cursorVisible: true, scrollback: 0 });
  const cells = reverseCells("\x1b[7ma\x1b[>4;0mb\x1b[27mc", 10, 5);
  expect(cells[0]!.slice(0, 3)).toEqual([true, true, false]);
});

test("drive runs bash in a pty, resizes it and reads the termios state after exit", async () => {
  const h = await harness();
  const r = await drive(h, {
    bin: "bash",
    args: ["--norc", "--noprofile", "-i"],
    cols: 40,
    rows: 10,
    timeoutMs: 8000,
    steps: [
      { until: "$ ", send: "stty size\r" },
      { until: "$ ", cols: 60, rows: 12 },
      { send: "stty size\r" },
      { until: "12 60", send: "exit\r" },
    ],
  });
  expect(r.timedOut).toBe(false);
  expect(r.marks).toHaveLength(4);
  expect(r.stdout.slice(r.marks[0], r.marks[1])).toContain("10 40");
  expect(r.stdout.slice(r.marks[2], r.marks[3])).toContain("12 60");
  expect(r.exit).toBe(0);
  expect(r.icanon).toBe(true);
  expect(typeof r.echo).toBe("boolean");
}, 15000);

test("drive counts a step's after from when its until text first appears, so a slow start is not snapshotted mid-output", async () => {
  const h = await harness();
  const r = await drive(h, {
    bin: "bash",
    args: ["-c", "sleep 0.5; printf READY; sleep 0.3; printf -- -DONE; sleep 1"],
    cols: 40,
    rows: 10,
    timeoutMs: 8000,
    steps: [{ until: "READY", after: 600 }],
  });
  expect(r.marks).toHaveLength(1);
  expect(r.stdout.slice(0, r.marks[0])).toContain("READY-DONE");
}, 15000);

test("an until step after a zero-wait until finds text that arrived in the same read", async () => {
  const h = await harness();
  const r = await drive(h, { bin: "/bin/sh", args: ["-c", "printf 'one two three'; sleep 30"], cols: 40, rows: 10, timeoutMs: 3000, steps: [{ until: "one" }, { until: "two" }, { until: "three", after: 100 }] });
  expect(r.marks).toHaveLength(3);
}, 30000);

test("an until step after an until step that sent a key does not match text printed before the key", async () => {
  const h = await harness();
  const r = await drive(h, { bin: "/bin/sh", args: ["-c", "printf 'A B '; read x; sleep 1; printf late-B; sleep 30"], cols: 40, rows: 10, timeoutMs: 5000, steps: [{ until: "A", send: "x\n" }, { until: "B" }] });
  expect(r.marks).toHaveLength(2);
  expect(Buffer.from(r.stdout).subarray(0, r.marks[1]).toString()).toContain("late-B");
}, 30000);

test("drive ends at its deadline and kills the child when the awaited text never appears", async () => {
  const h = await harness();
  const r = await drive(h, { bin: "/bin/sh", args: ["-c", h.marker], cols: 40, rows: 10, timeoutMs: 500, steps: [{ until: "never-printed" }] });
  expect(r.elapsedMs).toBeGreaterThanOrEqual(1400);
  expect(r.elapsedMs).toBeLessThan(4000);
  expect(r.timedOut).toBe(false);
  expect(r.marks).toEqual([]);
  expect(r.exit).not.toBe(0);
  expect(leftover(h.marker)).toBe(false);
}, 10000);

const filled = "a\r\nb\r\nc\r\nd\r\ne\x1b[3A";

test("screen CSI L inserts a blank line at the cursor row and pushes the bottom row off", () => {
  expect(screen(`${filled}\x1b[L`, 10, 5).lines).toEqual(["a", "", "b", "c", "d"]);
  expect(screen(`${filled}\x1b[2L`, 10, 5).lines).toEqual(["a", "", "", "b", "c"]);
});

test("screen CSI M deletes lines at the cursor row and pulls blank rows in", () => {
  expect(screen(`${filled}\x1b[M`, 10, 5).lines.slice(0, 4)).toEqual(["a", "c", "d", "e"]);
  expect(screen(`${filled}\x1b[2M`, 10, 5).lines.slice(0, 3)).toEqual(["a", "d", "e"]);
  expect(screen(`${filled}\x1b[2M`, 10, 5).lines.slice(3).join("")).toBe("");
});

test("screen leaves the cursor on the last cell after a row exactly window wide", () => {
  expect(screen("abcdefghij", 10, 5)).toMatchObject({ lines: ["abcdefghij"], cursor: { row: 0, col: 9 } });
});

test("screen starts the next row with the character printed after a full row", () => {
  expect(screen("abcdefghijk", 10, 5)).toMatchObject({ lines: ["abcdefghij", "k"], cursor: { row: 1, col: 1 } });
});

test("screen erase to end on a pending wrap clears the last cell", () => {
  expect(screen("abcdefghij\x1b[K", 10, 5).lines).toEqual(["abcdefghi"]);
});

test("screen reports the scrollback length", () => {
  expect(screen("1\r\n2\r\n3\r\n4", 10, 2).scrollback).toBe(2);
  expect(screen("1\r\n2", 10, 5).scrollback).toBe(0);
});

test("frames splits a recording at the sync markers and keeps outside bytes as their own item", () => {
  const rec = "pre\x1b[?2026hA\x1b[1mB\x1b[?2026lmid\x1b[?2026hC\x1b[?2026l";
  expect(frames(rec)).toEqual(["pre", "A\x1b[1mB", "mid", "C"]);
  expect(frames("\x1b[?2026hX\x1b[?2026l")).toEqual(["X"]);
});

test("drive returns a chunk list of ascending byte offsets ending at the recording length", async () => {
  const h = await harness();
  const r = await drive(h, { bin: "/bin/sh", args: ["-c", "echo first; sleep 0.3; echo second"], cols: 40, rows: 10, timeoutMs: 5000, steps: [{ until: "second" }] });
  expect(r.chunks.length).toBeGreaterThanOrEqual(2);
  const offsets = r.chunks.map((c: number[]) => c[0]);
  expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
  expect(offsets.at(-1)).toBe(Buffer.byteLength(r.stdout));
  expect(r.chunks.every((c: number[]) => typeof c[1] === "number")).toBe(true);
}, 15000);

test("screen CSI L on a screen that is not full keeps blank rows as screen rows", () => {
  const s = screen("a\r\nb\r\n\r\n\x1b[3A\x1b[L", 10, 5);
  expect(s.lines).toEqual(["", "a", "b", "", ""]);
  expect(s.scrollback).toBe(0);
});

test("drive fails with a clear timeout message when the driver is killed before it reports", async () => {
  const h = await createHarness();
  const error = await drive(h, { bin: "true", args: [], cols: 80, rows: 24, timeoutMs: -29999, steps: [] }).then(
    () => undefined,
    (e: Error) => e,
  );
  await h.cleanup().catch(() => {});
  expect(error).toBeInstanceOf(Error);
  expect(error!.message).toMatch(/pty driver/);
  expect(error!.message).toMatch(/timed out/);
  expect(error!.message).not.toMatch(/JSON|Unexpected token/);
});

test("drive fails with a clear message, not a JSON parse error, when the driver crashes", async () => {
  const h = await harness();
  const broken = { bin: "true", args: [], cols: 80, rows: 24, timeoutMs: 1000 } as unknown as Parameters<typeof drive>[1];
  const error = await drive(h, broken).then(
    () => undefined,
    (e: Error) => e,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error!.message).toMatch(/pty driver/);
  expect(error!.message).not.toMatch(/JSON|Unexpected token/);
});

test("a send step with echo holds the next step until the echo has arrived and gone quiet", async () => {
  const h = await harness();
  const r = await drive(h, {
    bin: "/bin/sh",
    args: ["-c", "sleep 0.4; cat"],
    cols: 40,
    rows: 10,
    timeoutMs: 10000,
    steps: [{ send: "abc", echo: 50 }, { send: "def", echo: 50 }, { after: 0 }],
  });
  const seen = (mark: number) => Buffer.from(r.stdout).subarray(0, r.marks[mark]).toString();
  expect(r.marks).toHaveLength(3);
  expect(seen(1)).toContain("abc");
  expect(seen(1)).not.toContain("def");
  expect(seen(2)).toContain("def");
});
