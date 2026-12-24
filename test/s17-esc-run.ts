import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { expect } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive } from "./pty";

export type Moment = "request wait" | "retry wait" | "shrink" | "before the first token" | "streamed text" | "reasoning only" | "tool run" | "--confirm prompt";
export type Turn = "first" | "later";

type Message = { role?: string; content?: unknown; tool_calls?: { id: string }[]; tool_call_id?: string; toolCalls?: { id: string }[]; toolCallId?: string };
type Plan = {
  held: (marker: string) => Step;
  trigger: object[];
  anchor: "status" | "stopped";
  arrives: boolean;
  saved: "plain" | "tool" | "confirm";
  flags?: string[];
};
type Folder = Map<string, { mtime: bigint; bytes: Buffer } | null>;

const escape = "\x1b";
export const busy = "esc to stop · ";
const stopped = "stopped by esc, the reply above is incomplete";
const approvalPrompt = "run this command?";
const windowMs = 2000;
const holdMs = 6000;
const frameBytes = (delta: object) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
const call = (id: string, command: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Wait a while" }) });
export const heldReply: Step = { text: "never", delayMs: holdMs };
export const textParts = ["alpha line\n", "beta line\n"];
const thought = "pondering the question";
const bigReply = `${"x".repeat(99)}\n`.repeat(1200);

export const plans: Record<Moment, Plan> = {
  "request wait": { held: () => heldReply, trigger: [{ until: busy, after: 600, send: escape }], anchor: "status", arrives: true, saved: "plain" },
  "retry wait": {
    held: () => ({ status: 500, headers: { "retry-after": "5" }, body: "{}" }),
    trigger: [{ until: "retry 1 of 4", after: 300, send: escape }],
    anchor: "status",
    arrives: false,
    saved: "plain",
  },
  shrink: { held: () => heldReply, trigger: [{ until: busy, after: 600, send: escape }], anchor: "status", arrives: true, saved: "plain" },
  "before the first token": {
    held: () => ({ text: "never", split: [1], gapMs: holdMs }),
    trigger: [{ until: busy, after: 600, send: escape }],
    anchor: "status",
    arrives: true,
    saved: "plain",
  },
  "streamed text": {
    held: () => ({ text: textParts, split: [frameBytes({ content: textParts[0] })], gapMs: holdMs }),
    trigger: [{ until: "alpha line", after: 300, send: escape }],
    anchor: "stopped",
    arrives: true,
    saved: "plain",
  },
  "reasoning only": {
    held: () => ({ reasoning: thought, text: "never", split: [frameBytes({ reasoning: thought })], gapMs: holdMs }),
    trigger: [{ until: "thinking…", after: 300, send: escape }],
    anchor: "status",
    arrives: false,
    saved: "plain",
  },
  "tool run": {
    held: (marker) => ({ toolCalls: [call("call_1", marker)] }),
    trigger: [{ until: "running sleep", after: 500, send: escape }],
    anchor: "stopped",
    arrives: false,
    saved: "tool",
  },
  "--confirm prompt": {
    held: (marker) => ({ toolCalls: [call("call_1", "echo one"), call("call_2", marker)] }),
    trigger: [{ until: approvalPrompt }, { after: 300, send: "y" }, { until: approvalPrompt }, { after: 500, send: escape }],
    anchor: "stopped",
    arrives: false,
    saved: "confirm",
    flags: ["--confirm"],
  },
};

export const stampDriver = "import runpy,sys,time;f=sys.argv[1];sys.argv=sys.argv[2:];open(f,\"w\").write(repr(time.time()));runpy.run_path(sys.argv[0],run_name=\"__main__\")";

export const walk = (dir: string, prefix = ""): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]));

export const snapshot = (dir: string): Folder =>
  new Map(
    walk(dir).map((name) => {
      try {
        return [name, { mtime: statSync(join(dir, name), { bigint: true }).mtimeNs, bytes: readFileSync(join(dir, name)) }];
      } catch {
        return [name, null];
      }
    }),
  );

