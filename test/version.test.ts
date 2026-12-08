import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("installed mizero --version prints the package version", () => {
  const bin = process.env.MIZERO_BIN;
  expect(bin, "MIZERO_BIN must point at the installed mizero binary").toBeTruthy();
  const expected = JSON.parse(readFileSync("package.json", "utf8")).version;
  const r = spawnSync(bin as string, ["--version"], { encoding: "utf8", timeout: 20000 });
  expect(r.error).toBeUndefined();
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe(expected);
});
