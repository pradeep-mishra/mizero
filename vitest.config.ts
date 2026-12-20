import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

const real = process.env.MIZERO_REAL === "1";

const checks = {
  onTestRunEnd(modules: readonly { children: { allTests(): Iterable<{ result(): { state: string } }> } }[]) {
    let passed = 0;
    let bad = 0;
    for (const m of modules)
      for (const t of m.children.allTests()) {
        const s = t.result().state;
        if (s === "passed") passed++;
        else bad++;
      }
    process.on("exit", () => {
      console.log(`checks: ${passed}`);
      if (bad > 0 || passed === 0) process.exitCode = 1;
    });
  },
};

export default defineConfig({
  resolve: { alias: [{ find: /^vitest$/, replacement: fileURLToPath(new URL("./test/vitest-scaled.ts", import.meta.url)) }] },
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/install.ts"],
    reporters: ["default", checks],
    exclude: real ? configDefaults.exclude : [...configDefaults.exclude, "test/s7-real.test.ts"],
    testTimeout: real ? 660_000 : 120_000,
    hookTimeout: 120_000,
    poolOptions: { forks: { minForks: 1, maxForks: 5 } },
  },
});
