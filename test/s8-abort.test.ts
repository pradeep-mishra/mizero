import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "t6");
const cols = 100;
const rows = 30;
const term = { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows };
const parts = ["first line\n", "second line\n", "third line"];
const frames = parts.map((t) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] })}\n\n`));
const split = [frames[0], frames[0] + frames[1]];
const stepsA = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "first line" },
  { after: 200, send: "next" },
  { after: 200, send: "\r" },
  { after: 200, send: "\x1b" },
  { after: 200 },
  { until: "after reply" },
  { after: 2000, send: "/exit" },
  { after: 300, send: "\r" },
];
const stepsB = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "running sleep" },
  { after: 500, send: "\x1b" },
  { after: 2500, send: "again" },
  { after: 300, send: "\r" },
  { until: "ok reply" },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];
const stepsC = [
  { until: "❯ ", send: "abc" },
  { after: 300, send: "\x1b" },
  { after: 300, send: "\x1b[A" },
  { after: 300, send: "\x1b" },
  { after: 10, send: "[A" },
  { after: 300, send: "\x03" },
  { after: 300, send: "\x03\x03" },
];
const stepsD = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { after: 500, send: "\x03" },
];

let hA: H, hB: H, hC: H, hD: H;
let A: D, B: D, C: D, D: D;
let seen: number | undefined;
let gone: number | undefined;
let esc: number | undefined;

const dirs = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id)) : [];
};
const keep = (h: H, out: string) => {
  const dir = dirs(h)[0];
  mkdirSync(out, { recursive: true });
  if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
};

beforeAll(async () => {
  hA = await createHarness([{ text: parts, split, gapMs: 1500 }, { text: "after reply", delayMs: 1000 }]);
  A = await drive(hA, { ...term, steps: stepsA, timeoutMs: 15000 });
  const slow: Step = {};
  hB = await createHarness([slow, { text: "ok reply" }]);
  slow.toolCalls = [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: hB.marker, description: "Wait a while" }) }];
  const t0 = Date.now();
  const poll = setInterval(() => {
    const up = spawnSync("pgrep", ["-f", hB.marker]).status === 0;
    if (up && seen === undefined) seen = Date.now() - t0;
    if (!up && seen !== undefined && gone === undefined) gone = Date.now() - t0;
  }, 50);
  B = await drive(hB, { ...term, steps: stepsB, timeoutMs: 20000 });
  clearInterval(poll);
  esc = seen === undefined ? undefined : seen + 500;
  hC = await createHarness([]);
  C = await drive(hC, { ...term, steps: stepsC, timeoutMs: 10000 });
  hD = await createHarness([{ text: "late", delayMs: 3000 }]);
  D = await drive(hD, { ...term, steps: stepsD, timeoutMs: 10000 });
}, 90000);

afterAll(async () => {
  const runs: [H | undefined, string][] = [[hA, "a"], [hB, "b"], [hC, "c"], [hD, "d"]];
  for (const [h, n] of runs) if (h) keep(h, join(base, n));
  writeFileSync(join(base, "b", "pgrep.json"), JSON.stringify({ seenMs: seen ?? null, goneMs: gone ?? null }));
  const errors: unknown[] = [];
  for (const [h, n] of runs) await h?.cleanup(join(base, n)).catch((e) => errors.push(`${n}: ${e}`));
  if (errors.length) throw new Error(errors.join("; "));
}, 30000);

const bytes = (r: D, from = 0, to?: number) => Buffer.from(r.stdout).subarray(from, to).toString();
const view = (r: D, i?: number) => {
  const v = screen(bytes(r, 0, i === undefined ? undefined : r.marks[i]), cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v;
};
const msgs = (h: H, i: number) => JSON.parse(h.server.requests[i].body).messages as { role: string; content: unknown; tool_call_id?: string; tool_calls?: { id: string }[] }[];
const text = (c: unknown) => (typeof c === "string" ? c : (c as { text: string }[]).map((p) => p.text).join(""));
const restored = (r: D) => {
  const v = view(r);
  return { exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible, input: v.lines.includes("❯"), status: v.lines.some((l) => l.includes("/400k")) };
};
const clean = { exit: 0, icanon: true, echo: true, cursorVisible: true, input: false, status: false };

test("every step fired in each run", () => {
  expect([A.marks.length, B.marks.length, C.marks.length, D.marks.length]).toEqual([stepsA.length, stepsB.length, stepsC.length, stepsD.length]);
});

test("run A: a lone Esc mid-stream stops the stream with no error line and the queued 'next' is sent and answered", () => {
  expect(A.stdout.includes("second line")).toBe(false);
  expect(A.stdout.includes("third line")).toBe(false);
  expect(A.stdout.includes("error:")).toBe(false);
  expect(hA.server.requests.length).toBe(2);
  const [a, b] = hA.server.requests;
  expect(b.time - a.time < 1500).toBe(true);
  expect(b.invariant).toBe(false);
  expect(b.status).toBe(200);
  expect(text(msgs(hA, 1).at(-1)!.content)).toBe("next");
  const ls = view(A, 8).lines;
  expect(ls.includes("● first line") && ls.includes("● after reply")).toBe(true);
  expect(ls.some((l) => /esc to stop|[⠀-⣿]/u.test(l))).toBe(false);
});

test("run B: Esc during a running command kills it within 2 s and commits '  Ran 1 shell command' then the stopped line", () => {
  expect(seen).toBeDefined();
  expect(gone).toBeDefined();
  expect(gone! - esc!).toBeLessThanOrEqual(2000);
  const ls = view(B).lines;
  const i = ls.indexOf("  Ran 1 shell command");
  expect(i).toBeGreaterThanOrEqual(0);
  const stopped = ls.indexOf("  stopped by esc, the reply above is incomplete");
  expect(stopped).toBeGreaterThan(i);
  expect(ls.slice(i + 1, stopped).every((l) => l === "")).toBe(true);
  expect(ls.some((l) => l.includes("[killed") || l.startsWith("  $ "))).toBe(false);
});

test("run B: the next request pairs the aborted call with a tool message ending '[killed: aborted]' and gets 'ok reply'", () => {
  expect(hB.server.requests.length).toBe(2);
  expect(hB.server.requests[1].invariant).toBe(false);
  const m = msgs(hB, 1);
  const call = m.findIndex((x) => x.role === "assistant" && x.tool_calls?.some((c) => c.id === "call_1"));
  expect(call).toBeGreaterThanOrEqual(0);
  expect(m[call + 1].role).toBe("tool");
  expect(m[call + 1].tool_call_id).toBe("call_1");
  expect(text(m[call + 1].content).trimEnd().endsWith("[killed: aborted]")).toBe(true);
  expect(text(m.at(-1)!.content)).toBe("again");
  expect(view(B).lines.includes("● ok reply")).toBe(true);
});

test("run C: Esc with no turn sends nothing and leaves 'abc'", () => {
  expect(view(C, 2).lines.at(-3)).toBe("❯ abc");
  expect(hC.server.requests.length).toBe(0);
});

test("run C: an arrow in one write does not abort, clear or insert", () => {
  expect(view(C, 3).lines.at(-3)).toBe("❯ abc");
});

test("run C: ESC then '[A' 10 ms apart is still an arrow, not inserted", () => {
  expect(view(C, 5).lines.at(-3)).toBe("❯ abc");
});

test("run C: Ctrl+C on 'abc' clears to '❯ '", () => {
  expect(view(C, 6).lines.at(-3)).toBe("❯");
});

test("run C: Ctrl+C twice quickly on empty input exits 0 restored with no live region left", () => {
  expect(restored(C)).toEqual(clean);
});

test("run D: Ctrl+C on empty input mid-turn exits 0 restored and the journal ends end aborted", () => {
  expect(restored(D)).toEqual(clean);
  const dir = dirs(hD)[0];
  const j = readFileSync(join(dir, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect([j.at(-1)?.type, j.at(-1)?.reason]).toEqual(["end", "aborted"]);
});
