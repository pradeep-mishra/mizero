import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";

const evidence = join(".ril", "evidence", "S7", process.env.EVIDENCE_VERSION ?? "local", "t3-precedence");
type Case = { config: object | string; env?: string[]; args?: string[] };
type Out = { status: number | null; requests: number; model: unknown; lines: string[] };
const cases = {
  flag: { config: { model: "m-file" }, env: ["MIZERO_MODEL=m-env"], args: ["--model", "m-flag"] },
  env: { config: { model: "m-file" }, env: ["MIZERO_MODEL=m-env"] },
  file: { config: { model: "m-file" } },
  default: { config: {} },
  emptyEnv: { config: { model: "m-file" }, env: ["MIZERO_MODEL="] },
  unknownKey: { config: { zzz: 1 } },
  providerFile: { config: { provider: "x" } },
  providerEnv: { config: {}, env: ["MIZERO_PROVIDER=x"] },
  badJson: { config: "{bad" },
  cacheString: { config: { cacheControl: "yes" } },
  bogusFlag: { config: {}, args: ["--bogus"] },
  modelNoValue: { config: {}, args: ["--model"] },
} satisfies Record<string, Case>;
type Name = keyof typeof cases;
const out = {} as Record<Name, Out>;
let h: Awaited<ReturnType<typeof createHarness>>;

beforeAll(async () => {
  h = await createHarness(Object.keys(cases).map(() => ({ text: "Done." })));
  const file = join(h.home, ".mizero", "config.json");
  for (const [name, c] of Object.entries(cases) as [Name, Case][]) {
    const base = { baseURL: h.server.url, apiKey: h.canary };
    writeFileSync(file, typeof c.config === "string" ? c.config : JSON.stringify({ ...base, ...c.config }));
    const env = typeof c.config === "string" ? [`MIZERO_BASE_URL=${h.server.url}`] : [];
    const n = h.server.requests.length;
    const r = await h.run([...env, ...(c.env ?? []), process.env.MIZERO_BIN!, "-p", "go", ...(c.args ?? [])], { bin: "/usr/bin/env", timeoutMs: 15000 });
    const req = h.server.requests[n];
    const model = req ? JSON.parse(req.body).model : undefined;
    out[name] = { status: r.status, requests: h.server.requests.length - n, model, lines: r.stderr.split("\n").filter((l) => l.trim()) };
  }
  writeFileSync(file, JSON.stringify({ baseURL: h.server.url, apiKey: h.canary }));
}, 240000);

afterAll(async () => {
  await h.cleanup(evidence);
});

const model = (name: Name, want: string) => {
  expect(out[name].status).toBe(0);
  expect(out[name].requests).toBe(1);
  expect(out[name].model === want).toBe(true);
};

test("flag beats env beats config: --model m-flag", () => model("flag", "m-flag"));
test("no flag: MIZERO_MODEL m-env", () => model("env", "m-env"));
test("no flag, no env: config m-file", () => model("file", "m-file"));
test("no model anywhere: default anthropic/claude-opus-5.5", () => model("default", "anthropic/claude-opus-5.5"));
test("MIZERO_MODEL empty falls through to config m-file", () => model("emptyEnv", "m-file"));

test("unknown config key zzz: exit 0, request sent", () => {
  expect(out.unknownKey.status).toBe(0);
  expect(out.unknownKey.requests).toBe(1);
});

const rejects = (name: Name, names?: RegExp) => {
  const o = out[name];
  expect(o.status).toBe(1);
  expect(o.requests).toBe(0);
  expect(o.lines.some((l) => /^\s+at /.test(l))).toBe(false);
  expect(o.lines.length).toBe(1);
  expect((o.lines[0] ?? "").startsWith("error:")).toBe(true);
  if (names) expect(names.test(o.lines[0] ?? "")).toBe(true);
};

test("config provider x: one error line naming x, no request", () => rejects("providerFile", /\bx\b/));
test("MIZERO_PROVIDER=x: one error line, no request", () => rejects("providerEnv"));
test("config text {bad: one error line, no request", () => rejects("badJson"));
test("cacheControl a string: one error line naming cacheControl, no request", () => rejects("cacheString", /cacheControl/));
test("-p go --bogus: one error line naming --bogus, no request", () => rejects("bogusFlag", /--bogus/));
test("-p go --model with no value: one error line naming --model, no request", () => rejects("modelNoValue", /--model/));
