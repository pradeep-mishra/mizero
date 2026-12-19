import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, test } from "vitest";
import { createHarness } from "./harness";

const rustBin = process.env.MIZERO_BIN!;
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let tsBin = "";

beforeAll(() => {
  if (process.env.MIZERO_TS_BIN) {
    tsBin = process.env.MIZERO_TS_BIN;
    return;
  }
  const built = spawnSync("node", [join(repo, "test", "golden", "build-ts.mjs")], { cwd: repo, encoding: "utf8", env: { ...process.env }, timeout: 600_000 });
  if (built.status !== 0) throw new Error(`build-ts.mjs exited ${built.status}: ${built.stderr || built.stdout}`);
  tsBin = built.stdout.trim().split("\n").pop()!;
}, 660_000);

type Setup = { baseURL?: (url: string) => string; template?: string; viaEnv?: boolean; key?: string };
type Harness = Awaited<ReturnType<typeof createHarness>>;

const mask = (text: string, h: Harness, port: string) => text.split(h.canary).join("<key>").split(h.home).join("<home>").split(h.root).join("<root>").replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>").replace(/^(retry \d+ in )\S+$/gm, "$1<delay>").replace(new RegExp(port, "g"), "<port>");

async function observe(bin: string, setup: Setup) {
  const h = await createHarness([{ text: "ok", usage: { prompt_tokens: 10, completion_tokens: 2 } }]);
  try {
    const port = new URL(h.server.url).port;
    const baseURL = setup.template?.replaceAll("__HP__", `127.0.0.1:${port}`).replaceAll("__PORT__", port) ?? setup.baseURL?.(h.server.url);
    if (baseURL !== undefined && !setup.viaEnv) writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL, apiKey: h.canary, cacheControl: false }));
    let wrapped = bin;
    if (setup.key !== undefined || setup.viaEnv) {
      wrapped = join(h.root, "with-env.sh");
      const lines = ["#!/bin/sh"];
      if (setup.key !== undefined) {
        const octal = [...Buffer.from(setup.key, "utf8")].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("");
        lines.push(`MIZERO_API_KEY="$(printf '${octal}')"`, "export MIZERO_API_KEY");
      }
      if (setup.viaEnv) lines.push(`MIZERO_BASE_URL='${baseURL!.replaceAll("'", "'\\''")}'`, "export MIZERO_BASE_URL");
      lines.push(`exec '${bin}' "$@"`);
      writeFileSync(wrapped, `${lines.join("\n")}\n`);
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

const acc12Urls: [string, string, "config" | "env"][] = [
  ["control plain", "http://__HP__/v1", "config"],
  ["ipv6 loopback", "http://[::1]:__PORT__/v1", "config"],
  ["ipv6 long form", "http://[0:0:0:0:0:0:0:1]:__PORT__/v1", "config"],
  ["ipv6 v4-mapped upper", "http://[::FFFF:127.0.0.1]:__PORT__/v1", "config"],
  ["ipv6 zone id", "http://[::1%25lo0]:__PORT__/v1", "config"],
  ["ipv6 unbracketed", "http://::1:__PORT__/v1", "config"],
  ["ipv6 open bracket", "http://[::1:__PORT__/v1", "config"],
  ["ipv6 leading zeros", "http://[0000::0001]:__PORT__/v1", "config"],
  ["port plus sign", "http://127.0.0.1:+__PORT__/v1", "config"],
  ["port then space", "http://127.0.0.1:__PORT__ /v1", "config"],
  ["port 65536", "http://127.0.0.1:65536/v1", "config"],
  ["port huge", "http://127.0.0.1:99999999999999999999/v1", "config"],
  ["port twice", "http://127.0.0.1:__PORT__:__PORT__/v1", "config"],
  ["port tab inside", "http://127.0.0.1:\t__PORT__/v1", "config"],
  ["host percent digits", "http://%31%32%37.0.0.1:__PORT__/v1", "config"],
  ["host percent letter", "http://loc%61lhost:__PORT__/v1", "config"],
  ["host percent dot", "http://127.0.0%2e1:__PORT__/v1", "config"],
  ["host fullwidth digits", "http://\uff11\uff12\uff17.\uff10.\uff10.\uff11:__PORT__/v1", "config"],
  ["host fullwidth letters", "http://\uff4c\uff4f\uff43\uff41\uff4c\uff48\uff4f\uff53\uff54:__PORT__/v1", "config"],
  ["host soft hyphen", "http://local\u00adhost:__PORT__/v1", "config"],
  ["host zero width space", "http://local\u200bhost:__PORT__/v1", "config"],
  ["host ideographic stop", "http://127\u30020\u30020\u30021:__PORT__/v1", "config"],
  ["host nbsp", "http://127.0.0.1\u00a0:__PORT__/v1", "config"],
  ["ipv4 trailing dot", "http://127.0.0.1.:__PORT__/v1", "config"],
  ["ipv4 octal", "http://0177.0.0.1:__PORT__/v1", "config"],
  ["ipv4 two parts", "http://127.16777217:__PORT__/v1", "config"],
  ["ipv4 overflow", "http://4294967297:__PORT__/v1", "config"],
  ["ipv4 bad octal", "http://09.0.0.1:__PORT__/v1", "config"],
  ["userinfo colon only", "http://:@__HP__/v1", "config"],
  ["userinfo colon pass", "http://:p@__HP__/v1", "config"],
  ["userinfo user colon", "http://u:@__HP__/v1", "config"],
  ["userinfo double at", "http://@@__HP__/v1", "config"],
  ["userinfo percent at", "http://%40@__HP__/v1", "config"],
  ["path mixed case dots", "http://__HP__/a/b/%2E%2e/%2E/v1", "config"],
  ["path dot slash encoded", "http://__HP__/v1/..%2fx", "config"],
  ["path lone percent", "http://__HP__/v1%", "config"],
  ["path semicolon", "http://__HP__/v1;x=1", "config"],
  ["path trailing backslash", "http://__HP__/v1\\", "config"],
  ["path nul", "http://__HP__/v1\u0000", "config"],
  ["path del", "http://__HP__/v1\u007f", "config"],
  ["path one-dot leader", "http://__HP__/v1/\u2024\u2024/x", "config"],
  ["path pipe", "http://__HP__/a|b", "config"],
  ["path square brackets", "http://__HP__/a[b]", "config"],
  ["path hash encoded", "http://__HP__/a%23b", "config"],
  ["query braces pipe", "http://__HP__/v1?a={b}|^`", "config"],
  ["query backslash", "http://__HP__/v1?a=\\b", "config"],
  ["query apostrophe", "http://__HP__/v1?a='b'", "config"],
  ["query non-ascii", "http://__HP__/v1?\u00e9", "config"],
  ["query del", "http://__HP__/v1?a\u007f", "config"],
  ["query bad percent", "http://__HP__/v1?a=%zz", "config"],
  ["query square brackets", "http://__HP__/v1?a[]=1", "config"],
  ["query then hash", "http://__HP__/v1?a#b?c", "config"],
  ["hash then query", "http://__HP__/v1#a?b", "config"],
  ["all backslashes", "http:\\\\__HP__\\v1", "config"],
  ["mixed case scheme", "HtTp://__HP__/v1", "config"],
  ["https plain", "https://__HP__/v1", "config"],
  ["https upper no slashes", "HTTPS:__HP__/v1", "config"],
  ["https ipv6", "https://[::1]:__PORT__/v1", "config"],
  ["javascript scheme", "javascript:alert(1)", "config"],
  ["file scheme", "file:///tmp/x", "config"],
  ["scheme with plus", "http+unix://__HP__/v1", "config"],
  ["empty", "", "config"],
  ["only spaces", "   ", "config"],
  ["leading space", "  http://__HP__/v1", "config"],
  ["newline inside host", "http://127.0.\n0.1:__PORT__/v1", "config"],
  ["env plain", "http://__HP__/v1", "env"],
  ["env dot segment", "http://__HP__/x/../v1", "env"],
  ["env colon userinfo", "http://:@__HP__/v1", "env"],
  ["env percent host", "http://%31%32%37.0.0.1:__PORT__/v1", "env"],
];

const networkError = "error: network error after 5 tries; try again later, or check baseURL in ~/.mizero/config.json or MIZERO_BASE_URL\n";

describe("every base URL of the probe is read as TS reads it", () => {
  for (const [name, template] of probeUrls)
    test(`${name}: exit, stdout, stderr, request count, request paths and Authorization equal TS`, async () => {
      await bothAgree({ template });
    }, 120000);
});

describe("every base URL of the third probe is read as TS reads it", () => {
  for (const [name, template, via] of acc12Urls)
    test(`${name}${via === "env" ? " through MIZERO_BASE_URL" : ""}: exit, stdout, stderr, request count, request paths and Authorization equal TS`, async () => {
      await bothAgree({ template, viaEnv: via === "env" });
    }, 120000);
});

describe("accepted differences in the base URL are pinned", () => {
  const rustRefuses = (rust: Awaited<ReturnType<typeof observe>>) => {
    expect({ status: rust.status, stdout: rust.stdout, requests: rust.requests }).toEqual({ status: 1, stdout: "", requests: 0 });
    expect(rust.stderr.endsWith(networkError)).toBe(true);
  };

  for (const [name, template] of [
    ["a circled letter in the host", "http://\u24dbocalhost:__PORT__/v1"],
    ["a non-ASCII label in the host", "http://\u00e9.localhost:__PORT__/v1"],
  ] as const)
    test(`${name}: TS connects, Rust sends nothing and prints the network error`, async () => {
      const [ts, rust] = await Promise.all([observe(tsBin, { template }), observe(rustBin, { template })]);
      expect({ status: ts.status, stdout: ts.stdout, requests: ts.requests, paths: ts.paths }).toEqual({ status: 0, stdout: "ok\n", requests: 1, paths: ["/v1/chat/completions"] });
      rustRefuses(rust);
    }, 120000);

  test("a data: URL: TS reads it and reports an empty reply, Rust prints the network error", async () => {
    const template = "data:,hello";
    const [ts, rust] = await Promise.all([observe(tsBin, { template }), observe(rustBin, { template })]);
    expect({ status: ts.status, stdout: ts.stdout, requests: ts.requests }).toEqual({ status: 1, stdout: "", requests: 0 });
    expect(ts.stderr).toContain("error: the model returned an empty reply 4 times");
    rustRefuses(rust);
  }, 120000);

  const hostText = async (bin: string, template: string) => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        seen.push(req.headers.host ?? "");
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      });
    });
    await new Promise<void>((done) => server.listen({ port: 0, host: "::", ipv6Only: false }, done));
    const port = String((server.address() as { port: number }).port);
    const root = mkdtempSync(join(tmpdir(), "mizero-v6-"));
    mkdirSync(join(root, "home", ".mizero"), { recursive: true });
    mkdirSync(join(root, "work"));
    writeFileSync(join(root, "home", ".mizero", "config.json"), JSON.stringify({ baseURL: template.replaceAll("__PORT__", port), apiKey: "sk-v6-probe", cacheControl: false }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("MIZERO_")));
    const status = await new Promise<number | null>((done) => {
      const child = spawn(bin, ["-p", "go"], { cwd: join(root, "work"), env: { ...env, HOME: join(root, "home") }, stdio: "ignore" });
      const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
      child.on("close", (code) => {
        clearTimeout(timer);
        done(code);
      });
    });
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(root, { recursive: true, force: true });
    return { status, hosts: seen.map((host) => host.replaceAll(port, "<port>")) };
  };

  for (const [name, template, tsHost, rustHost] of [
    ["a long-form IPv6 host", "http://[0:0:0:0:0:0:0:1]:__PORT__/v1", "[::1]:<port>", "[0:0:0:0:0:0:0:1]:<port>"],
    ["an upper-case v4-mapped IPv6 host", "http://[::FFFF:127.0.0.1]:__PORT__/v1", "[::ffff:7f00:1]:<port>", "[::FFFF:127.0.0.1]:<port>"],
  ] as const)
    test(`${name}: both connect and exit 0, the Host header text differs (TS canonical, Rust as typed)`, async () => {
      const [ts, rust] = await Promise.all([hostText(tsBin, template), hostText(rustBin, template)]);
      expect(ts).toEqual({ status: 0, hosts: [tsHost] });
      expect(rust).toEqual({ status: 0, hosts: [rustHost] });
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
