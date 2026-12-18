import { constants } from "node:os";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parseBashArgs, runBash } from "@ts/tools/bash";
import { writeGolden } from "./support.mjs";

const saved = { ...process.env };
let root = "";
let sessionDir = "";
let workDir = "";

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mizero-bash-")));
  sessionDir = join(root, "session");
  workDir = join(root, "work");
  mkdirSync(join(sessionDir, "outputs"), { recursive: true });
  mkdirSync(workDir);
  mkdirSync(join(root, "home"));
  process.env.HOME = join(root, "home");
  process.env.MIZERO_API_KEY = "canary-api-key";
  process.env.MY_KEY_VAR = "canary-named-key";
});

afterAll(() => {
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});

const mask = (text) => (typeof text === "string" ? text.split(sessionDir).join("<DIR>").split(workDir).join("<CWD>").split(root).join("<ROOT>") : text);

async function execute(command, { ms = 0, ctx = {}, rawArgs } = {}) {
  const queue = [0, ms];
  const realNow = Date.now.bind(Date);
  const spy = vi.spyOn(Date, "now").mockImplementation(() => (queue.length ? queue.shift() : realNow()));
  try {
    const args = rawArgs ?? JSON.stringify({ command, description: "capture" });
    const result = await runBash(args, { dir: sessionDir, turn: 1, call: 1, cwd: workDir, timeoutS: 120, maxChars: 30000, keyVar: "MY_KEY_VAR", ...ctx });
    return { content: mask(result.content), cwd: mask(result.cwd), exit: result.exit, seconds: result.seconds, killed: result.killed, path: mask(result.path) };
  } finally {
    spy.mockRestore();
  }
}

const octal = (text) => [...Buffer.from(text, "utf8")].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("");
const CHARACTERS = { 2: "é", 3: "€", 4: "😀" };

function cutCommand({ size, max, width, headBytes, tailBytes }) {
  const half = Math.floor(max / 2);
  const headStart = half - headBytes;
  const tailStart = size - half - tailBytes;
  const character = octal(CHARACTERS[width]);
  const middle = tailStart - (headStart + width);
  const rest = size - (tailStart + width);
  const fill = (count, letter) => `head -c ${count} /dev/zero | tr '\\0' ${letter}`;
  return `{ ${fill(headStart, "a")}; printf '${character}'; ${fill(middle, "b")}; printf '${character}'; ${fill(rest, "c")}; }`;
}

const argumentCases = [
  "",
  "{",
  "not json",
  "null",
  "[]",
  "5",
  '"text"',
  "true",
  "{}",
  '{"command":""}',
  '{"command":"   "}',
  '{"command":"\\n\\t "}',
  '{"command":5}',
  '{"command":["ls"]}',
  '{"command":null}',
  '{"description":"no command"}',
  '{"command":"ls","timeout_s":0}',
  '{"command":"ls","timeout_s":-1}',
  '{"command":"ls","timeout_s":1.5}',
  '{"command":"ls","timeout_s":"5"}',
  '{"command":"ls","timeout_s":null}',
  '{"command":"ls","timeout_s":true}',
  '{"command":"ls","timeout_s":1e400}',
  '{"command":"ls"}',
  '{"command":"ls","description":"list files"}',
  '{"command":"ls","description":5}',
  '{"command":"ls","description":null}',
  '{"command":"ls","timeout_s":5}',
  '{"command":"ls","timeout_s":1e3}',
  '{"command":"ls","timeout_s":1.0}',
  '{"command":"ls","timeout_s":2147483647}',
  '{"command":"ls","timeout_s":99999999999}',
  '{"command":"  echo  hi  "}',
  '{"command":"echo é€😀"}',
  '{"command":"ls","extra":1,"description":"d","timeout_s":3}',
  '{"timeout_s":3,"description":"d","command":"ls"}',
  '{"command":"ls"} trailing',
];

const signalNames = ["HUP", "INT", "QUIT", "ILL", "TRAP", "ABRT", "FPE", "KILL", "BUS", "SEGV", "SYS", "PIPE", "ALRM", "TERM", "USR1", "USR2", "XCPU", "XFSZ", "VTALRM", "PROF"];

