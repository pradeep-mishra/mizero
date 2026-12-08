import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const answer = "There are 3 files here.";
const lsCall: Step = {
  toolCalls: [{ id: "call_ls", name: "bash", arguments: JSON.stringify({ command: "ls | wc -l", description: "Count files in this folder" }) }],
};
const frame = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer } }] })}\n\n`;

async function harness(script: Step[]) {
  const h = await createHarness(script);
  harnesses.push(h);
  for (const n of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(h.work, n), n);
  return h;
}

const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(ok()).toBe(true);
};

test("path 1: -p prints the answer on stdout, progress on stderr, exit 0, two paired requests", async () => {
  const h = await harness([lsCall, { text: answer }]);
  const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(r.stderr).toContain("ls | wc -l");
  expect(h.server.requests).toHaveLength(2);
  const first = JSON.parse(h.server.requests[0].body).messages;
  expect(first.some((m: any) => m.role === "user" && String(JSON.stringify(m.content)).includes("count files here"))).toBe(true);
  const second = JSON.parse(h.server.requests[1].body).messages;
  const at = second.findIndex((m: any) => m.role === "assistant" && m.tool_calls?.[0]?.id === "call_ls");
  expect(at).toBeGreaterThanOrEqual(0);
  expect(second[at + 1]).toMatchObject({ role: "tool", tool_call_id: "call_ls" });
  expect(JSON.stringify(second[at + 1].content)).toMatch(/\b3\b/);
}, 20000);

test.each([
  ["inside a data: line", 3],
  ["inside a JSON string", frame.indexOf(answer) + 5],
  ["between \\n\\n", frame.indexOf("\n\n") + 1],
])("path 8: a reply split %s gives the same stdout", async (_n, cut) => {
  const h = await harness([lsCall, { text: answer, split: [cut] }]);
  const r = await h.run(["-p", "count files here"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
  expect(h.server.requests).toHaveLength(2);
}, 20000);

test("path 2: --json prints one design 1.7 event per line, ending with done", async () => {
  const types = ["text", "reasoning", "tool_start", "tool_end", "status", "retry", "notice", "error", "done"];
  const h = await harness([lsCall, { text: answer }]);
  const r = await h.run(["-p", "count files here", "--json"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  expect(lines.length).toBeGreaterThan(1);
  const events = lines.map((l) => JSON.parse(l));
  for (const e of events) expect(types).toContain(e.type);
  expect(events.at(-1)).toMatchObject({ type: "done", reply: answer });
  expect(events.find((e) => e.type === "tool_start")).toMatchObject({ id: "call_ls", command: "ls | wc -l" });
  expect(events.find((e) => e.type === "tool_end")).toMatchObject({ id: "call_ls", exit: 0 });
  expect(h.server.requests).toHaveLength(2);
}, 20000);

test("path 7: SIGINT during a slow reply exits 130 with no leftover process", async () => {
  const h = await harness([{ text: answer, delayMs: 10000 }]);
  const run = h.run(["-p", "count files here"], { timeoutMs: 15000 });
  await waitFor(() => h.server.requests.length === 1);
  run.kill("SIGINT");
  const r = await run;
  expect(r.status).toBe(130);
  expect(r.timedOut).toBe(false);
  expect(spawnSync("pgrep", ["-g", String(run.pid)]).status).toBe(1);
}, 20000);

test("path 7: SIGINT while a bash call runs exits 130 and kills the command", async () => {
  const step: Step = {};
  const h = await harness([step]);
  step.toolCalls = [{ id: "call_s", name: "bash", arguments: JSON.stringify({ command: h.marker, description: "Wait a long time here" }) }];
  const run = h.run(["-p", "wait"], { timeoutMs: 15000 });
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 0);
  run.kill("SIGINT");
  const r = await run;
  expect(r.status).toBe(130);
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 1);
}, 20000);

test("-p with --confirm prints one plain error: line, exit 1, no request", async () => {
  const h = await harness([]);
  const r = await h.run(["-p", "x", "--confirm"], { timeoutMs: 15000 });
  expect(r.status).toBe(1);
  const out = (r.stdout + r.stderr).trim().split("\n");
  expect(out).toHaveLength(1);
  expect(out[0]).toMatch(/^error: /);
  expect(h.server.requests).toHaveLength(0);
}, 20000);

test("S3: a length-cut reply is joined on stdout and in done.reply", async () => {
  const parts: Step[] = [{ text: "Part one, ", finishReason: "length" }, { text: "part two." }];
  const h = await harness([...parts, ...parts.map((s) => ({ ...s }))]);
  const r = await h.run(["-p", "go"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe("Part one, part two.");
  const j = await h.run(["-p", "go", "--json"], { timeoutMs: 15000 });
  expect(j.status).toBe(0);
  const events = j.stdout.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
  expect(events.at(-1)).toMatchObject({ type: "done", reply: "Part one, part two." });
}, 40000);

test("path 7: SIGTERM while a bash call runs kills the command and mizero exits", async () => {
  const step: Step = {};
  const h = await harness([step]);
  step.toolCalls = [{ id: "call_t", name: "bash", arguments: JSON.stringify({ command: h.marker, description: "Wait a long time here" }) }];
  const run = h.run(["-p", "wait"], { timeoutMs: 15000 });
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 0);
  run.kill("SIGTERM");
  const r = await run;
  expect(r.timedOut).toBe(false);
  expect(r.status === 143 || r.signal === "SIGTERM").toBe(true);
  await waitFor(() => spawnSync("pgrep", ["-f", h.marker]).status === 1);
  expect(spawnSync("pgrep", ["-g", String(run.pid)]).status).toBe(1);
}, 20000);

test("path 7: --json stopped by SIGINT during a slow reply exits 130 ending with an error event", async () => {
  const h = await harness([{ text: answer, delayMs: 10000 }]);
  const run = h.run(["-p", "count files here", "--json"], { timeoutMs: 15000 });
  await waitFor(() => h.server.requests.length === 1);
  run.kill("SIGINT");
  const r = await run;
  expect(r.status).toBe(130);
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  expect(lines.length).toBeGreaterThan(0);
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ type: "error" });
}, 20000);

test("S3: after a length cut the next request ends with the partial reply and a [harness] continue note", async () => {
  const h = await harness([{ text: "Part one, ", finishReason: "length" }, { text: "part two." }]);
  const r = await h.run(["-p", "go"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe("Part one, part two.");
  expect(h.server.requests).toHaveLength(2);
  const msgs = JSON.parse(h.server.requests[1].body).messages;
  expect(msgs.at(-3)).toMatchObject({ role: "assistant", content: "Part one, " });
  expect(msgs.at(-2).role).toBe("user");
  expect(String(msgs.at(-2).content).startsWith("[harness]")).toBe(true);
  expect(String(msgs.at(-1).content).startsWith("[mizero] turn 1 · ")).toBe(true);
}, 20000);

test("S3: a length cut then a tool call never sends two assistant messages in a row or ends on assistant", async () => {
  const echo: Step = { text: "check.", toolCalls: [{ id: "call_e", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Print a short greeting" }) }] };
  const h = await harness([{ text: "Let me ", finishReason: "length" }, echo, { text: "Done." }]);
  const r = await h.run(["-p", "go"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(h.server.requests).toHaveLength(3);
  for (const q of h.server.requests) {
    const roles = JSON.parse(q.body).messages.map((m: any) => m.role);
    expect(roles.at(-1)).not.toBe("assistant");
    expect(roles.some((x: string, i: number) => x === "assistant" && roles[i + 1] === "assistant")).toBe(false);
  }
}, 20000);
