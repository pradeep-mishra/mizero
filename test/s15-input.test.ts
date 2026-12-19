import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createHarness } from "./harness";

const rustBin = process.env.MIZERO_BIN!;
const tsBin = process.env.MIZERO_TS_BIN!;

type Setup = { baseURL?: (url: string) => string; template?: string; key?: string };
type Harness = Awaited<ReturnType<typeof createHarness>>;

const mask = (text: string, h: Harness, port: string) => text.split(h.canary).join("<key>").split(h.home).join("<home>").split(h.root).join("<root>").replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>").replace(/^(retry \d+ in )\S+$/gm, "$1<delay>").replace(new RegExp(port, "g"), "<port>");

async function observe(bin: string, setup: Setup) {
  const h = await createHarness([{ text: "ok", usage: { prompt_tokens: 10, completion_tokens: 2 } }]);
  try {
    const port = new URL(h.server.url).port;
    const baseURL = setup.template?.replaceAll("__HP__", `127.0.0.1:${port}`).replaceAll("__PORT__", port) ?? setup.baseURL?.(h.server.url);
    if (baseURL !== undefined) writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL, apiKey: h.canary, cacheControl: false }));
    let wrapped = bin;
    if (setup.key !== undefined) {
      wrapped = join(h.root, "with-key.sh");
      const octal = [...Buffer.from(setup.key, "utf8")].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("");
      writeFileSync(wrapped, `#!/bin/sh\nMIZERO_API_KEY="$(printf '${octal}')"\nexport MIZERO_API_KEY\nexec '${bin}' "$@"\n`);
      chmodSync(wrapped, 0o755);
    }
    const r = await h.run(["-p", "go"], { bin: wrapped, timeoutMs: 40000 });
    return {
      status: r.status,
      stdout: mask(r.stdout, h, port),
      stderr: mask(r.stderr, h, port),
      requests: h.server.requests.length,
      paths: h.server.requests.map((q) => q.path),
      authorization: h.server.requests.map((q) => mask(String(q.headers.authorization ?? ""), h, port)),
    };
  } finally {
    await h.cleanup().catch(() => {});
  }
}

async function bothAgree(setup: Setup) {
  const [ts, rust] = await Promise.all([observe(tsBin, setup), observe(rustBin, setup)]);
  expect(rust).toEqual(ts);
  return ts;
}

describe("a baseURL that fetch accepts or refuses is read as TS reads it", () => {
  const cases: [string, (url: string) => string][] = [
    ["a leading space", (url) => ` ${url}`],
    ["a trailing newline", (url) => `${url}\n`],
    ["a trailing space", (url) => `${url} `],
    ["a tab inside", (url) => url.replace(/^(http:\/\/127\.0\.0\.1:\d+)/, "$1\t")],
    ["a backslash for the path slash", (url) => url.replace(/^(http:\/\/127\.0\.0\.1:\d+)\//, "$1\\")],
    ["user:pw@ credentials", (url) => url.replace("http://", "http://user:pw@")],
  ];
  for (const [name, baseURL] of cases)
    test(`${name}: exit, stdout, stderr and request count equal TS`, async () => {
      await bothAgree({ baseURL });
    }, 120000);
});

const probeUrls: [string, string][] = [
  ["plain", "http://__HP__/v1"],
  ["dot segment", "http://__HP__/x/../v1"],
  ["dot segment single", "http://__HP__/./v1"],
  ["encoded dot segment", "http://__HP__/x/%2e%2e/v1"],
  ["trailing dotdot", "http://__HP__/v1/z/.."],
  ["space in query", "http://__HP__/v1?a b"],
  ["query plain", "http://__HP__/v1?a=1"],
  ["fragment", "http://__HP__/v1#f"],
  ["non-ascii path", "http://__HP__/v1é"],
  ["trailing nbsp", "http://__HP__/v1\u00a0"],
  ["quote in path", "http://__HP__/v\"1"],
  ["angle in path", "http://__HP__/v<1>"],
  ["brace in path", "http://__HP__/v{1}"],
  ["backtick in path", "http://__HP__/v`1"],
  ["caret pipe in path", "http://__HP__/v^|1"],
  ["empty userinfo", "http://@__HP__/v1"],
  ["user only", "http://u@__HP__/v1"],
  ["at in path", "http://__HP__/v1@x"],
  ["uppercase scheme", "HTTP://__HP__/v1"],
  ["uppercase scheme with creds", "HTTP://u:p@__HP__/v1"],
  ["uppercase host", "http://LOCALHOST:__PORT__/v1"],
  ["no slashes", "http:__HP__/v1"],
  ["one slash", "http:/__HP__/v1"],
  ["three slashes", "http:///__HP__/v1"],
  ["ipv4 short", "http://127.1:__PORT__/v1"],
  ["ipv4 decimal", "http://2130706433:__PORT__/v1"],
  ["ipv4 hex", "http://0x7f.0.0.1:__PORT__/v1"],
  ["space in host", "http://127.0.0.1 :__PORT__/v1"],
  ["leading zero port", "http://127.0.0.1:0__PORT__/v1"],
  ["empty port", "http://127.0.0.1:/v1"],
  ["control char inside", "http://__HP__/v\u00011"],
  ["leading C0", "\u0001http://__HP__/v1"],
  ["percent lowercase", "http://__HP__/v%311"],
  ["bad percent", "http://__HP__/v1%zz"],
  ["double slash path", "http://__HP__//v1"],
  ["host trailing dot", "http://localhost.:__PORT__/v1"],
  ["ftp scheme", "ftp://__HP__/v1"],
  ["no scheme", "__HP__/v1"],
  ["backslash then at", "http://__HP__\\v1@x"],
  ["tab in scheme", "ht\ttp://__HP__/v1"],
];

const networkError = "error: network error after 5 tries; try again later, or check baseURL in ~/.mizero/config.json or MIZERO_BASE_URL\n";

describe("every base URL of the probe is read as TS reads it", () => {
  for (const [name, template] of probeUrls)
    test(`${name}: exit, stdout, stderr, request count, request paths and Authorization equal TS`, async () => {
      await bothAgree({ template });
    }, 120000);
});

describe("an API key outside visible ASCII", () => {
  test("a key with a character above U+00FF: exit, stdout, stderr, request count and Authorization equal TS", async () => {
    const ts = await bothAgree({ key: "sk-test-key\u0100" });
    expect(ts.requests).toBe(0);
  }, 120000);

  const latin1: [string, string][] = [
    ["ending in U+00A0", "\u00a0"],
    ["ending in é", "é"],
  ];
  for (const [name, tail] of latin1)
    test(`a key ${name}: TS sends it as a Latin-1 byte, Rust sends nothing and prints the network error`, async () => {
      const key = `sk-test-key${tail}`;
      const [ts, rust] = await Promise.all([observe(tsBin, { key }), observe(rustBin, { key })]);
      expect({ status: ts.status, stdout: ts.stdout, requests: ts.requests, authorization: ts.authorization }).toEqual({
        status: 0,
        stdout: "ok\n",
        requests: 1,
        authorization: [`Bearer ${key}`],
      });
      expect({ status: rust.status, stdout: rust.stdout, requests: rust.requests, authorization: rust.authorization }).toEqual({
        status: 1,
        stdout: "",
        requests: 0,
        authorization: [],
      });
      expect(rust.stderr.endsWith(networkError)).toBe(true);
    }, 120000);
});
