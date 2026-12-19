import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

vi.setConfig({ testTimeout: 30000 });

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

const resumed = async (extra: string[]) => {
  const h = await createHarness([script(lone), { text: "ok" }]);
  hs.push(h);
  expect((await h.run(["-p", "go"], { timeoutMs: 15000 })).status).toBe(0);
  const r = await h.run(["--resume", ...extra], { timeoutMs: 15000 });
  const second = JSON.parse(h.server.requests[1]!.body).messages.filter((m: { role: string }) => m.role !== "system");
  return { r, h, second };
};

test("--resume of a session whose transcript holds a lone high half loads, sends it back as the same text and answers, exit 0", async () => {
  const { r, h, second } = await resumed(["-p", "again"]);
  expect([r.status, h.server.requests.length]).toEqual([0, 2]);
  expect(r.stdout).toBe("ok\n");
  expect(second[0]).toEqual({ role: "user", content: "go" });
  expect(second[1]).toEqual({ role: "assistant", content: "hello \ud83d world\n" });
  expect(second.at(-1)).toEqual({ role: "user", content: "again" });
});

test("--resume in the TUI of a session whose transcript holds a lone high half loads, shows the one-line resumed banner with 1 turns and nothing else, exit 0", async () => {
  const h = await createHarness([script(lone)]);
  hs.push(h);
  expect((await h.run(["-p", "go"], { timeoutMs: 15000 })).status).toBe(0);
  const r = await drive(h, {
    bin: "env",
    args: ["TERM=xterm-256color", process.env.MIZERO_BIN!, "--resume"],
    cols: 100,
    rows: 30,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", after: 600 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }],
  });
  const rows = screen(Buffer.from(r.stdout).toString(), 100, 30).lines.filter((l) => l.trim());
  expect(r.exit).toBe(0);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatch(/^resumed session \d{8}-\d{6}-[0-9a-f]{4} · 1 turns · /);
});

