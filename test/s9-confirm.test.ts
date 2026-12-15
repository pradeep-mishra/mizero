import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Cell = { t: string; s: string };
type Spec = { until?: string; after?: number; send?: string };
type Run = { h: H; r: D; cols: number; rows: number; steps: Spec[] };
type Msg = { role: string; content?: string; tool_call_id?: string };

const base = join(".ril", "evidence", "S9", process.env.EVIDENCE_VERSION ?? "local", "t3");
const lead = "run this command? [y/N]";
const hint = "enter or n refuses, esc stops the turn";
const stopped = "  stopped by esc, the reply above is incomplete";
const words = Array.from({ length: 30 }, (_, i) => `w${String(i + 1).padStart(2, "0")}-xx`);
const threeRows = `touch proof.txt && echo ${words.join(" ")}`;
const huge = `echo ${Array.from({ length: 400 }, (_, i) => `w${String(i).padStart(3, "0")}`).join(" ")}`;
const start: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }];
const finish: Spec[] = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const waitPrompt: Spec = { until: "run this command?", after: 900 };
const end: Spec = { until: "zzend", after: 300 };
const calls = (...commands: string[]): Step => ({ toolCalls: commands.map((command, i) => ({ id: `call_${i + 1}`, name: "bash", arguments: JSON.stringify({ command, description: "Step" }) })) });

const hs: H[] = [];
const go = async (script: Step[], steps: Spec[], cols = 100, rows = 46): Promise<Run> => {
  const h = await createHarness(script);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!, "--confirm"], cols, rows, timeoutMs: 40000, steps: [...steps] });
  return { h, r, cols, rows, steps };
};

let wide: Run;
let narrow: Run;
let windowed: Run;
let enter: Run;
let escaped: Run;
let other: Run;
let big: Run;
let mixed: Run;
let afterText: Run;
let tiny: Run[];

beforeAll(async () => {
  const n = [...start, waitPrompt, { send: "n" }, end, ...finish];
  [wide, narrow, windowed, enter, escaped, other, big, mixed] = await Promise.all([
    go([calls(threeRows), { text: "zzend" }], n),
    go([calls(threeRows), { text: "zzend" }], n, 40),
    go([calls(threeRows), { text: "zzend" }], [...start, { until: "run this command?" }, { after: 100, send: "y" }, { after: 300 }, { send: "y" }, end, ...finish]),
    go([calls("cat a"), { text: "zzend" }], [...start, { until: "run this command?" }, { after: 100, send: "\r" }, { after: 100, send: "n" }, { after: 200 }, { send: "\r" }, end, ...finish]),
    go([calls("cat a"), { text: "zzend" }], [...start, { until: "run this command?", after: 500 }, { send: "\x1b" }, { after: 800 }, { send: "next" }, { after: 300, send: "\r" }, end, ...finish]),
    go([calls("cat a"), { text: "zzend" }], [...start, { until: "run this command?", after: 500 }, { send: "x" }, { after: 200, send: "q" }, { after: 300 }, { send: "n" }, end, ...finish]),
    go([calls(huge), { text: "zzend" }], n, 40, 12),
    go([calls("cat a", "echo ran-ok"), { text: "zzend" }], [...start, { until: "run this command?", after: 500 }, { send: "n" }, { until: "echo ran-ok", after: 500 }, { send: "y" }, end, ...finish]),
  ]);
  afterText = await go([{ text: "I will run it.", toolCalls: calls("cat a").toolCalls }, { text: "zzend" }], n);
  tiny = await Promise.all([[100, 4], [40, 4], [100, 3]].map(([c, r]) => go([calls("cat a"), { text: "zzend" }], n, c, r)));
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
}, 90000);

