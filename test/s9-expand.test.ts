import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Cell = { t: string; s: string };
type Spec = { until?: string; after?: number; send?: string };
type Run = { h: H; r: D; steps: Spec[] };

const base = join(".ril", "evidence", "S9", process.env.EVIDENCE_VERSION ?? "local", "t2");
const cols = 100;
const rows = 46;
const ctrlO = "\x0f";
const thinking = "Plan: read the parser first, then run the failing test.";
const wordsLine = Array.from({ length: 20 }, (_, i) => `word${String(i).padStart(2, "0")}xx`).join(" ");
const longPath = `/${"p".repeat(119)}`;
const printer = "cat rows.txt";
const fillRows = (h: H) => writeFileSync(join(h.work, "rows.txt"), `short row\n${wordsLine}\n${longPath}\n`);
const start: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }];
const finish: Spec[] = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const sixLetter = Array.from({ length: 13 }, (_, i) => `abc${String(i).padStart(3, "0")}`);
const exactRow = `${sixLetter.join(" ")} lastone`;
const wrapTail = "tail. after wrap";
const wait: Spec = { until: "zzanswer", after: 600 };
const call = (id: string, args: object) => ({ id, name: "bash", arguments: JSON.stringify(args) });
const twoCalls = (): Step[] => [
  { reasoning: thinking, toolCalls: [call("c1", { command: printer, description: "Print rows" }), call("c2", { command: "echo oops; false", description: "Fail" })] },
  { text: "zzanswer" },
];

const hs: H[] = [];
const go = async (script: Step[], steps: Spec[], arrange?: (h: H) => void): Promise<Run> => {
  const h = await createHarness(script);
  hs.push(h);
  arrange?.(h);
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, timeoutMs: 40000, steps });
  return { h, r, steps };
};

let two: Run;
let triple: Run;
let killed: Run;
let going: Run;
let empty: Run;
let wrapped: Run;

beforeAll(async () => {
  two = await go(twoCalls(), [...start, wait, { send: ctrlO, after: 100 }, { after: 700 }, { send: ctrlO }, { after: 500 }, ...finish], fillRows);
  triple = await go(twoCalls(), [...start, wait, { send: ctrlO }, { send: ctrlO }, { send: ctrlO }, { after: 800 }, ...finish], fillRows);
  const slow: Step = {};
  const noReasoning = await createHarness([slow, { text: "zzanswer" }]);
  hs.push(noReasoning);
  Object.assign(slow, { toolCalls: [call("c1", { command: noReasoning.marker, description: "Wait", timeout_s: 1 })] });
  const killedSteps = [...start, { until: "zzanswer", after: 1000 }, { send: ctrlO, after: 100 }, { after: 700 }, ...finish];
  killed = { h: noReasoning, steps: killedSteps, r: await drive(noReasoning, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, timeoutMs: 40000, steps: killedSteps }) };
  const busy: Step = {};
  const running = await createHarness([busy, { text: "zzanswer" }]);
  hs.push(running);
  Object.assign(busy, { reasoning: "ponder", toolCalls: [call("c1", { command: running.marker, description: "Wait", timeout_s: 1 })] });
  const goingSteps = [...start, { until: "running sleep" }, { after: 200, send: ctrlO }, { after: 400 }, { until: "zzanswer", after: 700 }, ...finish];
  going = { h: running, steps: goingSteps, r: await drive(running, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, timeoutMs: 40000, steps: goingSteps }) };
  wrapped = await go([{ reasoning: `${exactRow} ${wrapTail}`, text: "zzanswer" }], [...start, wait, { send: ctrlO, after: 100 }, { after: 700 }, ...finish]);
  empty = await go([{ text: "zzanswer" }], [...start, wait, { send: ctrlO, after: 100 }, { after: 700 }, ...finish]);
}, 240000);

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

