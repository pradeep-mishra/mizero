import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

type H = Awaited<ReturnType<typeof createHarness>>;
type Wire = { role?: string; content?: unknown; tool_call_id?: string; reasoning?: unknown };

const harnesses: H[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

async function harness(script: Step[]) {
  const h = await createHarness(script);
  harnesses.push(h);
  return h;
}

const call = (id: string, command: string): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a command" }) }] });
const rejected = (status: number): Step => ({ status, body: '{"error":{"message":"invalid message"}}' });
const root = (h: H) => join(h.home, ".mizero", "sessions");
const ids = (h: H) => (existsSync(root(h)) ? readdirSync(root(h)).sort() : []);
const dirOf = (h: H, id: string) => join(root(h), id);
const lines = (text: string) => text.split("\n").filter((l) => l.trim());
const body = (h: H, i: number) => JSON.parse(h.server.requests[i]!.body);
const wire = (h: H, i: number): Wire[] => body(h, i).messages.filter((m: Wire) => m.role !== "system");
const userTexts = (h: H, i: number) => wire(h, i).filter((m) => m.role === "user").map((m) => String(m.content).split(" · ")[0]);
const writeConfig = (h: H, model: string) =>
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, cacheControl: false, model }));
const journal = (h: H, id: string) => lines(readFileSync(join(dirOf(h, id), "journal.jsonl"), "utf8")).map((l) => JSON.parse(l));

async function twoSessions(extra: Step[]) {
  const h = await harness([{ text: "older" }, { text: "newer" }, ...extra]);
  expect((await h.run(["-p", "one"], { timeoutMs: 15000 })).status).toBe(0);
  await new Promise((r) => setTimeout(r, 1100));
  expect((await h.run(["-p", "two"], { timeoutMs: 15000 })).status).toBe(0);
  const [older, newer] = ids(h);
  expect(ids(h)).toHaveLength(2);
  return { h, older: older!, newer: newer! };
}

