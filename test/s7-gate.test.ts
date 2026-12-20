import { spawn } from "node:child_process";
import { expect, test } from "vitest";

test("inherited MIZERO_REAL does not enable the real suite", async () => {
  const out = await new Promise<string>((done) => {
    const child = spawn("node", ["test/verify.mjs", "test/s7-real.test.ts", "--passWithNoTests"], {
      env: { ...process.env, MIZERO_REAL: "1", MIZERO_REAL_CONFIG: "/nonexistent", CARGO_BUILD_JOBS: "2", RUST_TEST_THREADS: "4" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (text += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (text += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 110_000);
    child.on("close", () => {
      clearTimeout(timer);
      done(text);
    });
  });
  expect(out).not.toContain("real config present");
  expect(out).not.toContain("real task");
}, 120_000);
