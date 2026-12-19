import { execFileSync } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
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
}

export default function setup() {
  useRustBinary();
}
