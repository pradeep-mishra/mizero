import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S18", process.env.EVIDENCE_VERSION ?? "local", "t1");
const cols = 100;
const rows = 30;
const bin = process.env.MIZERO_BIN!;
const ready = { until: "❯ ", after: 300 };
const orphanRun = fileURLToPath(new URL("./orphan_run.py", import.meta.url));
const plans = {
  exit: { steps: [{ ...ready, termios: true }, { send: "/exit" }, { after: 300, send: "\r" }] },
  ctrlC: { steps: [{ ...ready, send: "\x03" }] },
  sigint: { steps: [{ ...ready, signal: constants.signals.SIGINT }] },
  sigterm: { steps: [{ ...ready, signal: constants.signals.SIGTERM }] },
  sighup: { steps: [{ ...ready, signal: constants.signals.SIGHUP }] },
  stdinEnd: { extra: "stdin" as const, steps: [{ ...ready, closeExtra: true }] },
  stdoutClosed: { extra: "stdout" as const, steps: [{ ...ready, closeExtra: true }, { after: 300, send: "a" }] },
  stdinReadError: { wrapper: true, steps: [{ ...ready, signal: constants.signals.SIGUSR1 }, { after: 300, send: "a" }] },
};
type Name = keyof typeof plans;

const hs: [string, H][] = [];
const runs = {} as Record<Name, D>;
const journals = {} as Record<Name, Record<string, unknown>[]>;
const journalOf = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root)[0] : undefined;
  return dir ? readFileSync(join(root, dir, "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
};
let pipe: Awaited<ReturnType<H["run"]>>;

const restored = (r: D) => ({ exit: r.exit, icanon: r.icanon, echo: r.echo });
const lastBytes = (r: D) => r.stdout.slice(-32);

beforeAll(async () => {
  await Promise.all(
    (Object.keys(plans) as Name[]).map(async (name) => {
      const h = await createHarness([]);
      hs.push([name, h]);
      const { wrapper, ...plan } = { wrapper: false, ...plans[name] };
      const command = ["env", "TERM=xterm-256color", bin];
      runs[name] = await drive(h, { bin: wrapper ? "python3" : command[0]!, args: wrapper ? [orphanRun, ...command] : command.slice(1), cols, rows, timeoutMs: 15000, ...plan });
      journals[name] = journalOf(h);
    }),
  );
  const h = await createHarness([{ text: "hello there" }]);
  hs.push(["print", h]);
  pipe = await h.run(["-p", "say hello"], { timeoutMs: 10000 });
}, 60000);

afterAll(async () => {
  const errors: string[] = [];
  for (const [name, h] of hs) {
    const out = join(base, name);
    mkdirSync(out, { recursive: true });
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    await h.cleanup(out).catch((e) => errors.push(`${name}: ${e}`));
  }
  if (errors.length) throw new Error(errors.join("; "));
}, 60000);

test("every step fired in each run", () => {
  expect(Object.fromEntries((Object.keys(plans) as Name[]).map((name) => [name, runs[name].marks.length]))).toEqual(
    Object.fromEntries((Object.keys(plans) as Name[]).map((name) => [name, plans[name].steps.length])),
  );
});

test("right after start the pty's termios is libuv's raw mask: OPOST and ONLCR on, ICRNL, IXON, ISIG, ICANON, ECHO off, CS8, VMIN 1, VTIME 0", () => {
  expect(runs.exit.termios).toEqual([{ opost: true, onlcr: true, icrnl: false, ixon: false, isig: false, icanon: false, echo: false, cs8: true, vmin: 1, vtime: 0 }]);
});

test("/exit, Ctrl+C, SIGTERM, SIGHUP and stdin end exit 0, 0, 143, 129, 129 with ECHO and ICANON back on", () => {
  expect([restored(runs.exit), restored(runs.ctrlC), restored(runs.sigterm), restored(runs.sighup), restored(runs.stdinEnd)]).toEqual([
    { exit: 0, icanon: true, echo: true },
    { exit: 0, icanon: true, echo: true },
    { exit: 143, icanon: true, echo: true },
    { exit: 129, icanon: true, echo: true },
    { exit: 129, icanon: true, echo: true },
  ]);
});

test("after each of those exits the last bytes show the cursor and reset modifyOtherKeys", () => {
  for (const name of ["exit", "ctrlC", "sigterm", "sighup", "stdinEnd"] as const) {
    const r = runs[name];
    expect([name, lastBytes(r).includes("\x1b[?25h"), lastBytes(r).includes("\x1b[>4;0m"), screen(r.stdout, cols, rows).cursorVisible]).toEqual([name, true, true, true]);
  }
});

test("SIGINT from outside exits 130 with ECHO and ICANON back on, the cursor shown, modifyOtherKeys reset and the journal ending aborted", () => {
  const r = runs.sigint;
  expect(restored(r)).toEqual({ exit: 130, icanon: true, echo: true });
  expect([lastBytes(r).includes("\x1b[?25h"), lastBytes(r).includes("\x1b[>4;0m"), screen(r.stdout, cols, rows).cursorVisible]).toEqual([true, true, true]);
  expect(r.stdout).not.toContain("error:");
  expect(journals.sigint.at(-1)).toMatchObject({ type: "end", reason: "aborted" });
});

test("a stdout write error after the window's output side closed (EIO) exits 129 with the terminal back in cooked mode", () => {
  expect(restored(runs.stdoutClosed)).toEqual({ exit: 129, icanon: true, echo: true });
});

test("a non-TTY -p run writes neither CSI >4;1m nor CSI >4;0m", () => {
  expect(pipe.status).toBe(0);
  expect(pipe.stdout).toContain("hello there");
  expect(pipe.stdout + pipe.stderr).not.toContain("\x1b[>4");
});

test("a stdin read error (EIO: the process group orphaned in the background) is fatal as in TS: exit 1, one error line, the journal ends error, the terminal restored", () => {
  const r = runs.stdinReadError;
  expect(r.exit).toBe(1);
  expect(r.stdout.match(/error: [^\r\n]*/g)).toEqual(["error: read EIO"]);
  expect(r.stdout.lastIndexOf("\x1b[>4;0m")).toBeLessThan(r.stdout.indexOf("error: read EIO"));
  expect(r.stdout.lastIndexOf("\x1b[?25h")).toBeLessThan(r.stdout.indexOf("error: read EIO"));
  expect(journals.stdinReadError.slice(-2).map(({ t: _, ...rest }) => rest)).toEqual([
    { type: "error", kind: "fatal", message: "read EIO" },
    { type: "end", reason: "error" },
  ]);
  expect([r.icanon, r.echo]).toEqual([true, true]);
});

test("stdin end (EOF) is not an error: exit 129 and the journal ends aborted", () => {
  expect(runs.stdinEnd.exit).toBe(129);
  expect(runs.stdinEnd.stdout).not.toContain("error:");
  expect(journals.stdinEnd.at(-1)).toMatchObject({ type: "end", reason: "aborted" });
});
