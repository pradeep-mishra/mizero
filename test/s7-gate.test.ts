import { spawn } from "node:child_process";
import { expect, test } from "vitest";

test("inherited MIZERO_REAL does not enable the real suite", async () => {
  const run = await new Promise<{ text: string; status: number | null; killed: boolean }>((done) => {
    const child = spawn("node", ["test/verify.mjs", "test/s7-real.test.ts", "--passWithNoTests"], {
      env: { ...process.env, MIZERO_REAL: "1", MIZERO_REAL_CONFIG: "/nonexistent", CARGO_BUILD_JOBS: "2", RUST_TEST_THREADS: "4" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (text += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (text += d));
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
      done({ text, status: null, killed });
    }, 460_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ text, status, killed });
    });
  });
  const out = run.text;
  expect(run.killed, "the nested verify was killed by the test's timer before it finished").toBe(false);
  expect(out, "the nested verify printed no checks: line, so it did not finish").toMatch(/^checks: /m);
  expect(out).not.toContain("real config present");
  expect(out).not.toContain("real task");
}, 120_000);