const styled = (bytes: string) => {
  const buf: Cell[][] = [[]];
  let top = 0;
  let y = 0;
  let x = 0;
  let on = new Set<string>();
  const down = () => {
    y++;
    buf[y] ??= [];
    if (y - top >= rows) top++;
  };
  for (const [t, params = "", cmd] of bytes.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])|[\s\S]/gu)) {
    const n = Number(params) || 1;
    const xe = Math.min(x, cols - 1);
    if (cmd === "m" && !params.startsWith(">")) {
      for (const c of params === "" ? ["0"] : params.split(";")) {
        if (c === "0") on = new Set();
        else if (c === "22") (on.delete("1"), on.delete("2"));
        else if (c === "39") on = new Set([...on].filter((k) => !/^(3|9)\d$/.test(k)));
        else if (c === "49") on = new Set([...on].filter((k) => !/^10\d$/.test(k)));
        else on.add(c);
      }
    } else if (cmd === "A") y = Math.max(top, y - n);
    else if (cmd === "B") for (let i = 0; i < n && y < top + rows - 1; i++) down();
    else if (cmd === "C") x = Math.min(cols - 1, x + n);
    else if (cmd === "D") x = Math.max(0, xe - n);
    else if (cmd === "G") x = Math.min(cols - 1, n - 1);
    else if (cmd === "K") buf[y]!.length = params === "2" ? 0 : Math.min(xe, buf[y]!.length);
    else if (cmd === "L") {
      buf.splice(y, 0, ...Array.from({ length: n }, () => []));
      buf.length = Math.min(buf.length, top + rows);
    } else if (cmd === "M") buf.splice(y, n);
    else if (cmd === "J") {
      buf[y]!.length = Math.min(xe, buf[y]!.length);
      buf.length = y + 1;
    } else if (cmd) continue;
    else if (t === "\r") x = 0;
    else if (t === "\n") down();
    else if (t === "\b") x = Math.max(0, x - 1);
    else {
      const w = stringWidth(t);
      if (!w) continue;
      if (x + w > cols) {
        x = 0;
        down();
      }
      buf[y]![x] = { t, s: [...on].sort().join(";") };
      if (w === 2) buf[y]![x + 1] = { t: "", s: "" };
      x += w;
    }
  }
  return buf.map((row) => Array.from(row, (c) => c ?? { t: " ", s: "" }));
};

const text = (row: Cell[]) => row.map((c) => c.t).join("").trimEnd();
const at = (c: Run, mark?: number) => {
  const cells = styled(Buffer.from(c.r.stdout).subarray(0, mark === undefined ? undefined : c.r.marks[mark]).toString());
  while (cells.length && !text(cells.at(-1)!)) cells.pop();
  return cells;
};
const codes = (c: Cell) => c.s.split(";");
const dim = (cells: Cell[]) => cells.filter((c) => c.t.trim()).every((c) => codes(c).includes("2") && !codes(c).includes("1"));
const committed = (ls: string[]) => {
  const rowsOnly = ls.slice(0, -4);
  while (rowsOnly.length && rowsOnly.at(-1) === "") rowsOnly.pop();
  return rowsOnly;
};
const exitRow = (n: number) => new RegExp(`^  └ \\[exit ${n}, \\d+(\\.\\d+)?s\\]$`);

test("every run finished its steps and exited 0", () => {
  for (const c of [two, triple, killed, going, empty, wrapped]) expect([c.r.marks.length, c.r.exit]).toEqual([c.steps.length, 0]);
});

test("path 5: Ctrl+O appends the reasoning first, dim at column 2, then each call in order", () => {
  const ls = at(two).map(text);
  const before = at(two, 3).map(text);
  const thought = ls.indexOf(`  ${thinking}`);
  const first = ls.indexOf("  $ " + printer);
  const second = ls.indexOf("  $ echo oops; false");
  expect(thought, JSON.stringify(ls.slice(-30))).toBeGreaterThan(committed(before).length - 1);
  expect(first).toBeGreaterThan(thought);
  expect(second).toBeGreaterThan(first);
  expect(ls.slice(thought + 1, first).every((l) => l === "")).toBe(true);
  expect(dim(at(two)[thought]!)).toBe(true);
});

test("path 5: each call shows a dim '$ ' and the command at normal weight at column 2", () => {
  const cells = at(two);
  for (const command of [printer, "echo oops; false"]) {
    const i = cells.map(text).indexOf("  $ " + command);
    expect(i).toBeGreaterThan(0);
    const [dollar, space, ...rest] = cells[i]!.slice(2, 4 + command.length);
    expect(codes(dollar!)).toContain("2");
    expect(space!.t).toBe(" ");
    for (const c of rest.filter((x) => x.t.trim())) {
      expect(codes(c), c.t).not.toContain("2");
      expect(codes(c), c.t).not.toContain("1");
    }
  }
});

test("path 5: output rows are dim in a dim '│ ' gutter, a wrapped row continues '│ ↳ ', a path longer than the row stays whole", () => {
  const cells = at(two);
  const ls = cells.map(text);
  const start = ls.indexOf("  $ " + printer);
  const end = ls.findIndex((l, i) => i > start && exitRow(0).test(l));
  expect(end).toBeGreaterThan(start);
  const short = ls.indexOf("  │ short row");
  expect(short).toBe(start + 1);
  const long = ls.findIndex((l) => l.startsWith("  │ word00xx"));
  expect(long).toBe(short + 1);
  expect(ls[long + 1]!.startsWith("  │ ↳ word")).toBe(true);
  expect([ls[long]!.slice(4), ls[long + 1]!.slice(6)].join(" ")).toBe(wordsLine);
  expect(ls[long + 2]).toBe("  │ " + longPath.slice(0, 96));
  expect(ls[long + 3]).toBe(longPath.slice(96));
  expect(long + 4).toBe(end);
  for (let i = start + 1; i < end; i++) expect(dim(cells[i]!), ls[i]).toBe(true);
  expect(ls.slice(start + 1, end).filter((l) => l.startsWith("  │ ")).length).toBe(4);
});

