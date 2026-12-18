import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [tree, out] = process.argv.slice(2).map((path) => resolve(path));
if (!tree || !out) {
  console.error("usage: node run.mjs <extracted tree> <output folder>");
  process.exit(1);
}
const vitest = join(tree, "node_modules", ".bin", "vitest");
if (!existsSync(vitest)) {
  console.error(`no vitest in ${tree}`);
  process.exit(1);
}

const workdir = join(tree, "golden-capture");
rmSync(workdir, { recursive: true, force: true });
mkdirSync(workdir);
for (const name of readdirSync(here).filter((file) => file.endsWith(".capture.mjs") || file === "support.mjs" || file === "vitest.config.mjs")) cpSync(join(here, name), join(workdir, name));
mkdirSync(out, { recursive: true });

const env = { ...process.env, GOLDEN_OUT: out, GOLDEN_TREE: tree };
for (const key of Object.keys(env)) if (key.startsWith("MIZERO_") || key === "NO_COLOR" || key === "FORCE_COLOR") delete env[key];
const result = spawnSync(vitest, ["run", "--config", join(workdir, "vitest.config.mjs")], { cwd: tree, stdio: "inherit", env });
rmSync(workdir, { recursive: true, force: true });
process.exit(result.status ?? 1);
