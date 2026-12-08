import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";

const evidence = join(".ril", "evidence", "S7", process.env.EVIDENCE_VERSION ?? "local", "t1-prompt");
let h: Awaited<ReturnType<typeof createHarness>>;
let status: number | null = null;
let model = "";
let role = "";
let sys = "";
let sessions: string[] = [];
let noAgents = false;

const both = (p: string) => [p, realpathSync(p)];
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const tokens = () => Math.ceil(sys.length / 4);

beforeAll(async () => {
  h = await createHarness([{ text: "Done." }]);
  noAgents = !existsSync(join(h.work, "AGENTS.md")) && !existsSync(join(h.home, ".mizero", "AGENTS.md"));
  const r = await h.run(["-p", "say done"], { timeoutMs: 15000 });
  status = r.status;
  const body = h.server.requests[0] ? JSON.parse(h.server.requests[0].body) : {};
  model = String(body.model ?? "");
  role = String(body.messages?.[0]?.role ?? "");
  sys = typeof body.messages?.[0]?.content === "string" ? body.messages[0].content : JSON.stringify(body.messages?.[0]?.content ?? "");
  const root = join(h.home, ".mizero", "sessions");
  sessions = existsSync(root) ? readdirSync(root) : [];
  console.log(`system prompt tokens (chars/4): ${tokens()}`);
}, 20000);

afterAll(async () => {
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, "tokens.txt"), `system prompt tokens (chars/4): ${tokens()}\n`);
  await h.cleanup(evidence);
});

test("path 1: no AGENTS.md, one request, exit 0, messages[0] is the system message", () => {
  expect(noAgents).toBe(true);
  expect(status).toBe(0);
  expect(h.server.requests.length).toBe(1);
  expect(role).toBe("system");
});

test("path 1: system prompt is 300 to 500 tokens by chars/4", () => {
  expect(tokens()).toBeGreaterThanOrEqual(300);
  expect(tokens()).toBeLessThanOrEqual(500);
});

test("path 1: names the OS", () => {
  expect(sys.includes(platform())).toBe(true);
});

test("path 1: names bash", () => {
  expect(sys.includes("bash")).toBe(true);
});

test("path 1: names the work folder", () => {
  expect(both(h.work).some((p) => sys.includes(p))).toBe(true);
});

test("path 1: names today's local date", () => {
  expect(sys.includes(today())).toBe(true);
});

test("path 1: names the model the request names", () => {
  expect(model.length).toBeGreaterThan(0);
  expect(sys.includes(model)).toBe(true);
});

test("path 1: names the session transcript.json path", () => {
  expect(sessions.length).toBe(1);
  const paths = both(h.home).map((p) => join(p, ".mizero", "sessions", sessions[0] ?? "none", "transcript.json"));
  expect(paths.some((p) => sys.includes(p))).toBe(true);
});

test("path 1: tells the model long jobs use nohup", () => {
  expect(sys.includes("nohup")).toBe(true);
});

test.each([["sed", /\bsed\b/], ["heredoc", /heredoc/i], ["apply_patch", /apply_patch/], ["python3", /python3/], ["git apply", /git apply/]])(
  "path 1: no file-editing advice: %s absent",
  (_n, re) => {
    expect(re.test(sys)).toBe(false);
  },
);
