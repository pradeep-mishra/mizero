import { spawnSync } from "node:child_process";
import { afterEach, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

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
  expect(screen("abcdefghijkl", 10, 5)).toEqual({ lines: ["abcdefghij", "kl"], cursor: { row: 1, col: 2 }, cursorVisible: true });
});

test("screen gives a wide character two columns", () => {
  expect(screen("ab中c", 10, 5)).toEqual({ lines: ["ab中c"], cursor: { row: 0, col: 5 }, cursorVisible: true });
  expect(screen("abcdefghi中", 10, 5).lines).toEqual(["abcdefghi", "中"]);
});

test("screen erases two lines with ESC[2A ESC[J", () => {
  expect(screen("a\r\nb\r\nc\r\n\x1b[2A\x1b[J", 10, 5)).toEqual({ lines: ["a", ""], cursor: { row: 1, col: 0 }, cursorVisible: true });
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
  expect(screen("1\r\n2\r\n3\r\n4\x1b[9A", 10, 2)).toEqual({ lines: ["1", "2", "3", "4"], cursor: { row: 0, col: 1 }, cursorVisible: true });
  expect(screen("a\x1b[9Bb", 10, 3).cursor).toEqual({ row: 2, col: 2 });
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

test("drive ends at timeoutMs and kills the child when the awaited text never appears", async () => {
  const h = await harness();
  const t0 = Date.now();
  const r = await drive(h, { bin: "/bin/sh", args: ["-c", h.marker], cols: 40, rows: 10, timeoutMs: 500, steps: [{ until: "never-printed" }] });
  expect(Date.now() - t0).toBeLessThan(3000);
  expect(r.timedOut).toBe(false);
  expect(r.marks).toEqual([]);
  expect(r.exit).not.toBe(0);
  expect(spawnSync("pgrep", ["-f", h.marker]).status).toBe(1);
}, 10000);
