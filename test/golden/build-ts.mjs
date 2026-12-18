import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const COMMIT = "eb77c45";

const ready = (dir) => existsSync(join(dir, "bin", "mizero")) && existsSync(join(dir, "dist", "cli.js")) && existsSync(join(dir, "node_modules", ".bin", "vitest"));

const given = process.env.GOLDEN_TS_DIR;
if (given && ready(given)) {
  console.log(join(given, "bin", "mizero"));
  process.exit(0);
}

const dir = given || mkdtempSync(join(tmpdir(), "mizero-golden-"));
const fail = (code, line) => {
  if (!given) rmSync(dir, { recursive: true, force: true });
  console.error(line);
  process.exit(code);
};

const archive = spawnSync("sh", ["-c", `git archive ${COMMIT} | tar -x -C "${dir}"`], { cwd: repo, encoding: "utf8" });
if (archive.status !== 0) fail(1, `golden: git archive ${COMMIT} failed: ${archive.stderr}`);

const install = spawnSync("npm", ["ci", "--loglevel=error"], { cwd: dir, encoding: "utf8" });
if (install.status !== 0) {
  const network = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|network|fetch failed|ENETUNREACH/i.test(install.stderr + install.stdout);
  fail(network ? 2 : 1, network ? "golden: registry unreachable" : `golden: npm ci failed: ${install.stderr}`);
}

const build = spawnSync("npm", ["run", "build", "--silent"], { cwd: dir, encoding: "utf8" });
if (build.status !== 0) fail(1, `golden: build failed: ${build.stderr}${build.stdout}`);

const version = execFileSync(join(dir, "bin", "mizero"), ["--version"], { encoding: "utf8" }).trim();
if (version !== "0.1.0") fail(1, `golden: built binary prints ${version}`);

console.log(join(dir, "bin", "mizero"));