const frame = (choice: object) => `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
const sse = (frames: string[]): Step => ({ status: 200, headers: { "content-type": "text/event-stream" }, body: frames.join("") + "data: [DONE]\n\n" });
const text = (t: string) => frame({ index: 0, delta: { content: t } });
const reason = (t: string) => frame({ index: 0, delta: { reasoning: t } });
const stop = (r: string) => frame({ index: 0, delta: {}, finish_reason: r });
const head = frame({ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "bash", arguments: "" } }] } });
const args = (a: string) => frame({ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: a } }] } });
const bashCall = (argumentsText: string) => sse([head, args(argumentsText), stop("tool_calls")]);
const finished = sse([text("done"), stop("stop")]);
const rawLone = bashCall('{"command":"echo A\ud83dB","description":"w"}');
const escapedLone = bashCall('{"command":"echo A\\ud83dB","description":"w"}');
const nerdIcon = "\u{F0001}";
const nerdTool = bashCall(JSON.stringify({ command: "printf '\\363\\260\\200\\201 folder\\n'", description: "w" }));

const sessionDir = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return join(root, readdirSync(root)[0]!);
};
const sessionText = (h: H, name: string) => readFileSync(join(sessionDir(h), name), "utf8");
const outputHex = (h: H) => readFileSync(join(sessionDir(h), "outputs", readdirSync(join(sessionDir(h), "outputs"))[0]!)).toString("hex");
const toolMessage = (messages: { role: string; content?: string }[]) => messages.find((m) => m.role === "tool")!.content?.replace(/, \d+(?:\.\d+)?s\]$/, ", 0s]");
const transcriptTool = (h: H) => toolMessage(JSON.parse(sessionText(h, "transcript.json")));
const secondRequestTool = (h: H) => toolMessage(JSON.parse(h.server.requests[1]!.body).messages);
const jsonEvents = (stdout: string) => stdout.trim().split("\n").map((l) => JSON.parse(l.replace(/\d+(?:\.\d+)?s(["\]])/g, "0s$1")));

const toolRun = async (script: Step[], argv: string[]) => {
  const h = await createHarness(script);
  hs.push(h);
  const r = await h.run(argv, { timeoutMs: 15000 });
  return { h, r };
};

test("-p --json, a raw lone half in tool arguments: bash gets U+FFFD, the tool result, transcript, request 2 and output file hold U+FFFD, the journal row keeps the escape", async () => {
  const { h, r } = await toolRun([rawLone, finished], ["-p", "go", "--json"]);
  expect(r.status).toBe(0);
  const events = jsonEvents(r.stdout);
  expect(events[0]).toEqual({ type: "tool_start", id: "c1", description: "w", command: "echo A\ud83dB" });
  expect(events[1]).toMatchObject({ type: "tool_end", id: "c1", output: "A\ufffdB\n[exit 0, 0s]", exit: 0 });
  expect(outputHex(h)).toBe("41efbfbd420a");
  expect(transcriptTool(h)).toBe("A\ufffdB\n[exit 0, 0s]");
  expect(secondRequestTool(h)).toBe("A\ufffdB\n[exit 0, 0s]");
  expect(sessionText(h, "journal.jsonl")).toContain('"command":"echo A\\ud83dB"');
});

test("-p plain, a raw lone half in tool arguments: stderr shows the command with U+FFFD", async () => {
  const { r } = await toolRun([rawLone, finished], ["-p", "go"]);
  expect([r.status, r.stdout, r.stderr]).toEqual([0, "done\n", "$ echo A\ufffdB\n"]);
});

test("-p --json, a lone half escaped inside the arguments JSON text runs the command with U+FFFD as on TS", async () => {
  const { h, r } = await toolRun([escapedLone, finished], ["-p", "go", "--json"]);
  expect(r.status).toBe(0);
  const events = jsonEvents(r.stdout);
  expect(events[0]).toEqual({ type: "tool_start", id: "c1", description: "w", command: "echo A\ud83dB" });
  expect(events[1]).toMatchObject({ type: "tool_end", id: "c1", output: "A\ufffdB\n[exit 0, 0s]", exit: 0 });
  expect(outputHex(h)).toBe("41efbfbd420a");
  expect(transcriptTool(h)).toBe("A\ufffdB\n[exit 0, 0s]");
  expect(sessionText(h, "journal.jsonl")).toContain('"command":"echo A\\ud83dB"');
});

test("-p plain, a lone half escaped inside the arguments JSON text: stderr shows the command with U+FFFD", async () => {
  const { r } = await toolRun([escapedLone, finished], ["-p", "go"]);
  expect([r.status, r.stdout, r.stderr]).toEqual([0, "done\n", "$ echo A\ufffdB\n"]);
});

test("a real U+F0001 in tool output passes unchanged to the output file, the tool result, the transcript and request 2", async () => {
  const { h, r } = await toolRun([nerdTool, finished], ["-p", "go", "--json"]);
  expect(r.status).toBe(0);
  expect(outputHex(h)).toBe("f3b0808120666f6c6465720a");
  expect(jsonEvents(r.stdout)[1]).toMatchObject({ type: "tool_end", output: `${nerdIcon} folder\n[exit 0, 0s]` });
  expect(transcriptTool(h)).toBe(`${nerdIcon} folder\n[exit 0, 0s]`);
  expect(secondRequestTool(h)).toBe(`${nerdIcon} folder\n[exit 0, 0s]`);
});

test("a real U+F0001 in the -p prompt reaches request 1 and the transcript unchanged", async () => {
  const { h, r } = await toolRun([sse([text("ok"), stop("stop")])], ["-p", `go ${nerdIcon} folder`]);
  expect(r.status).toBe(0);
  const user = (messages: { role: string; content: string }[]) => messages.find((m) => m.role === "user")!.content;
  expect(user(JSON.parse(h.server.requests[0]!.body).messages)).toBe(`go ${nerdIcon} folder`);
  expect(user(JSON.parse(sessionText(h, "transcript.json")))).toBe(`go ${nerdIcon} folder`);
});

test("a real U+F0001 typed in the TUI shows in the strip and the sent row, and is saved unchanged", async () => {
  const h = await createHarness([sse([text("ok"), stop("stop")])]);
  hs.push(h);
  const r = await drive(h, {
    bin: "env",
    args: ["TERM=xterm-256color", process.env.MIZERO_BIN!],
    cols: 100,
    rows: 30,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", send: `go ${nerdIcon} x` }, { after: 500 }, { send: "\r" }, { until: "ok", after: 500 }, { send: "/exit" }, { after: 300, send: "\r" }],
  });
  const rowsAt = (mark: number) => screen(Buffer.from(r.stdout).subarray(0, r.marks[mark]).toString(), 100, 30).lines.filter((l) => l.trim());
  expect(r.exit).toBe(0);
  expect(rowsAt(1)).toContain(`❯ go ${nerdIcon} x`);
  expect(rowsAt(3)[0]).toBe(`❯ go ${nerdIcon} x`);
  expect(JSON.parse(sessionText(h, "transcript.json"))[0].content).toBe(`go ${nerdIcon} x`);
});

const reasoningReply = (pieces: string[]) => sse([...pieces.map(reason), text("answer END"), stop("stop")]);

test("-p --json, a reasoning pair split across two deltas is saved in the transcript as the one character", async () => {
  const { h, r } = await toolRun([reasoningReply(["think \ud83d", "\ude00 more"])], ["-p", "go", "--json"]);
  expect(r.status).toBe(0);
  expect(JSON.parse(sessionText(h, "transcript.json"))[1].reasoning).toBe("think 😀 more");
  expect(sessionText(h, "transcript.json")).toContain('"reasoning": "think 😀 more"');
});

test("TUI, a reasoning pair split across two deltas: Ctrl+O shows think 😀 more and the collapsed line says 3 tokens", async () => {
  const h = await createHarness([reasoningReply(["think \ud83d", "\ude00 more"])]);
  hs.push(h);
  const r = await drive(h, {
    bin: "env",
    args: ["TERM=xterm-256color", process.env.MIZERO_BIN!],
    cols: 100,
    rows: 30,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "answer END", after: 600 }, { send: "\x0f" }, { after: 600 }, { send: "/exit" }, { after: 300, send: "\r" }],
  });
  const rowsAt = (mark: number) => screen(Buffer.from(r.stdout).subarray(0, r.marks[mark]).toString(), 100, 30).lines.filter((l) => l.trim());
  expect(rowsAt(2).slice(0, 3)).toEqual(["❯ go", "  thought for 3 tokens (ctrl+o to expand)", "● answer END"]);
  expect(rowsAt(4).slice(0, 4)).toEqual(["❯ go", "  thought for 3 tokens (ctrl+o to expand)", "● answer END", "  think 😀 more"]);
});

test("--resume of a session holding lone halves shows the context estimate with each lone half counted as one unit: 1.4k", async () => {
  const h = await createHarness([sse([text("\ud83dx".repeat(2000)), stop("stop")])]);
  hs.push(h);
  expect((await h.run(["-p", "go"], { timeoutMs: 15000 })).status).toBe(0);
  const r = await drive(h, {
    bin: "env",
    args: ["TERM=xterm-256color", process.env.MIZERO_BIN!, "--resume"],
    cols: 100,
    rows: 30,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", after: 600 }, { send: "/exit" }, { after: 300, send: "\r" }],
  });
  const rows = screen(Buffer.from(r.stdout).subarray(0, r.marks[0]).toString(), 100, 30).lines.filter((l) => l.trim());
  expect(rows.at(-1)).toBe("1.4k/400k · anthropic/claude-opus-5.5 · in 0 out 0");
});

const splitCall = (first: string, second: string): Step => sse([head, args(first), args(second), stop("tool_calls")]);

for (const [name, first, second] of [
  ["an escaped high half then a raw low half", '{"command":"echo \\ud83d', '\ude00","description":"w"}'],
  ["a raw high half then an escaped low half", '{"command":"echo \ud83d', '\\ude00","description":"w"}'],
] as const)
  test(`-p --json, tool arguments with ${name} across two deltas join as one character everywhere`, async () => {
    const { h, r } = await toolRun([splitCall(first, second), finished], ["-p", "go", "--json"]);
    expect(r.status).toBe(0);
    const events = jsonEvents(r.stdout);
    expect(events[0]).toEqual({ type: "tool_start", id: "c1", description: "w", command: "echo 😀" });
    expect(events[1]).toMatchObject({ type: "tool_end", id: "c1", output: "😀\n[exit 0, 0s]", exit: 0 });
    expect(outputHex(h)).toBe("f09f98800a");
    expect(sessionText(h, "journal.jsonl")).toContain('"command":"echo 😀"');
    expect(transcriptTool(h)).toBe("😀\n[exit 0, 0s]");
    expect(secondRequestTool(h)).toBe("😀\n[exit 0, 0s]");
  });

test("TUI, emphasis delimiters next to a lone half render as on TS: the delimiters stay out of the rows", async () => {
  const reply = "a**\ud83d b** c\nx *\ud83d y* z\nq **\ud83d** w\n(**\ud83d**) k\nm*\ud83d*n\nv **b\ud83d**c\nEND\n";
  const h = await createHarness([sse([text(reply), stop("stop")])]);
  hs.push(h);
  const r = await drive(h, {
    bin: "env",
    args: ["TERM=xterm-256color", process.env.MIZERO_BIN!],
    cols: 60,
    rows: 24,
    timeoutMs: 20000,
    steps: [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "END", after: 600 }, { send: "/exit" }, { after: 300, send: "\r" }],
  });
  const rows = screen(Buffer.from(r.stdout).subarray(0, r.marks[2]).toString(), 60, 24).lines.filter((l) => l.trim());
  expect(rows.slice(0, 8)).toEqual(["❯ go", "● a\ufffd b c", "  x \ufffd y z", "  q \ufffd w", "  (\ufffd) k", "  m\ufffdn", "  v b\ufffdc", "  END"]);
});

test("-p --json, an escaped pair split across two argument deltas joins as one character everywhere", async () => {
  const { h, r } = await toolRun([splitCall('{"command":"echo \\ud83d', '\\ude00","description":"w"}'), finished], ["-p", "go", "--json"]);
  expect(r.status).toBe(0);
  const events = jsonEvents(r.stdout);
  expect(events[0]).toEqual({ type: "tool_start", id: "c1", description: "w", command: "echo 😀" });
  expect(events[1]).toMatchObject({ type: "tool_end", id: "c1", output: "😀\n[exit 0, 0s]", exit: 0 });
  expect(outputHex(h)).toBe("f09f98800a");
  expect(sessionText(h, "journal.jsonl")).toContain('"command":"echo 😀"');
  expect(transcriptTool(h)).toBe("😀\n[exit 0, 0s]");
  expect(secondRequestTool(h)).toBe("😀\n[exit 0, 0s]");
});

test("-p --json, an escaped low half then a raw high half do not join: two replacement characters", async () => {
  const { h, r } = await toolRun([splitCall('{"command":"echo \\ude00', '\ud83d","description":"w"}'), finished], ["-p", "go", "--json"]);
  expect(r.status).toBe(0);
  const events = jsonEvents(r.stdout);
  expect(events[0]).toEqual({ type: "tool_start", id: "c1", description: "w", command: "echo \ude00\ud83d" });
  expect(events[1]).toMatchObject({ type: "tool_end", id: "c1", output: "\ufffd\ufffd\n[exit 0, 0s]", exit: 0 });
  expect(outputHex(h)).toBe("efbfbdefbfbd0a");
  expect(sessionText(h, "journal.jsonl")).toContain('"command":"echo \\ude00\\ud83d"');
  expect(transcriptTool(h)).toBe("\ufffd\ufffd\n[exit 0, 0s]");
  expect(secondRequestTool(h)).toBe("\ufffd\ufffd\n[exit 0, 0s]");
});
