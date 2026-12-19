import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { runBash } from "../src-ts/tools/bash";

const dirs: string[] = [];

const once = async (command: string) => {
  const dir = mkdtempSync(join(tmpdir(), "bash-kill-"));
  dirs.push(dir);
  mkdirSync(join(dir, "outputs"));
  const args = JSON.stringify({ command, description: "Wait", timeout_s: 1 });
  return (await runBash(args, { dir, turn: 1, call: 1, cwd: dir, timeoutS: 1, maxChars: 10000 })).content;
};

const stress = async (make: (i: number) => string) => {
  const contents: string[] = [];
  for (let round = 0; round < 4; round++) contents.push(...(await Promise.all(Array.from({ length: 50 }, (_, i) => once(make(round * 50 + i))))));
  return contents.filter((c) => c !== "[killed after 1s timeout]");
};

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}, 60000);

test("a timed-out command's content is only '[killed after 1s timeout]', no shell kill notice, over 200 runs", async () => {
  expect(await stress((i) => `sleep 60.${i}`)).toEqual([]);
}, 60000);

test("a timed-out command inside a nested shell leaves no shell kill notice either, over 200 runs", async () => {
  expect(await stress((i) => `(sleep 61.${i}; true)`)).toEqual([]);
}, 60000);
