import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function setup() {
  const t = mkdtempSync(join(tmpdir(), "mizero-install-"));
  const run = (args: string[]) => execFileSync("npm", args, { encoding: "utf8" }).trim();
  const tgz = run(["pack", "--silent", "--pack-destination", t]).split("\n").pop()!;
  run(["install", "-g", "--silent", "--prefix", join(t, "prefix"), join(t, tgz)]);
  process.env.MIZERO_BIN = join(t, "prefix", "bin", "mizero");
  return () => rmSync(t, { recursive: true, force: true });
}
