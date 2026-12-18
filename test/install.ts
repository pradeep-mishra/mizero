import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function useRustBinary() {
  const bin = resolve(process.env.MIZERO_BIN || join(repo, "target", "release", "mizero"));
  if (!bin.startsWith(join(repo, "target") + sep)) throw new Error(`MIZERO_BIN must be a file under ${join(repo, "target")}: ${bin}`);
  if (!statSync(bin, { throwIfNoEntry: false })?.isFile()) throw new Error(`MIZERO_BIN is not a file: ${bin}`);
  const head = Buffer.alloc(2);
  const fd = openSync(bin, "r");
  readSync(fd, head, 0, 2, 0);
  closeSync(fd);
  if (head.toString() === "#!") throw new Error(`MIZERO_BIN is a script, not the Rust binary: ${bin}`);
  const version = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim();
  if (version !== "0.1.0") throw new Error(`MIZERO_BIN --version printed ${version}, expected 0.1.0`);
  process.env.MIZERO_BIN = bin;
  return () => {};
}

export default function setup() {
  if (process.env.MIZERO_IMPL === "rust") return useRustBinary();
  const t = mkdtempSync(join(tmpdir(), "mizero-install-"));
  const run = (args: string[]) => execFileSync("npm", args, { encoding: "utf8" }).trim();
  const tgz = run(["pack", "--silent", "--pack-destination", t]).split("\n").pop()!;
  run(["install", "-g", "--silent", "--prefix", join(t, "prefix"), join(t, tgz)]);
  process.env.MIZERO_BIN = join(t, "prefix", "bin", "mizero");
  return () => rmSync(t, { recursive: true, force: true });
}
