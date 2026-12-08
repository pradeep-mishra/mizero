import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

test("inherited MIZERO_REAL does not enable the real suite", () => {
  const r = spawnSync("node", ["test/verify.mjs", "test/s7-real.test.ts", "--passWithNoTests"], {
    encoding: "utf8",
    env: { ...process.env, MIZERO_REAL: "1", MIZERO_REAL_CONFIG: "/nonexistent" },
  });
  const out = r.stdout + r.stderr;
  expect(out).not.toContain("real config present");
  expect(out).not.toContain("real task");
}, 120_000);