const styled = (bytes: string, cols: number, rows: number) => {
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
const codes = (c: Cell) => c.s.split(";");
const bytesAt = (c: Run, mark?: number) => Buffer.from(c.r.stdout).subarray(0, mark === undefined ? undefined : c.r.marks[mark]).toString();
const at = (c: Run, mark?: number) => {
  const cells = styled(bytesAt(c, mark), c.cols, c.rows);
  while (cells.length && !text(cells.at(-1)!)) cells.pop();
  return cells;
};
const lines = (c: Run, mark?: number) => at(c, mark).map(text);
const toolMessage = (c: Run, request = 1) => (JSON.parse(c.h.server.requests[request]?.body ?? "{}").messages as Msg[] | undefined)?.find((m) => m.role === "tool");
const isRule = (l: string | undefined) => /^─+$/.test(l ?? "");
const summaryRows = (ls: string[]) => ls.filter((l) => /^ {2}(Read|Ran|Searched) /.test(l));
const dim = (cells: Cell[]) => cells.filter((c) => c.t.trim()).every((c) => codes(c).includes("2") && !codes(c).includes("1"));

const expectPrompt = (c: Run, mark: number, sameRow: boolean) => {
  const cells = at(c, mark);
  const ls = cells.map(text);
  const n = ls.length;
  const prompt = ls.findIndex((l) => l.startsWith(`  ${lead}`));
  expect(prompt, JSON.stringify(ls.slice(-14))).toBeGreaterThan(0);
  expect(ls[prompt]).toBe(sameRow ? `  ${lead} ${hint}` : `  ${lead}`);
  if (!sameRow) expect(ls[prompt + 1]).toBe(`  ${hint}`);
  const below = prompt + (sameRow ? 1 : 2);
  expect(n - below).toBe(4);
  expect(isRule(ls[n - 4]) && ls[n - 3] === "❯" && isRule(ls[n - 2])).toBe(true);
  const first = ls.findIndex((l) => l.startsWith("  $ touch proof.txt"));
  expect(first).toBeGreaterThan(0);
  expect(ls[first - 1]).toBe("");
  const rowsOfCommand = ls.slice(first, prompt);
  expect(rowsOfCommand.slice(1).every((l) => l.startsWith("    ") && !l.startsWith("     "))).toBe(true);
  for (const l of rowsOfCommand) expect(stringWidth(l)).toBeLessThanOrEqual(c.cols);
  expect([rowsOfCommand[0]!.slice(4), ...rowsOfCommand.slice(1).map((l) => l.slice(4))].join(" ")).toBe(threeRows);
  const dollar = cells[first]![2]!;
  expect(dollar.t).toBe("$");
  expect(codes(dollar)).toContain("2");
  for (const cell of cells[first]!.slice(4).filter((x) => x.t.trim())) expect(codes(cell), cell.t).not.toContain("2");
  const row = cells[prompt]!;
  const ask = row.slice(2, 2 + "run this command?".length);
  expect(ask.every((x) => codes(x).includes("33"))).toBe(true);
  const yn = row.slice(2 + "run this command? ".length, 2 + lead.length);
  expect(yn.map((x) => x.t).join("")).toBe("[y/N]");
  expect(yn.every((x) => codes(x).includes("1"))).toBe(true);
  const hintRow = sameRow ? row.slice(3 + lead.length) : cells[prompt + 1]!.slice(2);
  expect(dim(hintRow)).toBe(true);
  const v = screen(bytesAt(c, mark), c.cols, c.rows);
  expect(v.cursor.row + v.scrollback).toBe(prompt);
  expect(v.cursor.col).toBe(2 + lead.length);
  return { ls, first, prompt };
};

test("every run finished its steps and exited 0", () => {
  const all = [wide, narrow, windowed, enter, escaped, other, big, mixed, afterText, ...tiny];
  expect(all.map((c) => [c.r.marks.length, c.r.exit])).toEqual(all.map((c) => [c.steps.length, 0]));
});

test("path 7: a 3-row command shows whole after dim '$ ' at column 2, then yellow 'run this command?', bold '[y/N]', dim hint on the same row, above the strip, cursor right after '[y/N]'", () => {
  const { ls, first, prompt } = expectPrompt(wide, 3, true);
  expect(prompt - first).toBe(3);
  expect(ls.filter((l) => l.includes("run this command?")).length).toBe(1);
});

test("path 7: at 40 columns the hint moves whole to its own row and the cursor stays on the prompt row", () => {
  expectPrompt(narrow, 3, false);
});

test("path 7: y sent 100 ms after the prompt draws is dropped, y at 400 ms runs the command", () => {
  const during = lines(windowed, 5);
  expect(during.some((l) => l.startsWith(`  ${lead}`)), JSON.stringify(during.slice(-8))).toBe(true);
  expect(during.some((l) => l.includes("Ran"))).toBe(false);
  expect(existsSync(join(windowed.h.work, "proof.txt"))).toBe(true);
  expect(summaryRows(lines(windowed))).toEqual(["  Ran 1 shell command"]);
  expect(toolMessage(windowed)?.content).toContain("[exit 0");
});

test("path 7: Enter and n within the window are dropped, Enter after it refuses and the model gets '[refused by user]'", () => {
  const during = lines(enter, 6);
  expect(during.some((l) => l.startsWith(`  ${lead}`)), JSON.stringify(during.slice(-8))).toBe(true);
  expect(during.some((l) => l.includes("refused"))).toBe(false);
  expect(toolMessage(enter)?.content).toBe("[refused by user]");
  expect(enter.h.server.requests.length).toBe(2);
});

test("path 7: n after the window commits one dim '$ <command> · refused' row cut with '…' to one row, and no summary row", () => {
  const cells = at(wide);
  const ls = cells.map(text);
  const refused = ls.filter((l) => l.includes("· refused"));
  expect(refused.length).toBe(1);
  const row = refused[0]!;
  expect(row.startsWith("  $ touch proof.txt")).toBe(true);
  expect(row.endsWith("… · refused")).toBe(true);
  expect(stringWidth(row)).toBeLessThanOrEqual(100);
  expect(stringWidth(row)).toBeGreaterThanOrEqual(90);
  expect(dim(cells[ls.indexOf(row)]!)).toBe(true);
  expect(ls.join("\n")).not.toContain(words.at(-1)!);
  expect(summaryRows(ls)).toEqual([]);
  expect(ls.some((l) => l.includes("run this command?"))).toBe(false);
  expect(toolMessage(wide)?.content).toBe("[refused by user]");
  expect(existsSync(join(wide.h.work, "proof.txt"))).toBe(false);
});

test("path 7: at 40 columns the refused row is one row of at most 40 columns", () => {
  const ls = lines(narrow);
  const refused = ls.filter((l) => l.includes("· refused"));
  expect(refused.length).toBe(1);
  expect(stringWidth(refused[0]!)).toBeLessThanOrEqual(40);
  expect(refused[0]!.startsWith("  $ touch")).toBe(true);
  expect(refused[0]!.endsWith("… · refused")).toBe(true);
});

test("path 7: a refused 'cat a' leaves its dim refused row and no summary row", () => {
  const cells = at(enter);
  const ls = cells.map(text);
  const i = ls.indexOf("  $ cat a · refused");
  expect(i, JSON.stringify(ls.slice(-10))).toBeGreaterThan(0);
  expect(dim(cells[i]!)).toBe(true);
  expect(summaryRows(ls)).toEqual([]);
});

test("path 7: a refused call is committed at refusal time and the summary of the calls that ran commits below it", () => {
  const early = lines(mixed, 5);
  expect(early.includes("  $ cat a · refused"), JSON.stringify(early.slice(-14))).toBe(true);
  expect(summaryRows(early)).toEqual([]);
  const ls = lines(mixed);
  const refused = ls.indexOf("  $ cat a · refused");
  const summary = ls.indexOf("  Ran 1 shell command");
  expect(refused).toBeGreaterThan(0);
  expect(summary).toBeGreaterThan(refused);
  expect(ls.slice(refused + 1, summary).every((l) => l === "")).toBe(true);
  expect(summaryRows(ls)).toEqual(["  Ran 1 shell command"]);
});

test("path 7: Esc stops the turn, the stopped line follows, the call is not counted, and the next request pairs it with a result", () => {
  const ls = lines(escaped);
  expect(ls.includes(stopped), JSON.stringify(ls.slice(-12))).toBe(true);
  expect(summaryRows(ls)).toEqual([]);
  expect(escaped.h.server.requests.length).toBe(2);
  expect(toolMessage(escaped)?.tool_call_id).toBe("call_1");
  expect(escaped.h.server.requests.some((r) => r.invariant)).toBe(false);
});

test("path 7: other keys are ignored: the prompt stays and the later n still refuses", () => {
  const during = lines(other, 6);
  expect(during.some((l) => l.startsWith(`  ${lead}`)), JSON.stringify(during.slice(-8))).toBe(true);
  expect(toolMessage(other)?.content).toBe("[refused by user]");
  expect(other.h.server.requests.length).toBe(2);
});

test("break-it: a 2000-character command at 40x12 shows its last rows above the prompt and the prompt is reachable", () => {
  const v = screen(bytesAt(big, 3), 40, 12);
  const win = v.lines.slice(v.scrollback, v.scrollback + 12);
  expect(win.length).toBe(12);
  expect(win[6], JSON.stringify(win)).toBe(`  ${lead}`);
  expect(win[7]).toBe(`  ${hint}`);
  expect(isRule(win[8]) && win[9] === "❯" && isRule(win[10])).toBe(true);
  expect(win[5]).toContain("w399");
  expect(win.slice(0, 6).every((l) => l.startsWith("    ") && !l.startsWith("     "))).toBe(true);
  const numbers = win.slice(0, 6).flatMap((l) => [...l.matchAll(/w(\d{3})/g)].map((m) => Number(m[1])));
  expect(numbers.at(-1)).toBe(399);
  expect(numbers).toEqual(numbers.map((_, i) => 399 - numbers.length + 1 + i));
  expect(v.cursor.row).toBe(6);
  expect(v.cursor.col).toBe(2 + lead.length);
  expect(toolMessage(big)?.content).toBe("[refused by user]");
  const refused = lines(big).filter((l) => l.includes("· refused"));
  expect(refused.length).toBe(1);
  expect(stringWidth(refused[0]!)).toBeLessThanOrEqual(40);
});

for (const [index, [cols, rows]] of [[100, 4], [40, 4], [100, 3]].entries())
  test(`plan 10 rules at ${cols}x${rows}: the lead stays visible, the status row gives way, one input row is kept, the cursor is on the lead row`, () => {
    const c = tiny[index]!;
    const v = screen(bytesAt(c, 3), cols, rows);
    const win = v.lines.slice(v.scrollback, v.scrollback + rows);
    expect(win.some((l) => l.startsWith(`  ${lead}`)), JSON.stringify(win)).toBe(true);
    expect(win.some((l) => l.includes("/400k")), JSON.stringify(win)).toBe(false);
    expect(win.filter((l) => l === "❯" || l.startsWith("❯ ")).length, JSON.stringify(win)).toBe(1);
    for (const l of win) expect(stringWidth(l)).toBeLessThanOrEqual(cols);
    expect(win[v.cursor.row]!.includes(lead)).toBe(true);
  });

test("path 7: a refused row has exactly one blank row between the text block above and it", () => {
  const ls = lines(afterText);
  const i = ls.indexOf("  $ cat a · refused");
  expect(i, JSON.stringify(ls.slice(-12))).toBeGreaterThan(1);
  expect(ls[i - 1]).toBe("");
  expect(ls[i - 2]).toBe("● I will run it.");
});

const lastCursorWrite = (bytes: string) => [...bytes.matchAll(/\x1b\[\?25([hl])/g)].at(-1)?.[1];

test("path 7: the cursor is hidden while the prompt shows and shown again after the answer and at exit", () => {
  expect(lastCursorWrite(bytesAt(wide, 3))).toBe("l");
  expect(lastCursorWrite(bytesAt(escaped, 3))).toBe("l");
  expect(lastCursorWrite(bytesAt(wide, 5))).toBe("h");
  expect(lastCursorWrite(bytesAt(wide))).toBe("h");
});

test("path 7: while the prompt shows, the strip rows hold only the rules and a bare '❯', with no stray glyph, underline or reverse mark", () => {
  const cells = at(wide, 3);
  const ls = cells.map(text);
  const n = ls.length;
  expect(ls[n - 4]).toBe("─".repeat(100));
  expect(ls[n - 3]).toBe("❯");
  expect(ls[n - 2]).toBe("─".repeat(100));
  for (const row of [cells[n - 4]!, cells[n - 3]!, cells[n - 2]!]) for (const c of row.slice(1)) expect(c.s.split(";").some((k) => ["4", "7"].includes(k)), c.t).toBe(false);
  for (const c of cells[n - 3]!.slice(1)) expect(c.t.trim(), JSON.stringify(c)).toBe("");
  expect(bytesAt(wide, 3)).not.toMatch(/\x1b\[(?:[\d;]*;)?[47]m|_(?!\w)/);
  const v = screen(bytesAt(wide, 3), 100, 46);
  expect(v.cursor.row + v.scrollback).toBe(n - 5);
});