test("capture bash", async () => {
  const args = argumentCases.map((input) => {
    const result = parseBashArgs(input);
    return { input, result: typeof result === "string" ? result : JSON.parse(JSON.stringify(result)) };
  });

  const runs = [];
  const add = async (name, command, options) => runs.push({ name, command, ...(options?.ms !== undefined && { ms: options.ms }), ...(await execute(command, options)) });

  await add("echo", "echo hi");
  await add("exit-3", "exit 3");
  await add("exit-0-no-output", "true");
  await add("exit-255", "exit 255");
  await add("exit-1-with-output", "echo bad; exit 1");
  await add("stderr-interleaved", "echo out1; echo err1 >&2; echo out2; echo err2 >&2");
  await add("no-trailing-newline", "printf x");
  await add("trailing-newlines-kept", "printf 'a\\n\\n'");
  await add("empty-output", ":");
  await add("multibyte-output", "echo é€😀");
  await add("invalid-utf8-output", "printf '\\377\\376 ok\\n'");
  await add("cd-tracked", "cd /tmp");
  await add("cd-into-subdirectory", "mkdir -p sub && cd sub && pwd");
  await add("pwd-is-cwd", "pwd");
  await add("export-not-tracked", "export MIZERO_TEST_VAR=1; cd /tmp");
  await add("export-gone-next-call", 'echo "${MIZERO_TEST_VAR-unset}"');
  await add("env-key-stripped", 'echo "${MIZERO_API_KEY-unset}|${MY_KEY_VAR-unset}"');
  await add("env-fixed-values", "echo $PAGER $GIT_PAGER $CI $TERM $NO_COLOR");
  await add("env-session-and-cwd-file", 'echo "$MIZERO_SESSION $MIZERO_CWD_FILE"');
  await add("stdin-is-closed", "cat; echo after");
  await add("tty-fails", "cat /dev/tty");
  await add("fds-only-0-1-2", "for fd in 3 4 5 6 7 8 9; do if [ -e /dev/fd/$fd ] && { true <&$fd; } 2>/dev/null; then echo open:$fd; fi; done; echo scanned");
  await add("bash-login-shell", "shopt -q login_shell && echo login");
  await add("unknown-command", "nosuchcommand_xyz");
  await add("syntax-error", "echo (");
  await add("trap-pwd-after-cd-failure", "cd /nonexistent_dir_xyz; echo still");

  runs.push({ name: "cwd-missing-uses-parent", command: "pwd", ...(await execute("pwd", { ctx: { cwd: join(workDir, "gone", "deeper") } })) });

  const savedPath = process.env.PATH;
  process.env.PATH = "";
  try {
    runs.push({ name: "spawn-enoent", command: "echo hi", ...(await execute("echo hi")) });
  } finally {
    process.env.PATH = savedPath;
  }

  runs.push({ name: "parse-error-no-run", rawArgs: "not json", ...(await execute("", { rawArgs: "not json" })) });
  runs.push({ name: "timeout-set-but-fast", command: "echo quick", timeout_s: 5, ...(await execute("echo quick", { rawArgs: JSON.stringify({ command: "echo quick", description: "d", timeout_s: 5 }) })) });

  const secondsRuns = [];
  for (const ms of [0, 40, 49, 50, 99, 100, 149, 150, 1949, 1950, 2000, 12500, 12549, 59950, 60000, 3600000]) secondsRuns.push({ ms, ...(await execute("true", { ms })) });

  const cuts = [];
  for (const [width, headBytes, tailBytes] of [
    [2, 1, 1],
    [3, 1, 1],
    [3, 1, 2],
    [3, 2, 1],
    [3, 2, 2],
    [4, 1, 1],
    [4, 1, 2],
    [4, 1, 3],
    [4, 2, 1],
    [4, 2, 2],
    [4, 2, 3],
    [4, 3, 1],
    [4, 3, 2],
    [4, 3, 3],
  ]) {
    const spec = { size: 40, max: 30, width, headBytes, tailBytes };
    const command = cutCommand(spec);
    const result = await execute(command, { ctx: { maxChars: 30 } });
    cuts.push({ name: `small-${width}-byte-head${headBytes}-tail${tailBytes}`, maxChars: 30, width, headBytes, tailBytes, sizeBytes: 40, command, ...result });
  }
  for (const [width, headBytes, tailBytes] of [
    [2, 1, 1],
    [3, 2, 1],
    [4, 1, 3],
    [4, 3, 1],
  ]) {
    const spec = { size: 31000, max: 30000, width, headBytes, tailBytes };
    const command = cutCommand(spec);
    const result = await execute(command);
    expect(statSync(join(sessionDir, "outputs", "t001_c1.txt")).size).toBe(31000);
    cuts.push({ name: `full-${width}-byte-head${headBytes}-tail${tailBytes}`, maxChars: 30000, width, headBytes, tailBytes, sizeBytes: 31000, command, ...result });
  }
  for (const size of [30000, 30001]) {
    const command = `head -c ${size} /dev/zero | tr '\\0' x`;
    const result = await execute(command);
    cuts.push({ name: `ascii-${size}`, maxChars: 30000, width: 1, headBytes: 0, tailBytes: 0, sizeBytes: size, command, ...result });
  }
  for (const [size, max] of [
    [10, 10],
    [11, 10],
    [12, 11],
    [7, 1],
    [2, 1],
  ]) {
    const command = `head -c ${size} /dev/zero | tr '\\0' x`;
    const result = await execute(command, { ctx: { maxChars: max } });
    cuts.push({ name: `ascii-${size}-max-${max}`, maxChars: max, width: 1, headBytes: 0, tailBytes: 0, sizeBytes: size, command, ...result });
  }

  const signals = [];
  for (const short of signalNames) {
    const name = `SIG${short}`;
    const result = await execute(`kill -${short} $$`);
    signals.push({ name, command: `kill -${short} $$`, ...result });
  }

  const signalTable = Object.fromEntries(Object.entries(constants.signals).filter(([name]) => name.startsWith("SIG")));
  expect(signalTable.SIGTERM).toBe(15);

  writeGolden("bash", { args, runs, secondsRuns, cuts, signals, signalTable, platform: process.platform });
});
