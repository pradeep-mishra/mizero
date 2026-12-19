import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createHarness } from "./harness";

const rustBin = process.env.MIZERO_BIN!;
const tsBin = process.env.MIZERO_TS_BIN!;

type Setup = { baseURL?: (url: string) => string; key?: string };
type Harness = Awaited<ReturnType<typeof createHarness>>;

const mask = (text: string, h: Harness) => text.split(h.canary).join("<key>").split(h.home).join("<home>").split(h.root).join("<root>").replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>").replace(/^(retry \d+ in )\S+$/gm, "$1<delay>");

async function observe(bin: string, setup: Setup) {
  const h = await createHarness([{ text: "ok", usage: { prompt_tokens: 10, completion_tokens: 2 } }]);
  try {
    if (setup.baseURL) writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: setup.baseURL(h.server.url), apiKey: h.canary, cacheControl: false }));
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
      stdout: mask(r.stdout, h),
      stderr: mask(r.stderr, h),
      requests: h.server.requests.length,
      authorization: h.server.requests.map((q) => mask(String(q.headers.authorization ?? ""), h)),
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

const networkError = "error: network error after 5 tries; try again later, or check baseURL in ~/.mizero/config.json or MIZERO_BASE_URL\n";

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
