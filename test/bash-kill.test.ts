import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { runBash } from "../src/tools/bash";

const once = async (i: number) => {
  const dir = mkdtempSync(join(tmpdir(), "bash-kill-"));
  mkdirSync(join(dir, "outputs"));
  const command = JSON.stringify({ command: `sleep 60.${i}`, description: "Wait", timeout_s: 1 });
  return runBash(command, { dir, turn: 1, call: 1, cwd: dir, timeoutS: 1, maxChars: 10000 });
};

test("a timed-out command's content is only '[killed after 1s timeout]', no shell kill notice, over 200 runs", async () => {
  const contents: string[] = [];
  for (let round = 0; round < 4; round++) contents.push(...(await Promise.all(Array.from({ length: 50 }, (_, i) => once(round * 50 + i)))).map((r) => r.content));
  expect(contents.filter((c) => c !== "[killed after 1s timeout]")).toEqual([]);
}, 60000);