test.each([
  ["--resume as the last argument", ["-p", "again", "--resume"]],
  ["--resume followed by -p", ["--resume", "-p", "again"]],
  ["--resume followed by --json", ["--resume", "--json", "-p", "again"]],
])("%s takes the latest session", async (_name, args) => {
  const { h, newer } = await twoSessions([{ text: "resumed" }]);
  const r = await h.run(args, { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stderr).toBe("");
  expect(ids(h)).toHaveLength(2);
  expect(userTexts(h, 2)).toEqual(["two", "[mizero] turn 1", "again"]);
  expect(journal(h, newer).filter((e) => e.type === "start").map((e) => e.resumed)).toEqual([false, true]);
}, 40000);

test("--resume <older id> takes that session", async () => {
  const { h, older } = await twoSessions([{ text: "resumed" }]);
  const r = await h.run(["--resume", older, "-p", "again"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(userTexts(h, 2)).toEqual(["one", "[mizero] turn 1", "again"]);
}, 40000);

async function plainError(h: H, args: string[]) {
  const before = h.server.requests.length;
  const r = await h.run(args, { timeoutMs: 15000 });
  expect(r.status).toBe(1);
  expect(r.stdout).toBe("");
  expect(h.server.requests.length).toBe(before);
  return r.stderr;
}

test("no sessions folder: one error line naming the sessions folder, exit 1", async () => {
  const h = await harness([]);
  expect(await plainError(h, ["--resume", "-p", "x"])).toBe(`error: no session to resume in ${root(h)}\n`);
}, 40000);

test("an unknown id: one error line naming it and the sessions folder, exit 1", async () => {
  const { h } = await twoSessions([]);
  expect(await plainError(h, ["--resume", "20000101-000000-dead", "-p", "x"])).toBe(`error: no session named 20000101-000000-dead in ${root(h)}\n`);
}, 40000);

test("a session without a readable meta.json: one error line, exit 1", async () => {
  const { h, newer } = await twoSessions([]);
  writeFileSync(join(dirOf(h, newer), "meta.json"), "{not json");
  expect(await plainError(h, ["--resume", newer, "-p", "x"])).toBe(`error: session ${newer} has no readable meta.json\n`);
}, 40000);

test("a session with neither transcript valid: one error line, exit 1", async () => {
  const { h, newer } = await twoSessions([]);
  writeFileSync(join(dirOf(h, newer), "transcript.json"), "[{");
  rmSync(join(dirOf(h, newer), "transcript.last_good.json"), { force: true });
  expect(await plainError(h, ["--resume", newer, "-p", "x"])).toBe(`error: session ${newer} has no valid transcript.json or transcript.last_good.json\n`);
}, 40000);

test("an invalid transcript.json resumes from transcript.last_good.json with the stderr warning", async () => {
  const { h, newer } = await twoSessions([{ text: "resumed" }]);
  const dir = dirOf(h, newer);
  const good = JSON.parse(readFileSync(join(dir, "transcript.last_good.json"), "utf8"));
  writeFileSync(join(dir, "transcript.json"), '[{"role":"robot","content":"x"}]');
  const r = await h.run(["--resume", newer, "-p", "again"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(r.stderr).toBe("transcript.json is invalid; resuming from transcript.last_good.json\n");
  expect(wire(h, 2).map((m) => m.content)).toEqual([...good.map((m: Wire) => m.content), "again"]);
}, 40000);

test("the resumed run uses the current config's model in the request, meta.json and the journal", async () => {
  const h = await harness([{ text: "first" }, { text: "second" }]);
  writeConfig(h, "first/model");
  expect((await h.run(["-p", "one"], { timeoutMs: 15000 })).status).toBe(0);
  writeConfig(h, "second/model");
  const [id] = ids(h);
  const r = await h.run(["--resume", "-p", "two"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect([body(h, 0).model, body(h, 1).model]).toEqual(["first/model", "second/model"]);
  expect(JSON.parse(readFileSync(join(dirOf(h, id!), "meta.json"), "utf8")).model).toBe("second/model");
  expect(journal(h, id!).filter((e) => e.type === "start").map((e) => e.model)).toEqual(["first/model", "second/model"]);
}, 40000);

test("a rejected request restores transcript.last_good.json as it is on disk, edits included", async () => {
  const edit = `python3 -c "import json,os;p=os.environ['MIZERO_SESSION']+'/transcript.last_good.json';m=json.load(open(p));m[0]['content']='edited go';json.dump(m,open(p,'w'),indent=2)"`;
  const h = await harness([call("c1", edit), rejected(400), { text: "Recovered fine." }]);
  const r = await h.run(["-p", "go"], { timeoutMs: 20000 });
  expect(r.status).toBe(0);
  expect(h.server.requests).toHaveLength(3);
  expect(wire(h, 2).map((m) => String(m.content))).toEqual([
    "edited go",
    "[harness] the provider rejected the request (HTTP 400); transcript.json was restored from transcript.last_good.json",
  ]);
}, 40000);

test("a resumed transcript keeps unknown fields and a non-string reasoning as they were", async () => {
  const { h, newer } = await twoSessions([{ text: "resumed" }]);
  const dir = dirOf(h, newer);
  const list = JSON.parse(readFileSync(join(dir, "transcript.json"), "utf8"));
  list[0].extra = { kept: [1, "two"] };
  const assistant = list.find((m: Wire) => m.role === "assistant");
  assistant.reasoning = 5;
  writeFileSync(join(dir, "transcript.json"), JSON.stringify(list, null, 2));
  const r = await h.run(["--resume", newer, "-p", "again"], { timeoutMs: 15000 });
  expect(r.status).toBe(0);
  expect(ids(h)).toHaveLength(2);
  expect(userTexts(h, 2)).toEqual(["two", "[mizero] turn 1", "again"]);
  const saved = JSON.parse(readFileSync(join(dir, "transcript.json"), "utf8"));
  expect(saved[0].extra).toEqual({ kept: [1, "two"] });
  expect(saved.find((m: Wire) => m.role === "assistant").reasoning).toBe(5);
  expect(Object.keys(saved[0])).toEqual(Object.keys(list[0]));
}, 40000);
