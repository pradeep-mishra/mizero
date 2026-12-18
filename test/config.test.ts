import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const CANARY = "sk-or-v1-canary-cfg-5e1d0b";
const DEFAULTS = {
  provider: "chat-completions",
  baseURL: "https://openrouter.ai/api/v1",
  model: "anthropic/claude-opus-5.5",
  contextWindow: 400000,
  maxOutputTokens: 32000,
  bashTimeoutS: 120,
  toolOutputMaxChars: 30000,
  cacheControl: true,
};

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mizero-cfg-"));
  vi.stubEnv("HOME", home);
  for (const k of ["MIZERO_PROVIDER", "MIZERO_BASE_URL", "MIZERO_API_KEY", "MIZERO_MODEL", "OPENROUTER_API_KEY", "CFG_TEST_KEY"])
    vi.stubEnv(k, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function writeConfig(text: string) {
  mkdirSync(join(home, ".mizero"), { recursive: true });
  writeFileSync(join(home, ".mizero", "config.json"), text);
}

async function load() {
  const { loadConfig } = await import("../src-ts/config");
  const r = await loadConfig();
  expect(JSON.stringify(r.config)).not.toContain(CANARY);
  expect(JSON.stringify(r)).not.toContain(CANARY);
  return r;
}

test("defaults per design 1.6 when the file sets only a key", async () => {
  writeConfig(JSON.stringify({ apiKey: CANARY }));
  const { config } = await load();
  expect(config).toMatchObject(DEFAULTS);
});

test("file overrides defaults", async () => {
  writeConfig(JSON.stringify({ baseURL: "http://127.0.0.1:9/file", model: "file/model", contextWindow: 1234, cacheControl: false, apiKey: CANARY }));
  const { config } = await load();
  expect(config).toMatchObject({ baseURL: "http://127.0.0.1:9/file", model: "file/model", contextWindow: 1234, cacheControl: false, bashTimeoutS: 120 });
});

test("MIZERO_API_KEY and MIZERO_BASE_URL override the file", async () => {
  writeConfig(JSON.stringify({ baseURL: "http://127.0.0.1:9/file", apiKey: "sk-file-key-should-lose" }));
  vi.stubEnv("MIZERO_API_KEY", CANARY);
  vi.stubEnv("MIZERO_BASE_URL", "http://127.0.0.1:9/env");
  const { config, auth } = await load();
  expect(config.baseURL).toBe("http://127.0.0.1:9/env");
  const headers = JSON.stringify(await auth());
  expect(headers).toContain(`Bearer ${CANARY}`);
  expect(headers).not.toContain("sk-file-key-should-lose");
});

test("apiKey starting with $ reads that env var", async () => {
  writeConfig(JSON.stringify({ apiKey: "$CFG_TEST_KEY" }));
  vi.stubEnv("CFG_TEST_KEY", CANARY);
  const { auth } = await load();
  expect(JSON.stringify(await auth())).toContain(`Bearer ${CANARY}`);
});

test("missing config file is fine", async () => {
  const { config } = await load();
  expect(config).toMatchObject(DEFAULTS);
});

test("invalid JSON throws one plain line", async () => {
  writeConfig("{ not json");
  const { loadConfig } = await import("../src-ts/config");
  const err = await Promise.resolve()
    .then(() => loadConfig())
    .then(
      () => null,
      (e: unknown) => e as Error,
    );
  expect(err).toBeInstanceOf(Error);
  expect(err!.message).toMatch(/^[^\n]+$/);
  expect(err!.message).toContain("config.json");
});

test("no key: loader returns and auth() names the file and MIZERO_API_KEY", async () => {
  const { auth } = await load();
  const err = await Promise.resolve()
    .then(() => auth())
    .then(
      () => null,
      (e: unknown) => e as Error,
    );
  expect(err).toBeInstanceOf(Error);
  expect(err!.message).toMatch(/^[^\n]+$/);
  expect(err!.message).toContain("~/.mizero/config.json");
  expect(err!.message).toContain("MIZERO_API_KEY");
});

test("serialized config holds no key from file, env or $VAR", async () => {
  writeConfig(JSON.stringify({ apiKey: CANARY }));
  await load();
  vi.stubEnv("MIZERO_API_KEY", CANARY);
  await load();
  vi.stubEnv("MIZERO_API_KEY", undefined);
  writeConfig(JSON.stringify({ apiKey: "$CFG_TEST_KEY" }));
  vi.stubEnv("CFG_TEST_KEY", CANARY);
  await load();
});

async function caught(f: () => Promise<unknown>) {
  return f().then(
    () => null,
    (e: unknown) => e as Error,
  );
}

for (const [name, text] of [
  ["array", JSON.stringify([CANARY])],
  ["string", JSON.stringify(CANARY)],
  ["null", "null"],
]) {
  test(`config file JSON that is ${name} throws one plain line`, async () => {
    writeConfig(text);
    const { loadConfig } = await import("../src-ts/config");
    const err = await caught(() => loadConfig());
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/^[^\n]+$/);
    expect(err!.message).toContain("config.json");
    expect(err!.message).not.toContain(CANARY);
  });
}

test("a flag set to undefined keeps the file and default model", async () => {
  const { loadConfig } = await import("../src-ts/config");
  expect((await loadConfig({ model: undefined })).config.model).toBe(DEFAULTS.model);
  writeConfig(JSON.stringify({ model: "file/model" }));
  expect((await loadConfig({ model: undefined })).config.model).toBe("file/model");
});

test('apiKey "$" with no MIZERO_API_KEY: auth() throws the no-key line', async () => {
  writeConfig(JSON.stringify({ apiKey: "$" }));
  const { auth } = await load();
  const err = await caught(() => auth());
  expect(err).toBeInstanceOf(Error);
  expect(err!.message).toMatch(/^[^\n]+$/);
  expect(err!.message).toContain("~/.mizero/config.json");
  expect(err!.message).toContain("MIZERO_API_KEY");
});

test("key is read at load: deleting MIZERO_API_KEY afterwards keeps auth() working", async () => {
  vi.stubEnv("MIZERO_API_KEY", CANARY);
  const { auth } = await load();
  delete process.env.MIZERO_API_KEY;
  expect(JSON.stringify(await auth())).toContain(`Bearer ${CANARY}`);
});

test("apiKey $VAR with VAR unset: auth() error names VAR", async () => {
  writeConfig(JSON.stringify({ apiKey: "$CFG_TEST_KEY" }));
  const { auth } = await load();
  const err = await caught(() => auth());
  expect(err).toBeInstanceOf(Error);
  expect(err!.message).toMatch(/^[^\n]+$/);
  expect(err!.message).toContain("CFG_TEST_KEY");
});
