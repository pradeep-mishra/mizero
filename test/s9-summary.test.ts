import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, frames, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Cell = { t: string; s: string };

const base = join(".ril", "evidence", "S9", process.env.EVIDENCE_VERSION ?? "local", "t1", "summary");
const start = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }];
const finish = [{ after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const bash = (id: string, command: string): Step["toolCalls"] => [{ id, name: "bash", arguments: JSON.stringify({ command, description: "Describe the step" }) }];

const hs: H[] = [];
const go = async (script: Step[], width: number, until: string) => {
  const h = await createHarness(script);
  hs.push(h);
  writeFileSync(join(h.work, "a.txt"), "file-body-text\n");
  writeFileSync(join(h.work, "t.js"), "process.exit(0)\n");
  writeFileSync(join(h.work, "f"), "x y\n");
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: width, rows: 46, timeoutMs: 30000, steps: [...start, { until, after: 500 }, ...finish] });
  return { h, r, width };
};

let one: Awaited<ReturnType<typeof go>>;
let failing: Awaited<ReturnType<typeof go>>;
let split: Awaited<ReturnType<typeof go>>;
let many: Awaited<ReturnType<typeof go>>;
let blank: Awaited<ReturnType<typeof go>>;

const thirty = Array.from({ length: 30 }, (_, i) => ["cat f", "echo x", "grep x f"][i % 3]!);

beforeAll(async () => {
  const calls = [...bash("c1", "cat a.txt")!, ...bash("c2", "node t.js")!, ...bash("c3", "grep x f")!, ...bash("c4", "grep y f")!];
  [one, failing, split, blank, many] = await Promise.all([
    go([{ toolCalls: calls }, { text: "zzdone" }], 100, "zzdone"),
    go([{ toolCalls: [...bash("c1", "cat missing.txt")!, ...bash("c2", "false")!] }, { text: "zzdone" }], 100, "zzdone"),
    go([{ toolCalls: bash("c1", "cat a.txt") }, { text: "between text", toolCalls: bash("c2", "echo hi") }, { text: "zzdone" }], 100, "zzdone"),
    go([{ toolCalls: bash("c1", "cat a.txt") }, { text: "\n\n", toolCalls: bash("c2", "echo hi") }, { text: "zzdone" }], 100, "zzdone"),
    go([{ toolCalls: thirty.flatMap((command, i) => bash(`c${i}`, command)!) }, { text: "zzdone" }], 40, "zzdone"),
  ]);
}, 120000);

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
const view = (c: typeof one) => styled(c.r.stdout, c.width, 46);
const plain = (c: typeof one) => view(c).map(text);

const expectDim = (row: Cell[]) => {
  const cells = row.filter((c) => c.t.trim());
  expect(cells.length).toBeGreaterThan(0);
  for (const c of cells) {
    if (/\d/.test(c.t)) expect(codes(c), `digit ${c.t}`).toContain("1");
    else {
      expect(codes(c), `char ${c.t}`).toContain("2");
      expect(codes(c), `char ${c.t}`).not.toContain("1");
    }
  }
};

