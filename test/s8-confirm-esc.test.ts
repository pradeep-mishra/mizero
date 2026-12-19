import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S18", process.env.EVIDENCE_VERSION ?? "local", "t5");
const cols = 100;
const rows = 30;
const steps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "run this command?" },
  { after: 500, send: "\x1b" },
  { after: 800 },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];

let h: H;
let r: D;
let started = false;
let leftover = false;

beforeAll(async () => {
  const wait: Step = {};
  h = await createHarness([wait, { text: "never asked" }]);
  wait.toolCalls = [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: h.marker, description: "Wait a while" }) }];
  const poll = setInterval(() => {
    if (spawnSync("pgrep", ["-f", h.marker]).status === 0) started = true;
  }, 10);
  r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!, "--confirm"], cols, rows, steps, timeoutMs: 20000 });
  clearInterval(poll);
  leftover = spawnSync("pgrep", ["-f", h.marker]).status === 0;
}, 60000);

afterAll(async () => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  if (dir) {
    mkdirSync(base, { recursive: true });
    for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, f));
  }
  await h?.cleanup(base);
}, 30000);

const view = (upTo?: number) => {
  const v = screen(Buffer.from(r.stdout).subarray(0, upTo === undefined ? undefined : r.marks[upTo]).toString(), cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v.lines;
};

test("every step fired and /exit ended the process with status 0, not a kill", () => {
  expect([r.marks.length, r.exit]).toEqual([steps.length, 0]);
});

test("Esc while the command waits for approval ends the turn: the prompt is gone, the stopped line shows and the strip is idle 800 ms later", () => {
  const before = view(2);
  expect(before.some((l) => l.includes("run this command?"))).toBe(true);
  const after = view(4);
  expect(after.some((l) => l.includes("run this command?"))).toBe(false);
  expect(after.some((l) => l.includes("stopped by esc, the reply above is incomplete"))).toBe(true);
  expect(after.some((l) => /^ *[⠀-⣿] /u.test(l))).toBe(false);
});

test("the unapproved command never starts and no process is left after exit", () => {
  expect(started).toBe(false);
  expect(leftover).toBe(false);
});

test("Esc at the prompt sends no second request", () => {
  expect(h.server.requests.length).toBe(1);
});
