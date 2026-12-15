import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S11", process.env.EVIDENCE_VERSION ?? "local", "t6-modes");
const bin = process.env.MIZERO_BIN!;
const message = "fix the failing parse test";
const turn = [{ until: "❯ ", after: 400 }, { send: message }, { after: 300, send: "\r" }, { until: "reply done", after: 600 }];

const hs: H[] = [];
let colour: D;
let plain: D;
let quit: D;

const run = async (env: string[], steps: object[], script = [{ text: "reply done" }]) => {
  const h = await createHarness(script);
  hs.push(h);
  return drive(h, { bin: "env", args: ["TERM=xterm-256color", ...env, bin], cols: 100, rows: 30, timeoutMs: 15000, steps });
};

beforeAll(async () => {
  colour = await run([], [...turn, { after: 200, cols: 60 }, { after: 400 }]);
  plain = await run(["NO_COLOR=1"], turn);
  quit = await run([], [{ until: "❯ ", after: 400, send: "\x03" }, { after: 600 }], []);
}, 90000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) {
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    if (dir) {
      mkdirSync(join(base, String(i)), { recursive: true });
      for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, String(i), f));
    }
    await h.cleanup(join(base, String(i)));
  }
}, 60000);

test("no recording holds the alternate screen or a mouse mode", () => {
  for (const r of [colour, plain, quit]) for (const mode of ["?1049h", "?1000h", "?1002h", "?1003h", "?1006h"]) expect(r.stdout).not.toContain(`\x1b[${mode}`);
});

test("modifyOtherKeys is set once before the first prompt and reset last at exit, in every interactive recording", () => {
  for (const r of [colour, plain, quit]) {
    expect(r.stdout.split("\x1b[>4;1m").length - 1).toBe(1);
    expect(r.stdout.indexOf("\x1b[>4;1m")).toBeLessThan(r.stdout.indexOf("❯"));
  }
  const tail = quit.stdout.slice(quit.stdout.indexOf("\x1b[>4;0m") + "\x1b[>4;0m".length);
  expect(quit.stdout.split("\x1b[>4;0m").length - 1).toBe(1);
  expect(tail).toMatch(/^(\x1b\[\?[\d;]+[hl])*$/);
});

test("under NO_COLOR=1 no SGR code is written and the bar row still starts with ❯ at column 0", () => {
  expect(plain.stdout).not.toMatch(/\x1b\[[\d;]*m/);
  const v = screen(Buffer.from(plain.stdout).toString(), 100, 30);
  expect(v.lines.filter((l) => l === "❯ " + message)).toHaveLength(1);
});

test("Ctrl+C on empty input erases the strip, restores cooked mode, shows the cursor and exits 0", () => {
  const v = screen(Buffer.from(quit.stdout).toString(), 100, 30);
  expect(v.lines.filter((l) => l.trim() !== "")).toEqual([]);
  expect(v.cursorVisible).toBe(true);
  expect(quit.icanon).toBe(true);
  expect(quit.echo).toBe(true);
  expect(quit.exit).toBe(0);
});
