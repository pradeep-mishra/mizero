import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const rust = process.env.MIZERO_IMPL === "rust";
const env = { ...process.env };
env.MIZERO_REAL = args.includes("--real") ? "1" : "";
const rest = args.filter((a) => a !== "--real" && a !== "--list");

const movedSource = /^(?:\s*(?:import|export)\b[^\n]*?\bfrom\s*|[^\n"'`]*?\bawait\s+import\(\s*)["']\.\.\/src(?:-ts)?["'/]/m;
const rustTestFiles = () => {
  const dir = process.env.MIZERO_TEST_DIR || join(repo, "test");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".test.ts") && name !== "static.test.ts" && !movedSource.test(readFileSync(join(dir, name), "utf8")))
    .sort()
    .map((name) => join(dir, name));
};

if (args.includes("--list")) {
  if (rust) console.log(rustTestFiles().join("\n"));
  process.exit(0);
}

const run = (command, commandArgs, options) =>
  new Promise((done) => {
    const child = spawn(command, commandArgs, { ...options, stdio: ["inherit", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      process.stdout.write(chunk);
    });
    child.on("close", (status) => done({ status: status ?? 1, out }));
  });
const runCaptured = (command, commandArgs, options) =>
  new Promise((done) => {
    const child = spawn(command, commandArgs, { ...options, stdio: ["inherit", "pipe", "pipe"] });
    let out = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        out += chunk;
        process.stdout.write(chunk);
      });
    child.on("close", (status) => done({ status: status ?? 1, out }));
  });
const allowedClippyLine = /^(?:warning: unused dependency `unicode-(?:width|segmentation)`|warning: `mizero` \(manifest\) generated \d+ warnings?)$/;
const strayClippyLines = (out) => out.split("\n").filter((line) => /^(?:warning|error)\b/.test(line) && !allowedClippyLine.test(line));

const files = rust && !rest.some((a) => !a.startsWith("-")) ? rustTestFiles() : [];
const build = spawnSync("cargo", ["build", "--release"], { cwd: repo, stdio: "inherit" });
let failed = false;
if (build.status !== 0) {
  if (!rust) process.exit(build.status ?? 1);
  console.log("cargo build --release: failed");
  failed = true;
}
const rustBin = join(repo, "target", "release", "mizero");
env.MIZERO_RUST_BIN = rustBin;
if (rust) env.MIZERO_BIN = rustBin;

let cargoCount = 0;
if (rust) {
  const fmt = await runCaptured("cargo", ["fmt", "--check"], { cwd: repo, env });
  if (fmt.status !== 0 || fmt.out !== "") {
    console.log("cargo fmt --check: failed");
    failed = true;
  }
  const clippy = await runCaptured("cargo", ["clippy", "--all-targets", "--", "-D", "warnings"], { cwd: repo, env });
  const stray = strayClippyLines(clippy.out);
  if (clippy.status !== 0 || stray.length > 0) {
    console.log(`cargo clippy: failed (${stray.length} unlisted warning or error lines)`);
    failed = true;
  }
  const cargoTest = await run("cargo", ["test"], { cwd: repo, env });
  const results = [...cargoTest.out.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/g)];
  cargoCount = results.reduce((sum, m) => sum + Number(m[1]), 0);
  const ignored = results.reduce((sum, m) => sum + Number(m[3]), 0);
  if (cargoTest.status !== 0 || cargoCount === 0 || ignored > 0) {
    console.log(`cargo test: failed (exit ${cargoTest.status}, ${cargoCount} passed, ${ignored} ignored)`);
    failed = true;
  }
}

if (rust && !env.MIZERO_TS_BIN) {
  const goldenDir = env.GOLDEN_TS_DIR || join(tmpdir(), "mizero-golden-eb77c45");
  mkdirSync(goldenDir, { recursive: true });
  const golden = spawnSync("node", [join(repo, "test", "golden", "build-ts.mjs")], {
    cwd: repo,
    encoding: "utf8",
    env: { ...env, GOLDEN_TS_DIR: goldenDir },
  });
  if (golden.status === 0) env.MIZERO_TS_BIN = golden.stdout.trim().split("\n").pop();
  else {
    console.log(golden.status === 2 ? "golden: registry unreachable" : `golden: build-ts.mjs exited ${golden.status}: ${golden.stderr}`);
    failed = true;
  }
}

const speedOnlyInRust = rust || rest.some((a) => !a.startsWith("-")) ? [] : ["--exclude", "test/s15-speed.test.ts"];
const vitest = await run("vitest", ["run", ...rest, ...files, ...speedOnlyInRust], { env });
if (!rust) process.exit(vitest.status);

const vitestCount = Number(/^checks: (\d+)$/m.exec(vitest.out)?.[1] ?? 0);
if (vitest.status !== 0) failed = true;
if (!rest.some((a) => !a.startsWith("-"))) {
  const floorFile = join(repo, ".ril", "evidence", "check-baseline-rust.txt");
  const floor = /^checks: (\d+) \+ (\d+)$/m.exec(existsSync(floorFile) ? readFileSync(floorFile, "utf8") : "");
  if (!floor) {
    console.log("count floor: .ril/evidence/check-baseline-rust.txt missing or malformed");
    failed = true;
  } else if (vitestCount < Number(floor[1]) || cargoCount < Number(floor[2])) {
    console.log(`count floor: ${vitestCount} + ${cargoCount} is below ${floor[1]} + ${floor[2]}`);
    failed = true;
  }
}
console.log(`checks: ${vitestCount} + ${cargoCount}`);
process.exit(failed ? 1 : 0);