export const differences = (before: Folder, after: Folder, until: number) =>
  [...new Set([...before.keys(), ...after.keys()])].filter((name) => {
    const a = before.get(name);
    const b = after.get(name);
    if (b && Number(b.mtime / 1000000n) > until) return false;
    return !a || !b || a.mtime !== b.mtime || !a.bytes.equals(b.bytes);
  });

export const readIfThere = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);
const shape = (m: Message) => [m.role, m.content];
const wireOf = (body: string) => (JSON.parse(body).messages as Message[]).filter((m) => m.role !== "system");
const repeats = (moment: Moment, turn: Turn) => (moment === "shrink" || turn === "first" ? 20 : 5);

export const turnSteps = (later: boolean, setupText: string, message: string, idleStatus: string) => [
  { until: "❯ ", send: later ? setupText : message },
  { after: 100, send: "\r" },
  ...(later ? [{ until: idleStatus }, { after: 200, send: message }, { after: 100, send: "\r" }] : []),
];

export const markArrival = (h: Awaited<ReturnType<typeof createHarness>>, index: number, file: string) => {
  const timer = setInterval(() => {
    if (h.server.requests.length > index) {
      writeFileSync(file, "");
      clearInterval(timer);
    }
  }, 2);
  return timer;
};

export const gated = (steps: object[], file: string) => steps.map((s, i) => (i === steps.length - 1 ? { ...s, waitFile: file } : s));

export async function runMoment(moment: Moment, turn: Turn, outsideEdit = false) {
  if (moment === "shrink" && turn === "first") throw new Error("shrink runs on a later turn only");
  const count = outsideEdit ? 1 : repeats(moment, turn);
  for (let n = 1; n <= count; n++) await once(moment, turn, outsideEdit, n, `${moment}, ${turn} turn, run ${n} of ${count}`);
}

