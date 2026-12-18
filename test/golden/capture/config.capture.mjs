import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { writeGolden } from "./support.mjs";

const state = vi.hoisted(() => ({ files: {}, directories: new Set(), failures: {}, passwdHome: "<ROOT>/passwd-home" }));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal()),
  readFile: async (path) => {
    if (state.failures[path]) throw Object.assign(new Error(state.failures[path]), { code: state.failures[path] });
    if (state.directories.has(path)) throw Object.assign(new Error("EISDIR"), { code: "EISDIR" });
    if (path in state.files) return state.files[path];
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  },
}));

vi.mock("node:os", async (importOriginal) => ({ ...(await importOriginal()), homedir: () => state.passwdHome }));

const { loadConfig } = await import("@ts/config");

const HOME = "<ROOT>/home";
const CONFIG = `${HOME}/.mizero/config.json`;
const saved = { ...process.env };

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("MIZERO_") || key === "HOME" || key === "MY_KEY_VAR" || key === "OTHER_KEY_VAR") delete process.env[key];
});

afterEach(() => {
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, saved);
  state.files = {};
  state.directories = new Set();
  state.failures = {};
});

const fileAt = (path, data) => [path, typeof data === "string" ? data : JSON.stringify(data)];

const definitions = [
  { name: "missing-file", env: { HOME, MIZERO_API_KEY: "k-env" } },
  { name: "file-overrides-everything-it-can", env: { HOME }, file: { model: "file-model", baseURL: "http://file.test", contextWindow: 1000, maxOutputTokens: 10, bashTimeoutS: 5, toolOutputMaxChars: 100, cacheControl: false, apiKey: "k-file" } },
  { name: "empty-object-file", env: { HOME, MIZERO_API_KEY: "k-env" }, file: {} },
  { name: "model-file-over-default", env: { HOME, MIZERO_API_KEY: "k" }, file: { model: "file-model" } },
  { name: "model-env-over-file", env: { HOME, MIZERO_API_KEY: "k", MIZERO_MODEL: "env-model" }, file: { model: "file-model" } },
  { name: "model-flag-over-env", env: { HOME, MIZERO_API_KEY: "k", MIZERO_MODEL: "env-model" }, file: { model: "file-model" }, flags: { model: "flag-model" } },
  { name: "model-empty-env-ignored", env: { HOME, MIZERO_API_KEY: "k", MIZERO_MODEL: "" }, file: { model: "file-model" } },
  { name: "model-undefined-flag-ignored", env: { HOME, MIZERO_API_KEY: "k" }, file: { model: "file-model" }, flags: { model: undefined } },
  { name: "baseurl-file-over-default", env: { HOME, MIZERO_API_KEY: "k" }, file: { baseURL: "http://file.test" } },
  { name: "baseurl-env-over-file", env: { HOME, MIZERO_API_KEY: "k", MIZERO_BASE_URL: "http://env.test" }, file: { baseURL: "http://file.test" } },
  { name: "baseurl-flag-over-env", env: { HOME, MIZERO_API_KEY: "k", MIZERO_BASE_URL: "http://env.test" }, file: { baseURL: "http://file.test" }, flags: { baseURL: "http://flag.test" } },
  { name: "provider-env-over-file", env: { HOME, MIZERO_API_KEY: "k", MIZERO_PROVIDER: "chat-completions" }, file: { provider: "x" } },
  { name: "provider-flag-over-env", env: { HOME, MIZERO_API_KEY: "k", MIZERO_PROVIDER: "x" }, flags: { provider: "chat-completions" } },
  { name: "provider-file-unknown", env: { HOME, MIZERO_API_KEY: "k" }, file: { provider: "x" } },
  { name: "provider-env-unknown", env: { HOME, MIZERO_API_KEY: "k", MIZERO_PROVIDER: "x" } },
  { name: "provider-flag-unknown", env: { HOME, MIZERO_API_KEY: "k" }, flags: { provider: "x" } },
  { name: "provider-empty-env-ignored", env: { HOME, MIZERO_API_KEY: "k", MIZERO_PROVIDER: "" } },
  { name: "key-env-over-file", env: { HOME, MIZERO_API_KEY: "k-env" }, file: { apiKey: "k-file" } },
  { name: "key-from-file", env: { HOME }, file: { apiKey: "k-file" } },
  { name: "key-from-reference", env: { HOME, MY_KEY_VAR: "k-ref" }, file: { apiKey: "$MY_KEY_VAR" } },
  { name: "key-reference-unset", env: { HOME }, file: { apiKey: "$MY_KEY_VAR" } },
  { name: "key-reference-empty-value", env: { HOME, MY_KEY_VAR: "" }, file: { apiKey: "$MY_KEY_VAR" } },
  { name: "key-reference-empty-name", env: { HOME }, file: { apiKey: "$" } },
  { name: "key-env-over-reference", env: { HOME, MIZERO_API_KEY: "k-env", MY_KEY_VAR: "k-ref" }, file: { apiKey: "$MY_KEY_VAR" } },
  { name: "key-reference-is-not-the-file-text", env: { HOME, MY_KEY_VAR: "k-ref" }, file: { apiKey: "$MY_KEY_VAR", model: "m" } },
  { name: "key-absent", env: { HOME } },
  { name: "key-empty-string-in-file", env: { HOME }, file: { apiKey: "" } },
  { name: "key-not-a-string", env: { HOME }, file: { apiKey: 5 } },
  { name: "key-empty-env-ignored", env: { HOME, MIZERO_API_KEY: "" }, file: { apiKey: "k-file" } },
  { name: "key-never-in-config-object", env: { HOME, MIZERO_API_KEY: "k-env" }, file: { apiKey: "k-file", model: "m" } },
  { name: "cannot-read-directory", env: { HOME, MIZERO_API_KEY: "k" }, directory: CONFIG },
  { name: "cannot-read-permission", env: { HOME, MIZERO_API_KEY: "k" }, failure: "EACCES" },
  { name: "invalid-json-malformed", env: { HOME, MIZERO_API_KEY: "k" }, file: "{oops" },
  { name: "invalid-json-empty-file", env: { HOME, MIZERO_API_KEY: "k" }, file: "" },
  { name: "invalid-json-array", env: { HOME, MIZERO_API_KEY: "k" }, file: "[]" },
  { name: "invalid-json-null", env: { HOME, MIZERO_API_KEY: "k" }, file: "null" },
  { name: "invalid-json-number", env: { HOME, MIZERO_API_KEY: "k" }, file: "5" },
  { name: "invalid-json-string", env: { HOME, MIZERO_API_KEY: "k" }, file: '"text"' },
  { name: "invalid-json-true", env: { HOME, MIZERO_API_KEY: "k" }, file: "true" },
  { name: "cache-control-false", env: { HOME, MIZERO_API_KEY: "k" }, file: { cacheControl: false } },
  { name: "cache-control-true", env: { HOME, MIZERO_API_KEY: "k" }, file: { cacheControl: true } },
  { name: "cache-control-string", env: { HOME, MIZERO_API_KEY: "k" }, file: { cacheControl: "yes" } },
  { name: "cache-control-number", env: { HOME, MIZERO_API_KEY: "k" }, file: { cacheControl: 1 } },
  { name: "cache-control-null", env: { HOME, MIZERO_API_KEY: "k" }, file: { cacheControl: null } },
  { name: "error-order-invalid-json-before-key", env: { HOME }, file: "{" },
  { name: "error-order-provider-before-cache-control", env: { HOME, MIZERO_API_KEY: "k" }, file: { provider: "x", cacheControl: "no" } },
  { name: "numbers-from-file", env: { HOME, MIZERO_API_KEY: "k" }, file: { contextWindow: 123456, maxOutputTokens: 4096, bashTimeoutS: 30, toolOutputMaxChars: 5000 } },
  { name: "home-set", env: { HOME: "/x", MIZERO_API_KEY: "k" }, extraFiles: { "/x/.mizero/config.json": { model: "from-x" }, [CONFIG]: { model: "from-root-home" }, "<ROOT>/passwd-home/.mizero/config.json": { model: "from-passwd" } } },
  { name: "home-unset", env: { MIZERO_API_KEY: "k" }, extraFiles: { "/x/.mizero/config.json": { model: "from-x" }, [CONFIG]: { model: "from-root-home" }, "<ROOT>/passwd-home/.mizero/config.json": { model: "from-passwd" } } },
  { name: "home-empty", env: { HOME: "", MIZERO_API_KEY: "k" }, extraFiles: { "/x/.mizero/config.json": { model: "from-x" }, [CONFIG]: { model: "from-root-home" }, "<ROOT>/passwd-home/.mizero/config.json": { model: "from-passwd" } } },
  { name: "home-trailing-slash", env: { HOME: "/x/", MIZERO_API_KEY: "k" }, extraFiles: { "/x/.mizero/config.json": { model: "from-x" } } },
];

