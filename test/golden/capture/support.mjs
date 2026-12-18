import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeGolden(name, data) {
  const out = process.env.GOLDEN_OUT;
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${name}.json`), JSON.stringify(data, null, 2) + "\n");
}

export const hex = (bytes) => Buffer.from(bytes).toString("hex");