async function once(moment: Moment, turn: Turn, outsideEdit: boolean, runIndex: number, label: string) {
  const plan = plans[moment];
  const later = turn === "later";
  const tag = randomBytes(4).toString("hex");
  const setupText = `setup ${tag}`;
  const message = `keep ${tag}`;
  const nextText = `next ${tag}`;
  const shrinking = moment === "shrink";
  const usage = { prompt_tokens: shrinking ? 30000 : 1234, completion_tokens: 1 };
  const idleStatus = shrinking ? "\x1b[2m30k/40k · " : "\x1b[2m1.2k/400k · ";
  const held: Step = {};
  const script: Step[] = [...(later ? [{ text: shrinking ? bigReply : "setup reply", usage }] : []), held, { text: "resumed ok" }];
  const h = await createHarness(script);
  Object.assign(held, plan.held(h.marker));
  const configPath = join(h.home, ".mizero", "config.json");
  const configOf = (extra: object) => JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false, ...extra });
  if (shrinking) writeFileSync(configPath, configOf({ contextWindow: 40000 }));

  const heldIndex = later ? 1 : 0;
  const sessionDir = () => {
    const root = join(h.home, ".mizero", "sessions");
    const id = existsSync(root) ? readdirSync(root)[0] : undefined;
    return id ? { id, dir: join(root, id) } : undefined;
  };
  const transcriptPath = () => {
    const found = sessionDir();
    return found ? join(found.dir, "transcript.json") : "";
  };

  const teeFile = join(h.root, "pty-bytes");
  writeFileSync(teeFile, "");
  const reader = openSync(teeFile, "r");
  const decoder = new StringDecoder("utf8");
  let bytes = "";
  let position = 0;
  let turnFrom = -1;
  let scanFrom = -1;
  let baseline: Message[] = [];
  let outside: { list: Message[]; at: number } | undefined;
  let anchor: { at: number; frame: string; saved: string | null; folder: Folder } | undefined;
  const invalidReads: string[] = [];
  const writesInWindow = new Set<string>();
  let windowClosed = false;

  const pull = () => {
    const size = fstatSync(reader).size;
    if (size <= position) return;
    const chunk = Buffer.alloc(size - position);
    const got = readSync(reader, chunk, 0, chunk.length, position);
    position += got;
    bytes += decoder.write(chunk.subarray(0, got));
  };

  const land = (frame: string) => {
    const found = sessionDir();
    anchor = { at: Date.now(), frame, saved: found ? readIfThere(join(found.dir, "transcript.json")) : null, folder: found ? snapshot(found.dir) : new Map() };
  };

  const frameAround = (index: number) => {
    const from = bytes.lastIndexOf("\x1b[?2026h", index);
    const to = bytes.indexOf("\x1b[?2026l", index);
    return bytes.slice(from < 0 ? 0 : from, to < 0 ? undefined : to + 8);
  };

  const watchBytes = () => {
    pull();
    if (anchor) return;
    if (outsideEdit && !outside && h.server.requests.length > heldIndex) {
      const path = transcriptPath();
      const list = JSON.parse(readFileSync(path, "utf8")) as Message[];
      list[0]!.content = `edited ${tag}`;
      writeFileSync(path, JSON.stringify(list, null, 2));
      outside = { list, at: Date.now() };
    }
    if (turnFrom < 0) {
      turnFrom = bytes.indexOf(message);
      if (turnFrom >= 0 && later) baseline = JSON.parse(readIfThere(transcriptPath()) ?? "[]");
      return;
    }
    if (scanFrom < 0) {
      scanFrom = bytes.indexOf(busy, turnFrom);
      return;
    }
    if (plan.anchor === "stopped") {
      const at = bytes.indexOf(stopped, scanFrom);
      if (at >= 0) land(frameAround(at));
      return;
    }
    for (let end = bytes.indexOf("\x1b[?2026l", scanFrom); end >= 0 && !anchor; end = bytes.indexOf("\x1b[?2026l", scanFrom)) {
      const frame = bytes.slice(scanFrom, end);
      scanFrom = end + 8;
      const status = /\x1b\[2m(esc to stop · )?[\d.]+k?\/\d+k · /.exec(frame);
      if (status && !status[1]) land(frame);
    }
  };

  const watchTranscript = () => {
    const found = sessionDir();
    const raw = found ? readIfThere(join(found.dir, "transcript.json")) : null;
    if (raw !== null) {
      try {
        JSON.parse(raw);
      } catch {
        invalidReads.push(raw.slice(0, 80));
      }
    }
    if (anchor && found && !windowClosed) {
      for (const name of differences(anchor.folder, snapshot(found.dir), anchor.at + windowMs)) writesInWindow.add(name);
      if (Date.now() >= anchor.at + windowMs) windowClosed = true;
    }
  };

  const arrivedFile = join(h.root, "arrived");
  const arrivalTimer = markArrival(h, heldIndex, arrivedFile);
  const steps = [
    ...turnSteps(later, setupText, message, idleStatus),
    ...(plan.arrives ? gated(plan.trigger, arrivedFile) : plan.trigger),
    { after: windowMs + 600, send: "/exit" },
    { after: 300, send: "\r" },
  ];
  const escIndex = steps.findIndex((s) => "send" in s && s.send === escape);
  const tapped = { ...h, run: (args: string[], opts: object) => h.run(["-c", `python3 -c '${stampDriver}' "$0.start" "$@" | tee "$0"`, teeFile, ...args], { ...opts, bin: "sh" }) } as typeof h;

  const issues: string[] = [];
  const bytesTimer = setInterval(watchBytes, 1);
  const transcriptTimer = setInterval(watchTranscript, 5);
  let driverStart = Number.NaN;
  let result: Awaited<ReturnType<typeof drive>> | undefined;
  let resumed: Awaited<ReturnType<typeof h.run>> | undefined;
  let journalNow = "";
  let found: ReturnType<typeof sessionDir>;
  try {
    result = await drive(tapped, {
      bin: "env",
      args: ["TERM=xterm-256color", process.env.MIZERO_BIN!, ...(plan.flags ?? [])],
      cols: 100,
      rows: 30,
      steps,
      timeoutMs: 20000,
    });
    clearInterval(bytesTimer);
    clearInterval(transcriptTimer);
    pull();
    watchTranscript();
    driverStart = Number(readIfThere(`${teeFile}.start`) ?? Number.NaN) * 1000;
    found = sessionDir();
    journalNow = found ? (readIfThere(join(found.dir, "journal.jsonl")) ?? "") : "";
    if (shrinking) writeFileSync(configPath, configOf({}));
    if (found) resumed = await h.run(["--resume", found.id, "-p", nextText], { timeoutMs: 20000 });
  } finally {
    clearInterval(arrivalTimer);
    clearInterval(bytesTimer);
    clearInterval(transcriptTimer);
    closeSync(reader);
  }

  const expectedBase = outside ? outside.list : baseline;
  const baseShapes = expectedBase.map(shape);
  const userShape = ["user", message];
  const savedAtAnchor = anchor?.saved ? (JSON.parse(anchor.saved) as Message[]) : undefined;
  const requests = h.server.requests;
  const resumeRequest = requests[script.length - 1];
  const resumeWire = resumeRequest ? wireOf(resumeRequest.body) : [];
  const base = expectedBase.length;

  if (!result || result.marks.length !== steps.length || result.exit !== 0) issues.push(`the pty run did not complete: ${result?.marks.length}/${steps.length} steps, exit ${result?.exit}`);
  if (!anchor) issues.push("the anchor was never drawn");
  if (invalidReads.length) issues.push(`transcript.json was invalid JSON ${invalidReads.length} times: ${invalidReads[0]}`);
  if (plan.arrives && result) {
    const arrived = requests[heldIndex];
    if (!arrived || !(arrived.time <= driverStart + result.markTimes[escIndex]! * 1000)) issues.push("Esc was sent before the held request arrived at the server");
    if (shrinking && arrived && "tools" in JSON.parse(arrived.body)) issues.push("the held request was not the summary request");
  }
  if (outsideEdit && result && (!outside || !(outside.at <= driverStart + result.markTimes[escIndex]! * 1000))) issues.push("the outside edit was not made before Esc");

  if (anchor) {
    if (!savedAtAnchor) issues.push("transcript.json is absent at the anchor");
    else {
      const head = savedAtAnchor.slice(0, base + 1).map(shape);
      if (outside ? JSON.stringify(savedAtAnchor.slice(0, base)) !== JSON.stringify(outside.list) : JSON.stringify(head.slice(0, base)) !== JSON.stringify(baseShapes))
        issues.push("the earlier messages changed at the anchor");
      const last = savedAtAnchor[outside || plan.saved === "plain" ? savedAtAnchor.length - 1 : base];
      if (!last || JSON.stringify(shape(last)) !== JSON.stringify(userShape) || JSON.stringify(Object.keys(last).sort()) !== '["content","role"]')
        issues.push(`the user message is not saved at its place at the anchor: ${JSON.stringify(savedAtAnchor.slice(base).map(shape))}`);
      else if (plan.saved === "plain" && savedAtAnchor.length !== base + 1) issues.push(`the saved list holds ${savedAtAnchor.length - base - 1} messages after the user message at the anchor`);
      if (plan.saved === "tool") {
        const [assistant, tool] = savedAtAnchor.slice(base + 1);
        if (savedAtAnchor.length !== base + 3 || assistant?.role !== "assistant" || assistant.toolCalls?.[0]?.id !== "call_1" || tool?.role !== "tool" || !String(tool.content).trimEnd().endsWith("[killed: aborted]"))
          issues.push(`the tool run is not saved as the assistant message and the killed result: ${JSON.stringify(savedAtAnchor.slice(base + 1))}`);
      }
      if (plan.saved === "confirm") {
        const [assistant, first] = savedAtAnchor.slice(base + 1);
        if (assistant?.role !== "assistant" || assistant.toolCalls?.map((c) => c.id).join() !== "call_1,call_2" || first?.role !== "tool" || first.toolCallId !== "call_1" || !/^one\n\[exit 0, [\d.]+s\]$/.test(String(first.content)))
          issues.push(`the first call's result is not saved after the assistant message: ${JSON.stringify(savedAtAnchor.slice(base + 1))}`);
      }
    }
    if (!windowClosed) issues.push("the 2 s watch did not complete");
    if (writesInWindow.size) issues.push(`files changed in the 2 s after the anchor: ${[...writesInWindow].join(", ")}; the journal then ended ${JSON.stringify(journalNow.trimEnd().split("\n").slice(-2))}`);
    const atAnchor = anchor.folder.get("journal.jsonl")?.bytes.toString("utf8") ?? "";
    const added = journalNow.startsWith(atAnchor) ? journalNow.slice(atAnchor.length).split("\n").filter(Boolean) : [];
    const end = added.length === 1 ? JSON.parse(added[0]!) : undefined;
    if (!end || JSON.stringify(Object.keys(end).sort()) !== '["reason","t","type"]' || end.type !== "end" || end.reason !== "done")
      issues.push(`/exit did not add exactly one end line with reason done after the anchor: ${JSON.stringify(journalNow.startsWith(atAnchor) ? added : "the journal changed before the anchor's bytes")}`);
    else if (Date.parse(end.t) < anchor.at + windowMs) issues.push("/exit ended the session inside the 2 s watch");
  }

  if (moment === "retry wait" && !journalNow.includes('"waitMs":5000')) issues.push("the retry wait was not the 5 s the server asked for");
  if (!resumed || resumed.status !== 0 || resumed.stderr !== "") issues.push(`--resume failed or warned: status ${resumed?.status}, stderr ${JSON.stringify(resumed?.stderr)}`);
  if (requests.length !== script.length) issues.push(`${requests.length} requests reached the server, expected ${script.length}`);
  else {
    const mine = resumeWire.filter((m) => m.role === "user" && m.content === message).length;
    if (mine !== 1) issues.push(`the message is in the --resume request ${mine} times`);
    if (JSON.stringify(shape(resumeWire.at(-1) ?? {})) !== JSON.stringify(["user", nextText])) issues.push("the new prompt is not the last message of the --resume request");
    if (plan.saved === "plain") {
      if (JSON.stringify(resumeWire.map(shape)) !== JSON.stringify([...baseShapes, userShape, ["user", nextText]])) issues.push(`the --resume request holds ${JSON.stringify(resumeWire.map(shape))}`);
    } else {
      const placed = JSON.stringify(resumeWire.slice(0, base + 1).map(shape)) === JSON.stringify([...baseShapes, userShape]);
      const next = resumeWire[base + 1];
      const calls = next?.tool_calls?.map((c) => c.id).join();
      const between = resumeWire.slice(base + 2, -1);
      if (!placed || next?.role !== "assistant" || calls !== (plan.saved === "tool" ? "call_1" : "call_1,call_2") || !between.length || between.some((m) => m.role !== "tool"))
        issues.push(`the message is not before that turn's assistant message in the --resume request: ${JSON.stringify(resumeWire.map(shape))}`);
    }
  }

  const evidence = join(".ril", "evidence", "S17", process.env.EVIDENCE_VERSION ?? "local", "job5", moment.replace(/\W+/g, "-"), `${outsideEdit ? "outside-edit" : turn}-${runIndex}`);
  rmSync(evidence, { recursive: true, force: true });
  mkdirSync(evidence, { recursive: true });
  if (anchor) writeFileSync(join(evidence, "anchor-frame.txt"), JSON.stringify(anchor.frame));
  if (anchor?.saved) writeFileSync(join(evidence, "transcript.json"), anchor.saved);
  if (resumeRequest) writeFileSync(join(evidence, "resume-request.json"), resumeRequest.body);
  if (journalNow) writeFileSync(join(evidence, "journal.jsonl"), journalNow);

  const failure = await h.cleanup().then(
    () => undefined,
    (e) => e as Error,
  );
  expect(issues, label).toEqual([]);
  if (failure) throw failure;
}