async function run(definition) {
  state.files = {};
  state.directories = new Set();
  state.failures = {};
  for (const key of Object.keys(process.env)) if (key.startsWith("MIZERO_") || key === "HOME" || key === "MY_KEY_VAR" || key === "OTHER_KEY_VAR") delete process.env[key];
  Object.assign(process.env, definition.env);
  if (definition.file !== undefined) state.files[CONFIG] = fileAt(CONFIG, definition.file)[1];
  for (const [path, data] of Object.entries(definition.extraFiles ?? {})) state.files[path] = fileAt(path, data)[1];
  if (definition.directory) state.directories.add(definition.directory);
  if (definition.failure) state.failures[CONFIG] = definition.failure;
  const result = { name: definition.name, env: definition.env, ...(definition.flags && { flags: definition.flags }), ...(definition.file !== undefined && { file: definition.file }), ...(definition.extraFiles && { files: definition.extraFiles }), ...(definition.directory && { directory: definition.directory }), ...(definition.failure && { failure: definition.failure }), passwdHome: state.passwdHome };
  try {
    const loaded = await loadConfig(definition.flags);
    result.config = loaded.config;
    result.keyVar = loaded.keyVar ?? null;
    try {
      result.auth = await loaded.auth();
    } catch (error) {
      result.authError = error.message;
    }
  } catch (error) {
    result.error = error.message;
  }
  return result;
}

function homedirOf(name, env) {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(require('os').homedir()))"], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  const value = JSON.parse(child.stdout);
  return { name, env, homedir: value === userInfo().homedir ? "<PASSWD_HOME>" : value };
}

test("capture config", async () => {
  const cases = [];
  for (const definition of definitions) cases.push(await run(definition));
  expect(cases[0].config.contextWindow).toBe(400000);
  const homedir = [
    homedirOf("home-set", { HOME: "/x" }),
    homedirOf("home-unset", {}),
    homedirOf("home-empty", { HOME: "" }),
    homedirOf("home-trailing-slash", { HOME: "/x/" }),
    homedirOf("home-relative", { HOME: "rel" }),
  ];
  writeGolden("config", { defaults: cases[0].config, cases, homedir });
});
