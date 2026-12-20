import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, test } from "vitest";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const scripts: Record<string, string> = JSON.parse(read("package.json")).scripts;
const sevenChecks = ["deps", "imports", "glyphs", "comments", "fmt", "lint", "env-names"];

describe("the verify script", () => {
  test("package.json has a verify script that builds with cargo build --release", () => {
    expect(scripts.verify).toContain("cargo build --release");
  });

  test("the verify script does not run the removed build", () => {
    expect(scripts.verify).not.toMatch(/npm run build|tsup/);
  });

  test("the verify:rust script is gone", () => {
    expect(Object.keys(scripts)).not.toContain("verify:rust");
  });

  test("package.json has no build, link or unlink script", () => {
    expect(Object.keys(scripts).filter((name) => ["build", "link", "unlink"].includes(name))).toEqual([]);
  });
});

describe("the suite setup", () => {
  const install = read("test/install.ts");

  test("test/install.ts points MIZERO_BIN at target/release/mizero", () => {
    expect(install).toMatch(/MIZERO_BIN/);
    expect(install).toMatch(/["']target["']\s*,\s*["']release["']\s*,\s*["']mizero["']/);
  });

  test("test/install.ts no longer runs npm pack or npm install -g", () => {
    expect(install).not.toMatch(/\bnpm\b/);
    expect(install).not.toMatch(/["'](?:pack|install|-g)["']/);
  });

  test("test/install.ts does not branch on MIZERO_IMPL", () => {
    expect(install).not.toContain("MIZERO_IMPL");
  });
});

describe("the static checks", () => {
  const files = readdirSync(join(repo, "test")).filter((name) => /^static.*\.test\.ts$/.test(name));

  test("static-rust.test.ts is the only static test file", () => {
    expect(files).toEqual(["static-rust.test.ts"]);
  });

  test("static-rust.test.ts holds the seven checks", () => {
    const text = read("test/static-rust.test.ts");
    const start = text.indexOf('describe("the seven static checks');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = text.slice(start, text.indexOf("\ndescribe(", start + 1));
    expect([...block.matchAll(/^ {2}test\("([^"]+)"/gm)].map((match) => match[1])).toEqual(sevenChecks);
  });

  test("the layout check is s21-tree and static-rust has none", () => {
    expect(existsSync(join(repo, "test", "s21-tree.test.ts"))).toBe(true);
    expect(read("test/static-rust.test.ts")).not.toMatch(/checkLayout|test\("layout"/);
  });
});

describe("the one command with an empty file filter", () => {
  let result: { status: number | null; killed: boolean };
  let output = "";

  beforeAll(async () => {
    const env = { ...process.env, CARGO_BUILD_JOBS: "2", RUST_TEST_THREADS: "4" };
    for (const name of ["MIZERO_IMPL", "MIZERO_BIN", "MIZERO_TS_BIN", "MIZERO_RUST_BIN"]) delete env[name];
    result = await new Promise((done) => {
      const child = spawn("npm", ["run", "verify", "--", "test/no-such-file.test.ts"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.setEncoding("utf8").on("data", (d) => (output += d));
      child.stderr.setEncoding("utf8").on("data", (d) => (output += d));
      let killed = false;
      const timer = setTimeout(() => {
        killed = true;
        child.kill("SIGKILL");
        done({ status: null, killed });
      }, 1_400_000);
      child.on("close", (status) => {
        clearTimeout(timer);
        done({ status, killed });
      });
    });
  }, 1_500_000);

  test("it exits non-zero", () => {
    expect(result.killed, "the nested npm run verify was killed by the test's timer after 1400 s").toBe(false);
    expect(result.status).not.toBe(0);
  });

  test("its last line is the summary with zero vitest checks and the cargo test count", () => {
    const last = output.trimEnd().split("\n").filter((line) => /^checks: /.test(line)).pop();
    expect(last).toMatch(/^checks: 0 \+ [1-9]\d*$/);
  });

  test("the summary line is shown once", () => {
    expect(output.split("\n").filter((line) => /^checks: \d+ \+ \d+$/.test(line))).toHaveLength(1);
  });

  test("cargo build --release and cargo test ran", () => {
    expect(output).toMatch(/Finished `release` profile/);
    expect(output).toMatch(/test result: ok\. [1-9]\d* passed/);
  });
}, 1_500_000);