test("path 5: '└ [exit 0, Xs]' is dim and '└ [exit 1, Xs]' is red", () => {
  const cells = at(two);
  const ls = cells.map(text);
  const ok = ls.findIndex((l) => exitRow(0).test(l));
  const bad = ls.findIndex((l) => exitRow(1).test(l));
  expect(ok, JSON.stringify(ls.slice(-12))).toBeGreaterThan(0);
  expect(bad).toBeGreaterThan(ok);
  expect(dim(cells[ok]!)).toBe(true);
  const word = cells[bad]!.slice(4).filter((c) => c.t.trim());
  expect(word.every((c) => codes(c).includes("31"))).toBe(true);
  expect(codes(cells[bad]![2]!)).toContain("2");
  expect(ls[bad - 1]).toBe("  │ oops");
});

test("path 5: a timed-out call shows dim '└ [killed after Ns timeout]' and, with no reasoning, only the calls appear", () => {
  const cells = at(killed);
  const ls = cells.map(text);
  const i = ls.indexOf("  $ " + killed.h.marker);
  expect(i, JSON.stringify(ls.slice(-10))).toBeGreaterThan(0);
  expect(ls[i + 1]).toBe("  └ [killed after 1s timeout]");
  expect(dim(cells[i + 1]!)).toBe(true);
  expect(ls.filter((l) => l.includes("thought for")).length).toBe(0);
});

test("path 5: rows already in scrollback are unchanged by the expansion", () => {
  const before = committed(at(two, 3).map(text));
  const after = at(two, 5).map(text);
  expect(before.length).toBeGreaterThan(3);
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.length).toBeGreaterThan(before.length + 10);
});

test("path 5: a second Ctrl+O writes nothing", () => {
  expect(at(two, 7).map(text)).toEqual(at(two, 5).map(text));
});

test("break-it: three presses fast give one expansion", () => {
  const ls = at(triple).map(text);
  expect(ls.filter((l) => l === "  $ echo oops; false").length).toBe(1);
  expect(ls.filter((l) => l === `  ${thinking}`).length).toBe(1);
  expect(ls.filter((l) => exitRow(1).test(l)).length).toBe(1);
});

test("path 5: Ctrl+O while a run is going writes nothing, and nothing is queued for later", () => {
  const during = at(going, 5).map(text);
  expect(during.some((l) => /^  [$│└]/.test(l))).toBe(false);
  expect(during.filter((l) => l.includes("running")).length).toBe(1);
  const ls = at(going).map(text);
  expect(ls.some((l) => /^  [$│└]/.test(l))).toBe(false);
  expect(ls.some((l) => l.includes("ponder"))).toBe(false);
});

test("break-it: Ctrl+O before any run and before any reasoning writes nothing", () => {
  const before = at(empty, 3).map(text);
  const after = at(empty, 5).map(text);
  expect(after).toEqual(before);
});

test("no raw SGR 36 in any run", () => {
  for (const c of [two, triple, killed]) expect(c.r.stdout).not.toMatch(/\x1b\[(?:[\d;]*;)?36m/);
});

test("DL 8: Ctrl+O leaves exactly one blank row before the reasoning and one before the first '$ ' row", () => {
  const ls = at(two).map(text);
  const thought = ls.indexOf(`  ${thinking}`);
  const first = ls.indexOf("  $ " + printer);
  expect(thought, JSON.stringify(ls.slice(-30))).toBeGreaterThan(2);
  expect(ls[thought - 1]).toBe("");
  expect(ls[thought - 2]).toBe("● zzanswer");
  expect(ls[first - 1]).toBe("");
  expect(ls[first - 2]).toBe(`  ${thinking}`);
});

test("break-it: a reasoning row that fills exactly to column 100 wraps with the next row starting at column 2", () => {
  expect(stringWidth(`  ${exactRow}`)).toBe(100);
  const ls = at(wrapped).map(text);
  const i = ls.indexOf(`  ${exactRow}`);
  expect(i, JSON.stringify(ls.slice(-10))).toBeGreaterThan(0);
  expect(ls[i + 1]).toBe(`  ${wrapTail}`);
});
