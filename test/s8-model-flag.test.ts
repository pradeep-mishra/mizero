import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "model-flag");
let h: Awaited<ReturnType<typeof createHarness>>;
let r: Awaited<ReturnType<typeof drive>>;

beforeAll(async () => {
  h = await createHarness([]);
  r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!, "--model"], cols: 100, rows: 30, steps: [], timeoutMs: 8000 });
}, 20000);

afterAll(async () => {
  await h?.cleanup(base);
});

test("interactive 'mizero --model' with no name prints 'error: --model needs a model name', exit 1, no request", () => {
  expect(screen(r.stdout, 100, 30).lines.filter((l) => l !== "")).toEqual(["error: --model needs a model name"]);
  expect(r.exit).toBe(1);
  expect(h.server.requests).toHaveLength(0);
});
