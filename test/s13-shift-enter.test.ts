import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, reverseCells, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Key = { until?: string; after?: number; send?: string; as?: string };
type Plan = { steps: Omit<Key, "as">[]; at: Record<string, number> };

const base = join(".ril", "evidence", "S13", process.env.EVIDENCE_VERSION ?? "local", "t4-shift-enter");
const cols = 100;
const rows = 46;
const term = ["TERM=xterm-256color", process.env.MIZERO_BIN!];
const left = "\x1b[D";
const shiftRight = "\x1b[1;2C";
const csiU = "\x1b[13;2u";
const tilde = "\x1b[27;2;13~";
const alt = "\x1b\r";
const rule = "─".repeat(cols);
const modesOn = "\x1b[>4;1m";
const modesOff = "\x1b[>4;0m";

const plan = (list: Key[]): Plan => ({
  steps: list.map((s) => ({ until: s.until, after: s.after, send: s.send })),
  at: Object.fromEntries(list.flatMap((s, i) => (s.as ? [[s.as, i]] : []))),
});
const press = (key: string, as?: string): Key => ({ send: key, after: 150, as });
const presses = (key: string, count: number, as?: string): Key[] => Array.from({ length: count }, (_, i) => press(key, i === count - 1 ? as : undefined));
const start: Key = { until: "❯ ", after: 400 };
const exit: Key[] = [{ send: "\x03", after: 200 }, { send: "/exit", after: 200 }, { send: "\r", after: 200 }];

const encoded = (encoding: string) =>
  plan([
    start,
    { send: "abcd", after: 200 },
    ...presses(left, 2),
    press(encoding, "midText"),
    ...presses(shiftRight, 2, "selected"),
    press(encoding, "replaced"),
    ...exit,
  ]);
const pCsiU = encoded(csiU);
const pTilde = encoded(tilde);
const pKeys = plan([
  start,
  { send: "ab", after: 200 },
  press(left),
  press("\x1b[H", "home"),
  press("\x1b[F", "end"),
  press(alt, "altEnter"),
  press("\n", "ctrlJ"),
  { send: "\r", after: 300 },
  { until: "r1 done", after: 300, as: "sent" },
  press("x"),
  ...exit,
]);
const pSlash = plan([start, { send: "/exit", after: 300 }, { send: "\r", after: 300 }]);
const pCtrlC = plan([start, { send: "\x03", after: 400 }]);
const pCtrlCText = plan([start, { send: "abc", after: 200 }, { send: "\x03", after: 200 }, { send: "\x03", after: 400 }]);

let hCsiU: H;
let hTilde: H;
let hKeys: H;
let hSlash: H;
let hCtrlC: H;
let hCtrlCText: H;
let hPrint: H;
let csiURun: D;
let tildeRun: D;
let keysRun: D;
let slashRun: D;
let ctrlCRun: D;
let ctrlCTextRun: D;
let printRun: Awaited<ReturnType<H["run"]>>;

const run = (h: H, p: Plan, timeoutMs: number) => drive(h, { bin: "env", args: term, cols, rows, steps: p.steps, timeoutMs });

beforeAll(async () => {
  hCsiU = await createHarness([]);
  hTilde = await createHarness([]);
  hKeys = await createHarness([{ text: "r1 done" }]);
  hSlash = await createHarness([]);
  hCtrlC = await createHarness([]);
  hCtrlCText = await createHarness([]);
  hPrint = await createHarness([{ text: "printed" }]);
  [csiURun, tildeRun, keysRun, slashRun, ctrlCRun, ctrlCTextRun] = await Promise.all([
    run(hCsiU, pCsiU, 25000),
    run(hTilde, pTilde, 25000),
    run(hKeys, pKeys, 25000),
    run(hSlash, pSlash, 20000),
    run(hCtrlC, pCtrlC, 20000),
    run(hCtrlCText, pCtrlCText, 20000),
  ]);
  printRun = await hPrint.run(["-p", "hello"], { timeoutMs: 15000 });
}, 150000);

