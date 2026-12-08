import { defineConfig } from "vitest/config";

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
  test: {
    globalSetup: ["test/install.ts"],
    reporters: ["default", checks],
  },
});
