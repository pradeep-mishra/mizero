import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import type { Step } from "./fake-server";

const evidence = join(".ril", "evidence", "S7", process.env.EVIDENCE_VERSION ?? "local", "t4-cache");
const cases = { absent: {}, on: { cacheControl: true }, off: { cacheControl: false } };
type Name = keyof typeof cases;
type Out = { status: number | null; bodies: string[]; invariant: boolean };
const out = {} as Record<Name, Out>;
const steps = (): Step[] => [
  { toolCalls: [{ id: "call_c", name: "bash", arguments: JSON.stringify({ command: "echo hi", description: "Print a short greeting" }) }] },
  { text: "Done." },
];
const tag = '"cache_control":{"type":"ephemeral"}';
const count = (s: string) => s.split('"cache_control"').length - 1;
let h: Awaited<ReturnType<typeof createHarness>>;

beforeAll(async () => {
  h = await createHarness(Object.keys(cases).flatMap(steps));
  const file = join(h.home, ".mizero", "config.json");
  for (const [name, extra] of Object.entries(cases) as [Name, object][]) {
    writeFileSync(file, JSON.stringify({ baseURL: h.server.url, apiKey: h.canary, ...extra }));
    const n = h.server.requests.length;
    const r = await h.run(["-p", "go"], { timeoutMs: 15000 });
    const reqs = h.server.requests.slice(n);
    out[name] = { status: r.status, bodies: reqs.map((q) => q.body), invariant: reqs.some((q) => q.invariant) };
  }
  writeFileSync(file, JSON.stringify({ baseURL: h.server.url, apiKey: h.canary }));
}, 120000);

afterAll(async () => {
  await h.cleanup(evidence);
});

const accepted = (name: Name) => {
  expect(out[name].status).toBe(0);
  expect(out[name].invariant).toBe(false);
  expect(out[name].bodies.length).toBe(2);
};

const marked = (name: Name) => {
  accepted(name);
  for (const body of out[name].bodies) {
    const req = JSON.parse(body);
    const messages: unknown[] = req.messages;
    expect(count(body)).toBe(2);
    expect(JSON.stringify(messages[0]).includes(tag)).toBe(true);
    expect(JSON.stringify(messages.at(-1)).includes(tag)).toBe(true);
    expect(messages.slice(1, -1).filter((m) => count(JSON.stringify(m)) > 0).length).toBe(0);
    expect(Object.entries(req).filter(([k, v]) => k !== "messages" && count(JSON.stringify(v)) > 0).length).toBe(0);
  }
  const messages = JSON.parse(out[name].bodies[1] ?? "{}").messages ?? [];
  expect(messages.at(-2)?.role === "tool").toBe(true);
  expect(messages.at(-1)?.role === "user" && JSON.stringify(messages.at(-1)).includes("[mizero] turn 1 · ")).toBe(true);
};

test("cacheControl absent: system and last message carry ephemeral cache_control, nothing else", () => marked("absent"));
test("cacheControl true: system and last message carry ephemeral cache_control, nothing else", () => marked("on"));
test("cacheControl false: no request body contains cache_control", () => {
  accepted("off");
  expect(out.off.bodies.filter((b) => b.includes("cache_control")).length).toBe(0);
});
