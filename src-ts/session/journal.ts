import { appendFileSync } from "node:fs";
import { join } from "node:path";

export function journal(dir: string, type: string, fields: object = {}) {
  try {
    appendFileSync(join(dir, "journal.jsonl"), JSON.stringify({ t: new Date().toISOString(), type, ...fields }) + "\n");
  } catch {}
}
