import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S6", process.env.EVIDENCE_VERSION ?? "local", "exit");
const bin = process.env.MIZERO_BIN!;
const term = { bin: "env", args: ["TERM=xterm-256color", bin], cols: 100, rows: 30 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (ok: () => boolean, n = 100) => {
  for (let i = 0; i < n && !ok(); i++) await wait(50);
  return ok();
};
const pids = (m: string) => spawnSync("pgrep", ["-f", m]).stdout.toString().split("\n").filter((l) => l.trim()).map(Number);
const ps = (pid: number) => spawnSync("ps", ["-o", "ppid=,command=", "-p", String(pid)]).stdout.toString().trim();
const owner = (pid: number) => {
  for (let i = 0; i < 10 && pid > 1; i++) {
    const ppid = Number(ps(pid).split(/\s+/)[0]);
    if (ps(ppid).includes("pty_drive.py")) return pid;
    pid = ppid;
  }
  return 0;
};
const journal = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  const p = join(root, ids[0] ?? "none", "journal.jsonl");
  return (existsSync(p) ? readFileSync(p, "utf8") : "").split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
};
const view = (r: D, i?: number) => screen(i === undefined ? r.stdout : Buffer.from(r.stdout).subarray(0, r.marks[i]).toString(), 100, 30);
const sgr = (s: string) => [...s.matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => (m[1] === "" ? ["0"] : m[1].split(";")));

const hs: [H, string][] = [];
const make = async (script: Step[], dir: string) => {
  const h = await createHarness(script);
  hs.push([h, join(base, dir)]);
  return h;
};

const kill = async (sig: NodeJS.Signals) => {
  const step: Step = {};
  const h = await make([step], sig.toLowerCase());
  step.toolCalls = [{ id: "call_s", name: "bash", arguments: JSON.stringify({ command: h.marker, description: "Wait a long time here" }) }];
  const run = drive(h, { ...term, steps: [{ until: "❯ ", send: "go" }, { after: 200, send: "\r" }], timeoutMs: 20000 });
  const up = await waitFor(() => pids(h.marker).length > 0);
  await wait(3000);
  const pid = up ? owner(pids(h.marker)[0]) : 0;
  if (pid) process.kill(pid, sig);
  const r = await run;
  const gone = await waitFor(() => pids(h.marker).length === 0, 40);
  const lines = view(r).lines;
  return {
    up,
    signalled: pid > 0,
    icanon: r.icanon,
    echo: r.echo,
    markerGone: gone,
    endRow: journal(h).some((x) => x?.type === "end"),
    input: lines.includes("❯"),
    status: lines.some((l) => l.includes("/400k")),
  };
};

let sigint: Awaited<ReturnType<typeof kill>>;
let sighup: Awaited<ReturnType<typeof kill>>;
let C: D;
let E: D;
let F: D;

beforeAll(async () => {
  sigint = await kill("SIGINT");
  sighup = await kill("SIGHUP");

  const hC = await make([], "home");
  mkdirSync(join(hC.home, "proj"));
  const sh = `cd "${hC.home}" && H=$(pwd -P) && cd proj && exec env TERM=xterm-256color HOME="$H" "${bin}"`;
  C = await drive(hC, { bin: "sh", args: ["-c", sh], cols: 120, rows: 24, steps: [{ until: "❯ ", send: "/exit" }, { after: 300, send: "\r" }], timeoutMs: 8000 });

  const hE = await make([{ text: "hello\n" }, { text: "fine" }], "compact");
  E = await drive(hE, {
    ...term,
    steps: [
      { until: "❯ ", send: "hi" },
      { after: 200, send: "\r" },
      { until: "hello" },
      { after: 300, send: "/compact" },
      { after: 200, send: "\r" },
      { until: "nothing to compact yet" },
      { after: 300, send: "hi" },
      { after: 200, send: "\r" },
      { until: "fine" },
      { after: 300, send: "/exit" },
      { after: 200, send: "\r" },
    ],
    timeoutMs: 20000,
  });

  const hF = await make([{ text: "AA\x1b[7mBB\x1b[?25lCC\tDD\x1b[2JZZ-END" }], "escapes");
  F = await drive(hF, {
    ...term,
    steps: [
      { until: "❯ ", send: "hi" },
      { after: 200, send: "\r" },
      { until: "ZZ-END" },
      { after: 300, send: "/exit" },
      { after: 200, send: "\r" },
    ],
    timeoutMs: 15000,
  });
}, 120000);

afterAll(async () => {
  const rs = await Promise.allSettled(hs.map(([h, d]) => h.cleanup(d)));
  const bad = rs.find((r) => r.status === "rejected");
  if (bad) throw (bad as PromiseRejectedResult).reason;
}, 30000);

const clean = { up: true, signalled: true, icanon: true, echo: true, markerGone: true, endRow: true, input: false, status: false };

test("rule 19: SIGINT 3 s into a bash call restores the terminal, kills the command, writes an end row, leaves no live region", () => {
  expect(sigint).toEqual(clean);
});

test("rule 19: SIGHUP 3 s into a bash call restores the terminal, kills the command, writes an end row, leaves no live region", () => {
  expect(sighup).toEqual(clean);
});

test("rule 13: with cwd $HOME/proj the status line ends with ~/proj", () => {
  const line = view(C, 0).lines.find((l) => l.includes("/400k")) ?? "";
  expect([line.length > 0, line.endsWith(" · ~/proj")]).toEqual([true, true]);
});

test("rule 1: exactly one empty line after '● hello' and between 'nothing to compact yet' and the next '❯ hi'", () => {
  const lines = view(E).lines;
  const h = lines.indexOf("● hello");
  const n = lines.indexOf("nothing to compact yet");
  const j = lines.indexOf("❯ hi", n);
  expect([E.marks.length, h >= 0, n > h, j > n]).toEqual([11, true, true, true]);
  expect({ blankAfterHello: lines[h + 1] === "" && lines[h + 2] !== "", blanksAfterCompact: lines.slice(n + 1, j).filter((l) => l === "").length, rowsBetween: j - n - 1 }).toEqual({ blankAfterHello: true, blanksAfterCompact: 1, rowsBetween: 1 });
});

test("rules 6 and 14: reply escapes do not reach the terminal and a tab shows as spaces", () => {
  const out = F.stdout;
  const at = out.indexOf("AA");
  const from = out.indexOf("BB", at);
  const to = out.indexOf("CC", from);
  expect([F.marks.length, at >= 0, from > at, to > from]).toEqual([5, true, true, true]);
  const line = view(F).lines.find((l) => l.includes("CC")) ?? "";
  expect({ sgr7: sgr(out).includes("7"), hideInReply: out.slice(from, to).includes("\x1b[?25l"), clear: out.includes("\x1b[2J"), tabAsSpaces: /CC +DD/.test(line) }).toEqual({
    sgr7: false,
    hideInReply: false,
    clear: false,
    tabAsSpaces: true,
  });
});
