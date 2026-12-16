import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createHarness } from "./harness";

const pieces = ["a\n", "b\n", "c\n", "d\n", "e\n"];

test.each([
  { name: "json", flag: "--json", reader: "head -n 1" },
  { name: "plain", flag: "", reader: "true" },
])("-p $name into a reader that quits early ends quietly with an end row", async ({ flag, reader }) => {
  const h = await createHarness([{ text: pieces, gapMs: 200, split: [70, 140, 210, 280, 350] }]);
  const started = Date.now();
  const r = await h.run(["-c", `"$0" -p go ${flag} | ${reader}`, process.env.MIZERO_BIN!], { bin: "bash", timeoutMs: 8000 });
  const seconds = (Date.now() - started) / 1000;
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root) : [];
  const rows = ids.length ? readFileSync(join(root, ids[0], "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  expect(r.stderr).not.toContain("Unhandled");
  expect(r.stderr).not.toMatch(/\n\s+at /);
  expect(r.stderr).not.toContain("EPIPE");
  expect(seconds).toBeLessThan(2);
  expect(rows.at(-1)?.type).toBe("end");
  await h.cleanup();
}, 20000);
