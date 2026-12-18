import { join } from "node:path";
import { defineConfig } from "vitest/config";

const tree = process.env.GOLDEN_TREE;

export default defineConfig({
  root: tree,
  resolve: { alias: { "@ts": join(tree, "src") } },
  test: {
    include: ["golden-capture/*.capture.mjs"],
    fileParallelism: false,
    testTimeout: 120000,
    hookTimeout: 120000,
  },
});
