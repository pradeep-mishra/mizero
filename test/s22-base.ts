import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const COMMIT = "22f8391";
const repo = resolve(__dirname, "..");

export function buildBase() {
  const dir = mkdtempSync(join(tmpdir(), "mizero-s22-base-"));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  const fail = (why: string): never => {
    remove();
    throw new Error(`s22-base: cannot build ${COMMIT}: ${why}`);
  };
  const archive = spawnSync("sh", ["-c", `git -C '${repo}' archive ${COMMIT} | tar -x -C '${dir}'`], { encoding: "utf8" });
  if (archive.status !== 0) fail(`git archive failed: ${archive.stderr.trim().slice(-300)}`);
  const build = spawnSync("cargo", ["build", "--release", "--offline"], { cwd: dir, encoding: "utf8", env: { ...process.env, CARGO_TARGET_DIR: join(dir, "target") }, timeout: 540000 });
  const bin = join(dir, "target", "release", "mizero");
  if (build.status !== 0 || !existsSync(bin)) fail(`cargo build --release --offline failed: ${build.stderr.trim().split("\n").slice(-3).join(" | ")}`);
  return { bin, dir, remove };
}
