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
      authorization: h.server.requests.map((q) => q.headers.authorization ?? null),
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

describe("an API key outside visible ASCII is sent as TS sends it", () => {
  const keys: [string, string][] = [
    ["ending in U+00A0", "sk-test-key\u00a0"],
    ["ending in é", "sk-test-keyé"],
    ["with a character above U+00FF", "sk-test-key\u0100"],
  ];
  for (const [name, key] of keys)
    test(`a key ${name}: exit, request count and Authorization bytes equal TS`, async () => {
      await bothAgree({ key });
    }, 120000);
});
