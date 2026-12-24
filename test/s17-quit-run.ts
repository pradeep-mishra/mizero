import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive } from "./pty";
import { differences, markArrival, plans, readIfThere, snapshot, stampDriver, turnSteps, type Moment, type Turn } from "./s17-esc-run";

export type QuitPath = "ctrl-c" | "/exit" | "SIGINT" | "SIGTERM" | "SIGHUP" | "stdin end";
type Message = { role?: string; content?: unknown };

const quitMoments = { "request wait": "request wait", "streamed text": "streamed text" } as const;
const codes: Record<QuitPath, number> = { "ctrl-c": 0, "/exit": 0, SIGINT: 130, SIGTERM: 143, SIGHUP: 129, "stdin end": 129 };
const signals = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as const;
const idleReason = (path: QuitPath) => (path === "ctrl-c" || path === "/exit" ? "done" : "aborted");
const boundMs = 2000;
const quietMs = 1000;
const statusNote = /^\[mizero\] turn 1 · context 1\.2k\/400k · in 1\.2k out 1 · (\d+m)?\d+s$/;
const shape = (m: Message) => [m.role, m.content];
const wireOf = (body: string) => (JSON.parse(body).messages as Message[]).filter((m) => m.role !== "system");
const repeats = 5;

const quitSteps = (path: QuitPath, until: string | undefined, after: number): object[] => {
  const start = until === undefined ? { after } : { until, after };
  if (path === "ctrl-c") return [{ ...start, send: "\x03" }];
  if (path === "/exit") return [{ ...start, send: "/exit" }, { after: 100, send: "\r" }];
  if (path === "stdin end") return [{ ...start, closeExtra: true }];
  return [{ ...start, signal: signals[path] }];
};

const spec = (steps: object[], path: QuitPath, flags: string[] = []) => ({
  bin: "env",
  args: ["TERM=xterm-256color", process.env.MIZERO_BIN!, ...flags],
  cols: 100,
  rows: 30,
  steps: steps as never,
  timeoutMs: 15000,
  ...(path === "stdin end" ? { extra: "stdin" as const } : {}),
});

const stamped = (h: Awaited<ReturnType<typeof createHarness>>, stampFile: string) =>
  ({ ...h, run: (args: string[], opts: object) => h.run(["-c", `python3 -c '${stampDriver}' "$0" "$@"`, stampFile, ...args], { ...opts, bin: "sh" }) }) as typeof h;

const sessionOf = (h: Awaited<ReturnType<typeof createHarness>>) => {
  const root = join(h.home, ".mizero", "sessions");
  const id = existsSync(root) ? readdirSync(root)[0] : undefined;
  return id ? { id, dir: join(root, id) } : undefined;
};

const lastJournal = (journal: string) => {
  const lines = journal.split("\n").filter(Boolean);
  return lines.length ? (JSON.parse(lines.at(-1)!) as Record<string, unknown>) : undefined;
};

const endLineIssues = (journal: string, reason: string, transcriptMtimeMs: number | undefined) => {
  const end = lastJournal(journal);
  if (!end || JSON.stringify(Object.keys(end).sort()) !== '["reason","t","type"]' || end.type !== "end" || end.reason !== reason)
    return [`the last journal line is ${JSON.stringify(end)}, expected end with reason ${reason}`];
  if (transcriptMtimeMs !== undefined && transcriptMtimeMs > Date.parse(String(end.t))) return ["transcript.json was written after the end line's t"];
  return [];
};

const mtimeMs = (path: string) => (existsSync(path) ? Number(statSync(path, { bigint: true }).mtimeNs / 1000000n) : undefined);