const prefixHolds = (c: typeof one) => {
  const final = screen(c.r.stdout, c.width, 46);
  const keep = final.lines.slice(0, final.scrollback);
  const bounds = [...c.r.stdout.matchAll(/\x1b\[\?2026l/g)].map((m) => Buffer.byteLength(c.r.stdout.slice(0, m.index! + m[0].length)));
  expect(bounds.length).toBeGreaterThan(5);
  for (const b of bounds) {
    const v = screen(Buffer.from(c.r.stdout).subarray(0, b).toString(), c.width, 46);
    const now = v.lines.slice(0, v.scrollback);
    expect(now.length, `at byte ${b}`).toBeLessThanOrEqual(keep.length);
    expect(now, `at byte ${b}`).toEqual(keep.slice(0, now.length));
  }
};

test("every run finished its steps and exited 0", () => {
  expect([one, failing, split, many, blank].map((c) => [c.r.marks.length, c.r.exit])).toEqual(Array(5).fill([3 + 1 + 2, 0]));
});

test("path 1: the run cat, node, grep, grep leaves one row '  Read 1 file, ran 1 shell command, searched 2 patterns' with a blank row above and below", () => {
  const ls = plain(one);
  const rowsFound = ls.filter((l) => /^  (Read|Ran|Searched) /.test(l));
  expect(rowsFound).toEqual(["  Read 1 file, ran 1 shell command, searched 2 patterns"]);
  const at = ls.indexOf(rowsFound[0]!);
  expect(ls[at - 1]).toBe("");
  expect(ls[at + 1]).toBe("");
  expect(ls[at + 2]).toBe("● zzdone");
});

test("path 1: SGR 2 on the words and SGR 1 on the digits 1, 1, 2", () => {
  const f = view(one);
  const at = plain(one).indexOf("  Read 1 file, ran 1 shell command, searched 2 patterns");
  expect(at).toBeGreaterThan(0);
  expectDim(f[at]!);
  expect(f[at]!.filter((c) => /\d/.test(c.t)).map((c) => c.t)).toEqual(["1", "1", "2"]);
});

test("path 1: no '$ ' row, no output row, no command and no tool description in scrollback", () => {
  const all = plain(one).join("\n");
  expect(plain(one).filter((l) => l.startsWith("  $ ") || l.startsWith("$ ")).length).toBe(0);
  for (const gone of ["file-body-text", "cat a.txt", "node t.js", "grep x f", "grep y f", "Describe the step", "[exit"]) expect(all).not.toContain(gone);
});

test("path 6: a failing call counts in its class and its exit code and error text do not show", () => {
  const ls = plain(failing);
  expect(ls.filter((l) => /^  (Read|Ran|Searched) /.test(l))).toEqual(["  Read 1 file, ran 1 shell command"]);
  const all = ls.join("\n");
  for (const gone of ["exit", "No such file", "missing.txt"]) expect(all).not.toContain(gone);
});

test("path 3: call, assistant text, call gives two summary rows with the ● block between", () => {
  const ls = plain(split);
  const at = ls.indexOf("  Read 1 file");
  expect(at).toBeGreaterThan(0);
  expect(ls.slice(at, at + 7)).toEqual(["  Read 1 file", "", "● between text", "", "  Ran 1 shell command", "", "● zzdone"]);
  expectDim(view(split)[at]!);
  expectDim(view(split)[at + 4]!);
});

test("break-it: 30 calls in one run give one summary row wrapped at column 2 at 40 columns, every row dim", () => {
  const ls = plain(many);
  const at = ls.findIndex((l) => l.startsWith("  Read 10 "));
  expect(at).toBeGreaterThan(0);
  expect(ls[at - 1]).toBe("");
  let end = at;
  while (ls[end + 1] !== "") end++;
  const block = ls.slice(at, end + 1);
  expect(block.length).toBeGreaterThan(1);
  for (const l of block) {
    expect(l).toMatch(/^ {2}\S/);
    expect(stringWidth(l)).toBeLessThanOrEqual(40);
  }
  expect(block.map((l) => l.trim()).join(" ")).toBe("Read 10 files, ran 10 shell commands, searched 10 patterns");
  expect(ls[end + 2]).toBe("● zzdone");
  expect(ls.filter((l) => /^ {2}(Read|Ran|Searched) /.test(l)).length).toBe(1);
  const f = view(many);
  for (let i = at; i <= end; i++) expectDim(f[i]!);
});

test("path 3: scrollback at every frame boundary is a prefix of the final scrollback, split run", () => {
  prefixHolds(split);
});

test("break-it: scrollback at every frame boundary is a prefix of the final scrollback, 30-call run at 40 columns", () => {
  prefixHolds(many);
});

test("every frame sits inside sync markers and the summary is written once", () => {
  for (const c of [one, split]) {
    expect(frames(c.r.stdout).length).toBeGreaterThan(5);
    expect(c.r.stdout).not.toContain("\x1b[2J");
  }
  expect(plain(split).filter((l) => l === "  Read 1 file").length).toBe(1);
  expect(plain(split).filter((l) => l === "  Ran 1 shell command").length).toBe(1);
});

test("a whitespace-only text event between calls does not split the run: exactly one summary row", () => {
  const ls = plain(blank);
  expect(ls.filter((l) => /^  (Read|Ran|Searched) /.test(l))).toEqual(["  Read 1 file, ran 1 shell command"]);
});
