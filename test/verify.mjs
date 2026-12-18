import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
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

const files = rust && !rest.some((a) => !a.startsWith("-")) ? rustTestFiles() : [];
const build = spawnSync("cargo", ["build", "--release"], { cwd: repo, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);
const rustBin = join(repo, "target", "release", "mizero");
env.MIZERO_RUST_BIN = rustBin;
if (rust) env.MIZERO_BIN = rustBin;
const r = spawnSync("vitest", ["run", ...rest, ...files], { stdio: "inherit", env });
process.exit(r.status ?? 1);
