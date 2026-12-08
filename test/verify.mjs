import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const env = { ...process.env };
env.MIZERO_REAL = args.includes("--real") ? "1" : "";
const rest = args.filter((a) => a !== "--real");
const r = spawnSync("vitest", ["run", ...rest], { stdio: "inherit", env });
process.exit(r.status ?? 1);