const save = (path: QuitPath, moment: string, turn: string, n: number, files: Record<string, string | null | undefined>) => {
  const dir = join(".ril", "evidence", "S17", process.env.EVIDENCE_VERSION ?? "local", "job5-quit", path.replace(/\W+/g, "-"), moment.replace(/\W+/g, "-"), `${turn}-${n}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) if (text !== null && text !== undefined) writeFileSync(join(dir, name), text);
};

export async function runQuit(path: QuitPath, moment: keyof typeof quitMoments, turn: Turn) {
  for (let n = 1; n <= repeats; n++) await once(path, moment, turn, n, `${path}, ${moment}, ${turn} turn, run ${n} of ${repeats}`);
}

async function once(path: QuitPath, moment: Moment, turn: Turn, n: number, label: string) {
  const plan = plans[moment];
  const later = turn === "later";
  const tag = randomBytes(4).toString("hex");
  const setupText = `setup ${tag}`;
  const message = `keep ${tag}`;
  const nextText = `next ${tag}`;
  const held: Step = {};
  const script: Step[] = [...(later ? [{ text: "setup reply", usage: { prompt_tokens: 1234, completion_tokens: 1 } }] : []), held, { text: "resumed ok" }];
  const h = await createHarness(script);
  Object.assign(held, plan.held(h.marker));
  const heldIndex = later ? 1 : 0;
  const trigger = plan.trigger[0] as { until: string; after: number };
  const arrivedFile = join(h.root, "arrived");
  const arrivalTimer = markArrival(h, heldIndex, arrivedFile);
  const quit = quitSteps(path, trigger.until, trigger.after).map((step, i) => (i === 0 ? { ...step, waitFile: arrivedFile } : step));
  const steps = [...turnSteps(later, setupText, message, "\x1b[2m1.2k/400k · "), ...quit];
  const quitIndex = steps.length - 1;
  const stampFile = join(h.root, "driver-start");
  const issues: string[] = [];
  let transcript: string | null = null;
  let journal = "";
  let resumeBody = "";
  try {
    const r = await drive(stamped(h, stampFile), spec(steps, path));
    const driverStart = Number(readIfThere(stampFile) ?? Number.NaN) * 1000;
    const sent = r.markTimes[quitIndex]! * 1000;
    if (r.marks.length !== steps.length) issues.push(`only ${r.marks.length} of ${steps.length} steps ran`);
    if (r.exit !== codes[path]) issues.push(`exit ${r.exit}, expected ${codes[path]}`);
    if (r.elapsedMs - sent > boundMs) issues.push(`the process took ${Math.round(r.elapsedMs - sent)} ms to exit after the quit`);
    const arrived = h.server.requests[heldIndex];
    if (!arrived || !(arrived.time <= driverStart + sent)) issues.push("the quit was sent before the held request arrived at the server");
    const found = sessionOf(h);
    const transcriptPath = found ? join(found.dir, "transcript.json") : "";
    const after = found ? snapshot(found.dir) : new Map();
    transcript = found ? readIfThere(transcriptPath) : null;
    journal = found ? (readIfThere(join(found.dir, "journal.jsonl")) ?? "") : "";
    let saved: Message[] | undefined;
    try {
      saved = transcript === null ? undefined : (JSON.parse(transcript) as Message[]);
    } catch {
      issues.push("transcript.json is not valid JSON after exit");
    }
    const expectedSaved = (list: Message[]) =>
      (later ? list.length === 4 && JSON.stringify(shape(list[0]!)) === JSON.stringify(["user", setupText]) && JSON.stringify(shape(list[1]!)) === JSON.stringify(["assistant", "setup reply"]) && list[2]!.role === "user" && statusNote.test(String(list[2]!.content)) : list.length === 1) &&
      JSON.stringify(shape(list.at(-1)!)) === JSON.stringify(["user", message]);
    if (!saved) issues.push("transcript.json is absent after exit");
    else if (!expectedSaved(saved)) issues.push(`transcript.json holds ${JSON.stringify(saved.map(shape))}`);
    issues.push(...endLineIssues(journal, "aborted", mtimeMs(transcriptPath)));
    await new Promise((resolve) => setTimeout(resolve, quietMs));
    if (found) {
      const changed = differences(after, snapshot(found.dir), Number.POSITIVE_INFINITY);
      if (changed.length) issues.push(`files changed in the 1 s after exit: ${changed.join(", ")}`);
    }
    if (found) {
      const resumed = await h.run(["--resume", found.id, "-p", nextText], { timeoutMs: 20000 });
      if (resumed.status !== 0 || resumed.stderr !== "") issues.push(`--resume failed or warned: status ${resumed.status}, stderr ${JSON.stringify(resumed.stderr)}`);
      const request = h.server.requests[script.length - 1];
      resumeBody = request?.body ?? "";
      const wire = request ? wireOf(resumeBody).map(shape) : [];
      const wanted = later
        ? [["user", setupText], ["assistant", "setup reply"], undefined, ["user", message], ["user", nextText]]
        : [["user", message], ["user", nextText]];
      const noteAt = later ? 2 : -1;
      const fits = h.server.requests.length === script.length && wire.length === wanted.length && wanted.every((w, i) => (i === noteAt ? statusNote.test(String(wire[i]![1])) : JSON.stringify(w) === JSON.stringify(wire[i])));
      if (!fits) issues.push(`the --resume request holds ${JSON.stringify(wire)} after ${h.server.requests.length} requests`);
    }
    save(path, moment, turn, n, { "exit.txt": `exit ${r.exit}, ${Math.round(r.elapsedMs - sent)} ms after the quit\n`, "transcript.json": transcript, "journal.jsonl": journal, "resume-request.json": resumeBody });
  } catch (e) {
    issues.push(String(e));
  }
  clearInterval(arrivalTimer);
  const failure = await h.cleanup().then(
    () => undefined,
    (e) => e as Error,
  );
  expect(issues, label).toEqual([]);
  if (failure) throw failure;
}

export async function runIdle(path: QuitPath) {
  const h = await createHarness([]);
  const issues: string[] = [];
  try {
    const steps = [{ until: "❯ ", after: 300 }, ...quitSteps(path, undefined, 300).map((s) => (path === "ctrl-c" ? { ...s, send: "\x03\x03" } : s))];
    const r = await drive(h, spec(steps, path));
    const found = sessionOf(h);
    const journal = found ? (readIfThere(join(found.dir, "journal.jsonl")) ?? "") : "";
    if (r.marks.length !== steps.length) issues.push(`only ${r.marks.length} of ${steps.length} steps ran`);
    if (r.exit !== codes[path]) issues.push(`exit ${r.exit}, expected ${codes[path]}`);
    if (r.elapsedMs - r.markTimes.at(-1)! * 1000 > boundMs) issues.push("the idle quit was not prompt");
    issues.push(...endLineIssues(journal, idleReason(path), undefined));
    if (found && existsSync(join(found.dir, "transcript.json"))) issues.push("transcript.json exists after an idle quit");
    if (h.server.requests.length) issues.push("a request was sent");
  } catch (e) {
    issues.push(String(e));
  }
  const failure = await h.cleanup().then(
    () => undefined,
    (e) => e as Error,
  );
  expect(issues, `idle ${path}`).toEqual([]);
  if (failure) throw failure;
}

export async function runGiveUp() {
  const token = `quit-token-${randomBytes(6).toString("hex")}`;
  const typed = `keep ${token}`;
  const h = await createHarness([{ text: "never", delayMs: 6000 }]);
  const issues: string[] = [];
  let fifo = "";
  try {
    const steps = [...turnSteps(false, "", typed, ""), { until: "esc to stop · ", after: 1500, send: "\x03" }];
    const pending = drive(h, { ...spec(steps, "ctrl-c"), args: ["TERM=xterm-256color", `MIZERO_QUIT_TOKEN=${token}`, process.env.MIZERO_BIN!] });
    while (h.server.requests.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
    const wrapper = spawnSync("pgrep", ["-f", token], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)[0];
    const child = wrapper ? spawnSync("pgrep", ["-P", wrapper], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)[0] : undefined;
    const found = sessionOf(h);
    if (!child || !found) issues.push(`could not find mizero's pid or session: ${wrapper} ${child}`);
    else {
      fifo = join(found.dir, `transcript.json.${child}.tmp`);
      spawnSync("mkfifo", [fifo]);
    }
    const r = await pending;
    const sent = r.markTimes.at(-1)! * 1000;
    if (r.exit !== 0) issues.push(`exit ${r.exit}, expected 0`);
    if (r.elapsedMs - sent > boundMs) issues.push(`the process took ${Math.round(r.elapsedMs - sent)} ms to exit after Ctrl+C`);
    const journal = found ? (readIfThere(join(found.dir, "journal.jsonl")) ?? "") : "";
    issues.push(...endLineIssues(journal, "aborted", undefined));
    if (found && existsSync(join(found.dir, "transcript.json"))) issues.push("transcript.json exists although its save was held");
  } catch (e) {
    issues.push(String(e));
  }
  if (fifo && existsSync(fifo)) unlinkSync(fifo);
  const failure = await h.cleanup().then(
    () => undefined,
    (e) => e as Error,
  );
  expect(issues, "save held, exits anyway").toEqual([]);
  if (failure) throw failure;
}
