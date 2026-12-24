import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type Message = { role?: string; content?: unknown };
type Seen = { status: number; stdout: string; stderr: string; elapsed: number };

const repeats = 5;
const holdMs = 6000;
const parts = ["alpha\n", "beta\n", "gamma\n"];
const firstFrameBytes = Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: parts[0] } }] })}\n\n`);
const aborted = { type: "error", kind: "aborted", message: "aborted" };

const signalScript = `
import json, os, signal, subprocess, sys, time
binary, name, mode, go, args = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5:]
started = time.time()
child = subprocess.Popen([binary, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
head = b""
if mode == "text":
    head = child.stdout.readline()
else:
    while not os.path.exists(go) and time.time() - started < 20:
        time.sleep(0.005)
child.send_signal(getattr(signal, name))
out, err = child.communicate(timeout=20)
print(json.dumps({"status": child.returncode, "stdout": (head + out).decode("utf8", "replace"), "stderr": err.decode("utf8", "replace"), "elapsed": time.time() - started}))
`;

const closedScript = `
import json, os, subprocess, sys, time
binary, args = sys.argv[1], sys.argv[2:]
read_end, write_end = os.pipe()
os.close(read_end)
started = time.time()
done = subprocess.run([binary, *args], stdin=subprocess.DEVNULL, stdout=write_end, stderr=subprocess.PIPE)
print(json.dumps({"status": done.returncode, "stdout": "", "stderr": done.stderr.decode("utf8", "replace"), "elapsed": time.time() - started}))
`;

const wireOf = (body: string) => (JSON.parse(body).messages as Message[]).filter((m) => m.role !== "system");
const shape = (m: Message) => [m.role, m.content];

async function session(label: string, script: Step[], start: (h: Awaited<ReturnType<typeof createHarness>>, typed: string) => Promise<Seen>, expectation: (seen: Seen, typed: string) => string[], wholeTurn?: string) {
  const typed = `keep ${randomBytes(4).toString("hex")}`;
  const next = `next ${randomBytes(4).toString("hex")}`;
  const h = await createHarness(script);
  const issues: string[] = [];
  const root = join(h.home, ".mizero", "sessions");
  let transcript: string | null = null;
  let resumeBody = "";
  let journal = "";
  try {
    const seen = await start(h, typed);
    issues.push(...expectation(seen, typed));
    const id = existsSync(root) ? readdirSync(root)[0] : undefined;
    transcript = id && existsSync(join(root, id, "transcript.json")) ? readFileSync(join(root, id, "transcript.json"), "utf8") : null;
    journal = id && existsSync(join(root, id, "journal.jsonl")) ? readFileSync(join(root, id, "journal.jsonl"), "utf8") : "";
    let saved: Message[] | undefined;
    try {
      saved = transcript === null ? undefined : (JSON.parse(transcript) as Message[]);
    } catch {
      issues.push("transcript.json is not valid JSON");
    }
    const wanted = wholeTurn === undefined ? [["user", typed]] : [["user", typed], ["assistant", wholeTurn]];
    if (!saved) issues.push("transcript.json is absent when the process exits");
    else if (JSON.stringify(saved.slice(0, wanted.length).map(shape)) !== JSON.stringify(wanted) || saved.length !== wanted.length + (wholeTurn === undefined ? 0 : 1))
      issues.push(`transcript.json holds ${JSON.stringify(saved.map(shape))}`);
    else if (wholeTurn !== undefined && !/^\[mizero\] turn 1 · /.test(String(saved[2]!.content))) issues.push("the whole turn does not end with the status note");
    if (id && wholeTurn === undefined) {
      const resumed = await h.run(["--resume", id, "-p", next], { timeoutMs: 20000 });
      if (resumed.status !== 0 || resumed.stderr !== "") issues.push(`--resume failed or warned: status ${resumed.status}, stderr ${JSON.stringify(resumed.stderr)}`);
      const request = h.server.requests[script.length - 1];
      resumeBody = request?.body ?? "";
      if (h.server.requests.length !== script.length || JSON.stringify(wireOf(resumeBody).map(shape)) !== JSON.stringify([["user", typed], ["user", next]]))
        issues.push(`the --resume request holds ${resumeBody ? JSON.stringify(wireOf(resumeBody).map(shape)) : "nothing"} after ${h.server.requests.length} requests`);
    }
  } finally {
    const out = join(".ril", "evidence", "S17", process.env.EVIDENCE_VERSION ?? "local", "job5", `headless-${label.replace(/\W+/g, "-")}`);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    if (transcript !== null) writeFileSync(join(out, "transcript.json"), transcript);
    if (resumeBody) writeFileSync(join(out, "resume-request.json"), resumeBody);
    if (journal) writeFileSync(join(out, "journal.jsonl"), journal);
  }
  const failure = await h.cleanup().then(
    () => undefined,
    (e) => e as Error,
  );
  expect(issues, label).toEqual([]);
  if (failure) throw failure;
}

const jsonLines = (text: string) => text.split("\n").filter(Boolean).map((l) => JSON.parse(l));

async function signalRun(name: "SIGINT" | "SIGTERM", mode: "request" | "text", n: number) {
  const code = name === "SIGINT" ? 130 : 143;
  const held: Step = mode === "request" ? { text: "never", delayMs: holdMs } : { text: parts, split: [firstFrameBytes], gapMs: holdMs };
  await session(
    `${name} during ${mode === "request" ? "the request wait" : "streamed text"}, run ${n} of ${repeats}`,
    [held, { text: "resumed ok" }],
    async (h, typed) => {
      const go = join(h.root, "go");
      const pending = h.run(["-c", signalScript, process.env.MIZERO_BIN!, name, mode, go, "-p", typed, "--json"], { bin: "python3", timeoutMs: 30000 });
      if (mode === "request") {
        while (h.server.requests.length < 1) await new Promise((r) => setTimeout(r, 5));
        writeFileSync(go, "");
      }
      return JSON.parse((await pending).stdout) as Seen;
    },
    (seen) => {
      const issues: string[] = [];
      if (seen.status !== code) issues.push(`exit ${seen.status}, expected ${code}`);
      if (seen.stderr !== "") issues.push(`stderr ${JSON.stringify(seen.stderr)}`);
      const events = jsonLines(seen.stdout);
      const texts = events.slice(0, -1);
      if (JSON.stringify(events.at(-1)) !== JSON.stringify(aborted)) issues.push(`the last event is ${JSON.stringify(events.at(-1))}`);
      if (texts.some((e, i) => JSON.stringify(e) !== JSON.stringify({ type: "text", delta: parts[i] }))) issues.push(`stdout is not a prefix of the scripted events: ${JSON.stringify(texts)}`);
      if (mode === "text" && texts.length < 1) issues.push("no text event before the signal");
      if (mode === "request" && texts.length) issues.push("text events during the request wait");
      return issues;
    },
  );
}

for (const name of ["SIGINT", "SIGTERM"] as const)
  for (const mode of ["request", "text"] as const)
    test(`-p --json with ${name} during ${mode === "request" ? "the request wait" : "streamed text"}`, async () => {
      for (let n = 1; n <= repeats; n++) await signalRun(name, mode, n);
    }, 300000);

test("-p --json with stdout closed before any byte: the abort lands at the first event write", async () => {
  for (let n = 1; n <= repeats; n++)
    await session(
      `closed stdout, run ${n} of ${repeats}`,
      [{ text: parts, delayMs: 1500 }, { text: "resumed ok" }],
      async (h, typed) => JSON.parse((await h.run(["-c", closedScript, process.env.MIZERO_BIN!, "-p", typed, "--json"], { bin: "python3", timeoutMs: 30000 })).stdout) as Seen,
      (seen) => {
        const issues: string[] = [];
        if (seen.status !== 141) issues.push(`exit ${seen.status}, expected 141`);
        if (seen.stderr !== "") issues.push(`stderr ${JSON.stringify(seen.stderr)}`);
        if (seen.elapsed < 1.2) issues.push(`the process ended after ${seen.elapsed} s, before the held response`);
        return issues;
      },
    );
}, 300000);

test("plain -p into a closed pipe still finishes with exit 0 and saves the whole turn", async () => {
  await session(
    "plain -p into a closed pipe",
    [{ text: parts }],
    async (h, typed) => JSON.parse((await h.run(["-c", closedScript, process.env.MIZERO_BIN!, "-p", typed], { bin: "python3", timeoutMs: 30000 })).stdout) as Seen,
    (seen) => (seen.status === 0 ? [] : [`exit ${seen.status}, expected 0`]),
    parts.join(""),
  );
}, 60000);
