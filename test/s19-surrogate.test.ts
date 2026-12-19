import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;

const eventBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const script = (pieces: string[]): Step => ({ text: pieces, split: [eventBytes(pieces[0]!)], gapMs: 4 });
const pair = ["hello \ud83d", "\ude00 world\n"];
const lone = ["hello \ud83d", " world\n"];
const hs: H[] = [];

const headless = async (pieces: string[], extra: string[]) => {
  const h = await createHarness([script(pieces)]);
  hs.push(h);
  const r = await h.run(["-p", "go", ...extra], { timeoutMs: 15000 });
  return { status: r.status, stdout: r.stdout, requests: h.server.requests.length };
};

const tui = async (pieces: string[]) => {
  const h = await createHarness([script(pieces)]);
  hs.push(h);
  const r = await drive(h, {
    bin: "env",
    args: ["TERM=xterm-256color", process.env.MIZERO_BIN!],
    cols: 100,
    rows: 30,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "world", after: 500 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }],
  });
  const shown = screen(Buffer.from(r.stdout).toString(), 100, 30).lines.filter((l) => l.includes("hello"));
  return { exit: r.exit, marks: r.marks.length, shown, requests: h.server.requests.length };
};

afterAll(async () => {
  const errors: unknown[] = [];
  for (const h of hs) await h.cleanup().catch((e) => errors.push(e));
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

let pairTui: Awaited<ReturnType<typeof tui>>;
let loneTui: Awaited<ReturnType<typeof tui>>;
beforeAll(async () => {
  pairTui = await tui(pair);
  loneTui = await tui(lone);
}, 90000);

test("TUI: a pair split across two events shows hello 😀 world, one request, exit 0", () => {
  expect([pairTui.exit, pairTui.marks, pairTui.requests]).toEqual([0, 5, 1]);
  expect(pairTui.shown.at(-1)).toBe("● hello 😀 world");
});

test("TUI: a lone high half followed by plain text shows U+FFFD, one request, exit 0", () => {
  expect([loneTui.exit, loneTui.marks, loneTui.requests]).toEqual([0, 5, 1]);
  expect(loneTui.shown.at(-1)).toBe("● hello \ufffd world");
});

test("-p plain: a pair split across two events prints hello 😀 world, one request, exit 0", async () => {
  expect(await headless(pair, [])).toEqual({ status: 0, stdout: "hello 😀 world\n\n", requests: 1 });
});

test("-p plain: a lone high half prints U+FFFD, one request, exit 0", async () => {
  expect(await headless(lone, [])).toEqual({ status: 0, stdout: "hello \ufffd world\n\n", requests: 1 });
});

const events = (stdout: string) =>
  stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l.replace(/(\d+)s"/, '0s"')));

test("-p --json: a pair split across two events gives the same text events and a done reply with 😀, one request, exit 0", async () => {
  const r = await headless(pair, ["--json"]);
  expect([r.status, r.requests]).toEqual([0, 1]);
  expect(events(r.stdout)).toEqual([
    { type: "text", delta: "hello \ud83d" },
    { type: "text", delta: "\ude00 world\n" },
    { type: "status", line: "[mizero] turn 1 · context 0/400k · in 0 out 0 · 0s" },
    { type: "done", reply: "hello 😀 world\n" },
  ]);
});

test("-p --json: a lone high half is kept as the escape in the text event and the done reply, one request, exit 0", async () => {
  const r = await headless(lone, ["--json"]);
  expect([r.status, r.requests]).toEqual([0, 1]);
  expect(events(r.stdout)).toEqual([
    { type: "text", delta: "hello \ud83d" },
    { type: "text", delta: " world\n" },
    { type: "status", line: "[mizero] turn 1 · context 0/400k · in 0 out 0 · 0s" },
    { type: "done", reply: "hello \ud83d world\n" },
  ]);
});
