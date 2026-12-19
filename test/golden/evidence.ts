import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function saveNormalised(task: string, name: string, side: "ts" | "rust", result: unknown) {
  const dir = join(repo, ".ril", "evidence", "S15", process.env.EVIDENCE_VERSION ?? "local", task, name.replace(/[^\w]+/g, "-").replace(/^-|-$/g, ""));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${side}.json`), `${JSON.stringify(result, null, 2)}\n`);
}
