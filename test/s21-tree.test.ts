import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
const tracked = git("ls-files").split("\n").filter(Boolean);
const trackedTests = tracked.filter((path) => path.startsWith("test/") && /\.(?:ts|mts|mjs|js)$/.test(path));
const packageJson = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const lockfile = JSON.parse(readFileSync(join(repo, "package-lock.json"), "utf8"));

const removedTestFiles = [
  "static",
  "bash-basic",
  "bash-kill",
  "chat-completions",
  "config",
  "markdown",
  "renderer",
  "retry",
  "s13-wrap",
  "sse",
  "terminal",
].map((name) => `test/${name}.test.ts`);

const inProcessCases = ["gen-frames: 200 seeded", "gen-split: 200 seeded", "renderer repro A", "renderer repro B"];
const mixedFiles: [string, number][] = [
  ["test/generated.test.ts", 5],
  ["test/s10-split.test.ts", 4],
  ["test/s11-resume.test.ts", 6],
  ["test/s11-strip.test.ts", 10],
];
const caseNames = (source: string) => [...source.matchAll(/^test\("((?:[^"\\]|\\.)*)"/gm)].map((match) => match[1]!);

describe("the tree", () => {
  test("git ls-files lists no path under src-ts, dist or bin", () => {
    expect(tracked.filter((path) => /^(?:src-ts|dist|bin)\//.test(path))).toEqual([]);
  });

  test("git ls-files lists no tsup config and no tsconfig", () => {
    expect(tracked.filter((path) => ["tsup.config.ts", "tsconfig.json"].includes(path))).toEqual([]);
  });

  test("the working tree has no src-ts folder, no dist folder, no bin folder, no tsup config and no tsconfig", () => {
    const present = [["src", "ts"].join("-"), "dist", "bin", "tsup.config.ts", "tsconfig.json"].filter((name) => existsSync(join(repo, name)));
    expect(present).toEqual([]);
  });

  test("the 10 source-only test files and static.test.ts are not tracked", () => {
    expect(tracked.filter((path) => removedTestFiles.includes(path))).toEqual([]);
  });

  test("no test file imports the moved source", () => {
    const moved = /^(?:\s*(?:import|export)\b[^\n]*?\bfrom\s*|[^\n"'`]*?\bawait\s+import\(\s*|[^\n"'`]*?\brequire\(\s*)["']\.\.\/src(?:-ts)?["'/]/m;
    expect(trackedTests.filter((path) => moved.test(readFileSync(join(repo, path), "utf8")))).toEqual([]);
  });

  test("no test file reads a path that starts at the old source folder", () => {
    const reads = /["'`]src-ts(?:["'`/])/;
    expect(trackedTests.filter((path) => reads.test(readFileSync(join(repo, path), "utf8")))).toEqual([]);
  });

  test("after the deletion the Rust verify run excludes no test file", () => {
    const listed = execFileSync(process.execPath, ["test/verify.mjs", "--list"], {
      cwd: repo,
      encoding: "utf8",
      env: process.env,
    })
      .split("\n")
      .filter(Boolean)
      .map((path) => resolve(path))
      .sort();
    const all = readdirSync(join(repo, "test"))
      .filter((name) => name.endsWith(".test.ts"))
      .map((name) => join(repo, "test", name))
      .sort();
    expect(listed).toEqual(all);
  });
});

describe("the Rust layout", () => {
  test(".gitignore lists target", () => {
    expect(readFileSync(join(repo, ".gitignore"), "utf8").split("\n").map((line) => line.trim())).toContain("target");
  });

  test(".gitignore lists .ril/", () => {
    expect(readFileSync(join(repo, ".gitignore"), "utf8").split("\n").map((line) => line.trim())).toContain(".ril/");
  });

  test("the count floor file is tracked as test/count-floor.txt with a checks line", () => {
    expect(tracked).toContain("test/count-floor.txt");
    expect(readFileSync(join(repo, "test", "count-floor.txt"), "utf8")).toMatch(/^checks: \d+ \+ \d+$/m);
  });

  test("verify.mjs reads the floor from test/count-floor.txt and nothing under .ril", () => {
    const source = readFileSync(join(repo, "test", "verify.mjs"), "utf8");
    expect(source).toContain("count-floor.txt");
    expect(source).not.toContain(".ril");
  });

  test("git ls-files shows Rust sources under src, Cargo.toml and Cargo.lock", () => {
    expect(tracked.filter((path) => /^src\/.+\.rs$/.test(path)).length).toBeGreaterThan(0);
    expect(tracked).toContain("Cargo.toml");
    expect(tracked).toContain("Cargo.lock");
  });

  test("git ls-files shows no .ts or .mts file outside test/ except vitest.config.ts", () => {
    expect(tracked.filter((path) => /\.m?ts$/.test(path) && !path.startsWith("test/") && path !== "vitest.config.ts")).toEqual([]);
  });

  test("PLAN.md's Language row says Rust and not TypeScript", () => {
    const row = /^\| Language \|[^\n]*$/m.exec(readFileSync(join(repo, "PLAN.md"), "utf8"))?.[0];
    expect(row).toBeDefined();
    expect(row).toMatch(/\bRust\b/);
    expect(row).not.toMatch(/TypeScript|Node/);
  });
});

describe("package.json and the lockfile", () => {
  test("package.json has no bin and no files", () => {
    expect(Object.keys(packageJson).filter((key) => ["bin", "files"].includes(key))).toEqual([]);
  });

  test("package.json has no build, link or unlink script", () => {
    expect(Object.keys(packageJson.scripts ?? {}).filter((name) => ["build", "link", "unlink"].includes(name))).toEqual([]);
  });

  test("package.json has no dependencies", () => {
    expect(Object.keys(packageJson.dependencies ?? {})).toEqual([]);
  });

  test("devDependencies are a subset of vitest, @types/node, string-width and typescript", () => {
    const allowed = ["vitest", "@types/node", "string-width", "typescript"];
    expect(Object.keys(packageJson.devDependencies ?? {}).filter((name) => !allowed.includes(name))).toEqual([]);
  });

  test("package.json lists string-width, which the pty emulator needs", () => {
    expect(Object.keys(packageJson.devDependencies ?? {})).toContain("string-width");
  });

  test("marked, picocolors and tsup are in no section of package.json", () => {
    const sections = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
    const named = sections.flatMap((section) => Object.keys(packageJson[section] ?? {}));
    expect(named.filter((name) => ["marked", "picocolors", "tsup"].includes(name))).toEqual([]);
  });

  test("the lockfile's root package lists no dependencies and the same devDependencies keys as package.json", () => {
    const root = lockfile.packages[""];
    expect(Object.keys(root.dependencies ?? {})).toEqual([]);
    expect(Object.keys(root.devDependencies ?? {}).sort()).toEqual(Object.keys(packageJson.devDependencies ?? {}).sort());
  });

  test("the lockfile holds no marked and no tsup package", () => {
    const present = Object.keys(lockfile.packages).filter((path) => /(?:^|\/)node_modules\/(?:marked|tsup)$/.test(path));
    expect(present).toEqual([]);
  });

  test("the lockfile holds picocolors only as vite's postcss needs it, never as a project dependency", () => {
    const requiring = Object.entries<{ dependencies?: Record<string, string> }>(lockfile.packages)
      .filter(([path, entry]) => path !== "" && entry.dependencies && "picocolors" in entry.dependencies)
      .map(([path]) => path);
    expect(requiring.every((path) => /node_modules\/postcss$/.test(path))).toBe(true);
  });
});

describe("the four mixed files keep their binary-driven cases", () => {
  for (const [path, count] of mixedFiles) {
    const atBaseline = caseNames(git("show", `eb77c45:${path}`)).filter((name) => !inProcessCases.some((prefix) => name.startsWith(prefix)));

    test(`${path} held ${count} binary-driven cases at eb77c45`, () => {
      expect(atBaseline).toHaveLength(count);
    });

    test(`${path} still has every one of them, by name`, () => {
      const now = caseNames(readFileSync(join(repo, path), "utf8"));
      expect(atBaseline.filter((name) => !now.includes(name))).toEqual([]);
      expect(now).toHaveLength(count);
    });
  }
});
