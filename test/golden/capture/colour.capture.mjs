import { createRequire } from "node:module";
import { join } from "node:path";
import { expect, test } from "vitest";
import { writeGolden } from "./support.mjs";

const states = {
  NO_COLOR: [undefined, "1", "", "0", "true"],
  FORCE_COLOR: [undefined, "0", "1", "2", "", "true", "false"],
  CI: [undefined, "1", "", "0", "true"],
  TERM: ["xterm-256color", "dumb", undefined],
};
const argLists = [[], ["--no-color"], ["--color"], ["--color", "--no-color"], ["-p", "x", "--no-color"], ["--colour"], ["--no-color=1"]];

test("capture colour", () => {
  const picocolors = join(process.env.GOLDEN_TREE, "node_modules", "picocolors", "picocolors.js");
  const require = createRequire(import.meta.url);
  const saved = { env: { ...process.env }, argv: process.argv, tty: process.stdout.isTTY };
  const decide = (env, args, tty) => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, env);
    process.argv = ["node", "mizero", ...args];
    Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true });
    for (const key of Object.keys(require.cache)) if (key.endsWith(join("picocolors", "picocolors.js"))) delete require.cache[key];
    return require(picocolors).isColorSupported;
  };
  const cases = [];
  try {
    for (const noColor of states.NO_COLOR)
      for (const forceColor of states.FORCE_COLOR)
        for (const ci of states.CI)
          for (const term of states.TERM)
            for (const args of argLists)
              for (const tty of [true, false]) {
                const env = {};
                for (const [key, value] of Object.entries({ NO_COLOR: noColor, FORCE_COLOR: forceColor, CI: ci, TERM: term })) if (value !== undefined) env[key] = value;
                cases.push({ env, args, tty, color: decide(env, args, tty) });
              }
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved.env);
    process.argv = saved.argv;
    Object.defineProperty(process.stdout, "isTTY", { value: saved.tty, configurable: true });
  }
  expect(cases.some((c) => c.color)).toBe(true);
  expect(cases.some((c) => !c.color)).toBe(true);
  expect(cases.filter((c) => c.env.FORCE_COLOR === "0" && !c.env.NO_COLOR && !c.args.includes("--no-color")).every((c) => c.color)).toBe(true);
  writeGolden("colour", { cases });
});
