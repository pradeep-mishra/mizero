import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { name, tokens } from "./sgr";
import { parts as layoutParts } from "./layout";
import { drive, screen } from "./pty";
import { removeCodeColourText } from "./golden/normalise";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "t2");
const model = "anthropic/claude-opus-5.5";
const cols = 100;
const rowsN = 30;
const parts = ["# Plan\nuse `parse` now\n", "```\nlet x = 1\n```\n", "- one\n- 字é wide\n", "\x1b[31mraw\x1b[0m\nlast", " partial"];
const frames = parts.map((t) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] })}\n\n`));
const split = frames.slice(0, -1).map((_, i) => frames.slice(0, i + 1).reduce((a, b) => a + b, 0));
const reply = { text: parts, split, gapMs: 600, usage: { prompt_tokens: 2000, completion_tokens: 40 } };
const probes = Array.from({ length: 6 }, () => ({ after: 50 }));
const steps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  ...probes,
  { after: 600 },
  { after: 600 },
  { after: 600 },
  { until: "out 40" },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];
const enter = 1;
const gaps = [7, 8, 9, 10];
const endMark = 12;
const expected = ["● Plan", "", "  use parse now", "", "  │ let x = 1", "", "  - one", "  - 字e wide", "", "  ^[[31mraw^[[0m", "  last partial"];
const shownAt = [3, 5, 8, 11];
const committedAt = [2, 4, 7, 10];

let h: H;
let R: D;
let work = "";

const sessions = () => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id)) : [];
};
const upto = (m?: number) => {
  const b = Buffer.from(R.stdout);
  return b.subarray(0, m ?? b.length).toString();
};
const view = (i?: number) => screen(upto(i === undefined ? undefined : R.marks[i]), cols, rowsN);
const status = (ctx: string, inn: string, out: string, busy = false) => {
  const sets = [[busy ? "esc to stop" : "", `${ctx}/400k`, model, `in ${inn} out ${out}`, work], [busy ? "esc to stop" : "", `${ctx}/400k`, model, `in ${inn} out ${out}`], [busy ? "esc to stop" : "", `${ctx}/400k`, model], [busy ? "esc to stop" : "", `${ctx}/400k`]];
  const lines = sets.map((f) => f.filter(Boolean).join(" · "));
  return lines.find((l) => stringWidth(l) <= cols) ?? lines.at(-1)!;
};
const rule = "─".repeat(cols);
const strip = (s: string) => [rule, "❯", rule, s];
const trimmed = (lines: string[]) => {
  const ls = [...lines];
  while (ls.length && ls.at(-1) === "") ls.pop();
  return ls;
};
const sgr = (s: string) => [...s.matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => tokens(m[1]!).map(name));
const spin = / {2}[⠀-⣿] waiting for the model…/u;
const region = (all: string[]) => {
  const lines = trimmed(all);
  const p = layoutParts(lines);
  const go = p.content.indexOf("❯ go");
  return { go, p, body: go >= 0 ? p.content.slice(go + 2) : [] };
};

beforeAll(async () => {
  h = await createHarness([reply]);
  work = realpathSync(h.work);
  R = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows: rowsN, steps, timeoutMs: 15000 });
}, 60000);

afterAll(async () => {
  mkdirSync(base, { recursive: true });
  const dir = h && sessions()[0];
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, f));
  if (R) {
    const from = R.marks[enter] ?? 0;
    const first = probes.findIndex((_, i) => R.marks[enter + 1 + i] !== undefined && spin.test(Buffer.from(R.stdout).subarray(from, R.marks[enter + 1 + i]).toString()));
    const at = Buffer.from(R.stdout).subarray(from).toString().search(spin);
    writeFileSync(join(base, "timing.json"), JSON.stringify({ enterToSpinnerMsUpperBound: first < 0 ? null : (first + 1) * 50, probeStepMs: 50, bytesFromEnterToSpinner: at < 0 ? null : Buffer.byteLength(Buffer.from(R.stdout).subarray(from).toString().slice(0, at)) }, null, 2));
  }
  await h?.cleanup(base);
}, 30000);

test("every step fired", () => {
  expect(R.marks.length).toBe(steps.length);
});

test("path 1: first draw is the rule, '❯', the rule and the dim idle status at 100 columns", () => {
  const v = view(0);
  const p = layoutParts(trimmed(v.lines));
  expect(p.content).toEqual([]);
  expect(p.live).toEqual([]);
  expect(p.strip).toEqual(strip(status("0", "0", "0")));
  expect(v.lines.length - v.scrollback).toBe(rowsN);
  expect(upto(R.marks[0]).includes(`\x1b[2m0/400k · ${model}`)).toBe(true);
});

test("rule 13/15: within 300 ms of Enter the recording holds a braille activity row 'waiting for the model…' and the status lead 'esc to stop · '", () => {
  const b = Buffer.from(R.stdout).subarray(R.marks[enter], R.marks[gaps[0]]).toString();
  expect(spin.test(b)).toBe(true);
  expect(b.includes("esc to stop · ")).toBe(true);
});

test("rule 2 / DL 9: at each gap mark the rows shown are exactly the blocks received so far, the last row of the partial line live, then only blank rows, then the activity row directly above the strip", () => {
  gaps.forEach((m, k) => {
    const { go, p, body } = region(view(m).lines);
    const shown = expected.slice(0, shownAt[k]);
    if (k === 3) shown[shown.length - 1] = "  last";
    expect(go, `mark ${m} go`).toBeGreaterThanOrEqual(0);
    expect(body, `mark ${m} rows`).toEqual(shown);
    expect(p.live, `mark ${m} activity`).toHaveLength(1);
    expect(/^ {2}[⠀-⣿] writing…/u.test(p.live[0]!), `mark ${m} activity text`).toBe(true);
  });
});

test("'last' is live before 'last partial' is committed", () => {
  expect(region(view(gaps[3]).lines).body.at(-1)).toBe("  last");
  expect(upto(R.marks[gaps[3]]).includes("last partial")).toBe(false);
  expect(view(endMark).lines.includes("  last partial")).toBe(true);
});

test("rule 1: committed rows at an earlier mark are unchanged at every later mark", () => {
  const ms = [...gaps, endMark];
  ms.forEach((a, i) => {
    const va = view(a).lines;
    const { go } = region(va);
    const n = go + 2 + (committedAt[i] ?? expected.length);
    for (const b of ms.slice(i + 1)) expect(view(b).lines.slice(0, n), `mark ${a} vs ${b}`).toEqual(va.slice(0, n));
  });
});

test("rule 10 / DL 10, 13: Plan bold, parse blue (SGR 38;5;63, never 34, 94 or 36), the fence row's gutter dim and its code plain, '- one' plain", () => {
  const raw = removeCodeColourText(R.stdout, parts.join(""));
  expect(/\x1b\[1m(?:# |● )?Plan/.test(raw)).toBe(true);
  expect(/\x1b\[38;5;63m`?parse`?\x1b\[39m/.test(raw)).toBe(true);
  expect(raw.includes("\x1b[36m")).toBe(false);
  expect(raw.includes("\x1b[34m")).toBe(false);
  expect(raw.includes("\x1b[94m")).toBe(false);
  expect((raw.match(/\x1b\[2m│ /g) ?? []).length).toBeGreaterThanOrEqual(1);
  expect(/\x1b\[2m│ \x1b\[22mlet x = 1/.test(raw)).toBe(true);
  expect(view(endMark).lines.some((l) => l.includes("```"))).toBe(false);
  const at = raw.indexOf("- one");
  expect(at).toBeGreaterThan(0);
  expect(/\x1b\[[\d;]*m$/.test(raw.slice(0, at))).toBe(false);
  expect(/^- one\x1b\[[\d;]*m/.test(raw.slice(at))).toBe(false);
});

test("ANSI bytes in the reply are shown as '^[' and never written raw", () => {
  expect(view(endMark).lines.includes("  ^[[31mraw^[[0m")).toBe(true);
  expect(removeCodeColourText(R.stdout, parts.join("")).includes("\x1b[31m")).toBe(false);
});

test("wide and combining characters: the 字é line fits and no screen line is wider than 100", () => {
  expect(R.stdout.includes("字é wide")).toBe(true);
  expect(view(endMark).lines.includes("  - 字e wide")).toBe(true);
  for (let i = 0; i < R.marks.length; i++) for (const l of view(i).lines) expect(stringWidth(l), `mark ${i}: ${l}`).toBeLessThanOrEqual(cols);
});

test("end: scrollback holds the bar '❯ go' then each reply row once as an S10 block, status shows 2k/400k in 2k out 40 with no spinner", () => {
  const v = view(endMark);
  const { go, p, body } = region(v.lines);
  expect(go).toBe(0);
  expect(body.length).toBe(expected.length);
  expect(body).toEqual(expected);
  expect(p.live).toEqual([]);
  expect(p.strip).toEqual(strip(status("2k", "2k", "40")));
  expect(v.lines.some((l) => /esc to stop|[⠀-⣿]/u.test(l))).toBe(false);
  expect(upto(R.marks[endMark]).includes("\x1b[100m\x1b[97m❯ go")).toBe(true);
});

test("exit 0 with the terminal restored and no live region left", () => {
  const v = view();
  expect({ exit: R.exit, icanon: R.icanon, echo: R.echo, cursorVisible: v.cursorVisible, input: v.lines.includes("❯"), status: v.lines.some((l) => l.includes("/400k")) }).toEqual({
    exit: 0,
    icanon: true,
    echo: true,
    cursorVisible: true,
    input: false,
    status: false,
  });
});
