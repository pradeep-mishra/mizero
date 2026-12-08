import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

const blocked = "blocked: put your OpenRouter key in ~/.mizero/config.json (apiKey), then rerun npm run verify -- --real";

test("real config present", () => {
  const path = process.env.MIZERO_REAL_CONFIG || join(homedir(), ".mizero", "config.json");
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  if (!(size > 0)) throw new Error(blocked);
});