const sessionDir = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
};
const keep = (h: H | undefined, out: string) => {
  const dir = h && sessionDir(h);
  mkdirSync(out, { recursive: true });
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

afterAll(async () => {
  const all: [H | undefined, string][] = [[hCsiU, "csi-u"], [hTilde, "tilde"], [hKeys, "keys"], [hSlash, "slash-exit"], [hCtrlC, "ctrlc-empty"], [hCtrlCText, "ctrlc-text"], [hPrint, "print"]];
  const errors: unknown[] = [];
  for (const [h, n] of all) {
    keep(h, join(base, n));
    await h?.cleanup(join(base, n)).catch((e) => errors.push(`${n}: ${e}`));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

const state = (r: D, p: Plan, name: string) => {
  const bytes = Buffer.from(r.stdout).subarray(0, r.marks[p.at[name]! + 1]).toString();
  const v = screen(bytes, cols, rows);
  const reverse = reverseCells(bytes, cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  const bottom = v.lines.length - 2;
  expect(v.lines[bottom]).toBe(rule);
  const top = v.lines.findLastIndex((l, i) => i < bottom && l === rule);
  return { rows: v.lines.slice(top + 1, bottom), row: v.scrollback + v.cursor.row - (top + 1), col: v.cursor.col, reversed: reverse.slice(top + 1, bottom).some((r) => r.some(Boolean)) };
};
const at = (rowsText: string[], row: number, col: number) => ({ rows: rowsText, row, col, reversed: false });
const raw = (r: D) => Buffer.from(r.stdout).toString();

test("every step fired in each run", () => {
  expect([csiURun, tildeRun, keysRun, slashRun, ctrlCRun, ctrlCTextRun].map((r) => r.marks.length)).toEqual([pCsiU, pTilde, pKeys, pSlash, pCtrlC, pCtrlCText].map((p) => p.steps.length));
});

test.each([
  ["CSI 13;2u", () => csiURun, pCsiU, () => hCsiU],
  ["CSI 27;2;13~", () => tildeRun, pTilde, () => hTilde],
] as const)("%s inserts a newline at the cursor, replaces a selection and does not send", (_, get, p, getH) => {
  expect(state(get(), p, "midText")).toEqual(at(["❯ ab", "  cd"], 1, 2));
  expect(state(get(), p, "selected")).toEqual({ rows: ["❯ ab", "  cd"], row: 1, col: 4, reversed: true });
  expect(state(get(), p, "replaced")).toEqual(at(["❯ ab", "", ""], 2, 2));
  expect(getH().server.requests.length).toBe(0);
});

test("Home and End change nothing", () => {
  const before = state(keysRun, pKeys, "home");
  expect(before).toEqual(at(["❯ ab"], 0, 3));
  expect(state(keysRun, pKeys, "end")).toEqual(before);
});

test("Alt+Enter and Ctrl+J still insert a newline at the cursor", () => {
  expect(state(keysRun, pKeys, "altEnter")).toEqual(at(["❯ a", "  b"], 1, 2));
  expect(state(keysRun, pKeys, "ctrlJ")).toEqual(at(["❯ a", "", "  b"], 2, 2));
});

test("a plain CR still sends the whole text", () => {
  const m = JSON.parse(hKeys.server.requests[0].body).messages.at(-1);
  expect(typeof m.content === "string" ? m.content : m.content.map((x: { text: string }) => x.text).join("")).toBe("a\n\nb");
  expect(state(keysRun, pKeys, "sent")).toEqual(at(["❯"], 0, 2));
});

test("CSI >4;1m is written once before the first input prompt", () => {
  for (const r of [csiURun, keysRun, slashRun, ctrlCRun, ctrlCTextRun]) {
    const bytes = raw(r);
    expect(bytes.split(modesOn).length - 1).toBe(1);
    expect(bytes.indexOf(modesOn)).toBeGreaterThanOrEqual(0);
    expect(bytes.indexOf(modesOn)).toBeLessThan(bytes.indexOf("❯"));
  }
});

test("CSI >4;0m is the last write but mode switches, after /exit and after Ctrl+C", () => {
  for (const r of [slashRun, ctrlCRun, ctrlCTextRun, csiURun]) {
    const bytes = raw(r);
    expect(bytes.split(modesOff).length - 1).toBe(1);
    const tail = bytes.slice(bytes.indexOf(modesOff) + modesOff.length);
    expect(tail).toMatch(/^(\x1b\[\?[\d;]+[hl])*$/);
    expect(bytes.indexOf(modesOff)).toBeGreaterThan(bytes.lastIndexOf("\x1b[J"));
  }
});

test("a non-TTY -p run writes neither code", () => {
  expect(printRun.status).toBe(0);
  for (const text of [printRun.stdout, printRun.stderr]) {
    expect(text).not.toContain(modesOn);
    expect(text).not.toContain(modesOff);
  }
  expect(printRun.stdout).toContain("printed");
});
