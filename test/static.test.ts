import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const skip = new Set(["node_modules", "dist", "coverage", ".git"]);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return skip.has(e.name) ? [] : sources(p);
    return /\.(ts|mts|mjs)$/.test(e.name) ? [p] : [];
  });
}

function commentTokens(text: string): number {
  const s = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  let n = 0;
  const open: boolean[] = [];
  for (let k = s.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = s.scan()) {
    if (k === ts.SyntaxKind.OpenBraceToken) open.push(false);
    else if (k === ts.SyntaxKind.CloseBraceToken && open.pop()) {
      k = s.reScanTemplateToken(false);
      if (k === ts.SyntaxKind.TemplateMiddle) open.push(true);
    } else if (k === ts.SyntaxKind.TemplateHead) open.push(true);
    else if (k === ts.SyntaxKind.SingleLineCommentTrivia || k === ts.SyntaxKind.MultiLineCommentTrivia) n++;
  }
  return n;
}

test("types: tsc --noEmit exits 0", () => {
  const r = spawnSync("node_modules/.bin/tsc", ["--noEmit"], { encoding: "utf8", timeout: 120000 });
  expect(r.error).toBeUndefined();
  expect(r.stdout + r.stderr).toBe("");
  expect(r.status).toBe(0);
});

test("comments: scanner finds comment trivia in a fixture", () => {
  expect(commentTokens("const a = 1;\n")).toBe(0);
  expect(commentTokens("#!/usr/bin/env node\nconst a = 1;\n")).toBe(0);
  expect(commentTokens("const a = 1; // x\n")).toBe(1);
  expect(commentTokens("/* x */\nconst a = 1;\n")).toBe(1);
  expect(commentTokens("const u = `${base}//x`;\n")).toBe(0);
  expect(commentTokens("const u = `${a}//${{ b: `${c}//y` }.b}//z`;\n")).toBe(0);
  expect(commentTokens("const u = `${base}//x`; // x\n")).toBe(1);
  expect(commentTokens("const u = `${base}//x`; /* x */\n")).toBe(1);
});

test("comments: comment tokens: 0 in every source file and bin/mizero", () => {
  const files = [...sources("."), "bin/mizero"];
  const total = files.reduce((n, f) => n + commentTokens(readFileSync(f, "utf8")), 0);
  console.log(`comment tokens: ${total}`);
  expect(total).toBe(0);
});

test("comments: no # comment line in test/pty_drive.py", () => {
  const lines = readFileSync("test/pty_drive.py", "utf8").split("\n");
  expect(lines.filter((l) => /^\s*#/.test(l) || l.includes(" #"))).toEqual([]);
});

test("deps:dependency key sets match verify.md", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(["marked", "picocolors", "string-width"]);
  expect(pkg.dependencies.marked).toBe("18.4.1");
  const allowed = new Set(["typescript", "tsup", "vitest", "@types/node"]);
  for (const k of Object.keys(pkg.devDependencies ?? {})) expect(allowed.has(k), k).toBe(true);
});

const markedUsers = (files: { path: string; text: string }[]) => files.filter((f) => /\b(?:from|import|require)\s*\(?\s*["']marked(?:\/[^"']*)?["']/.test(f.text)).map((f) => f.path);

test("deps: the import check flags marked in any file but src-ts/tui/markdown.ts", () => {
  const probe = 'import { Lexer } from "marked";\n';
  expect(markedUsers([{ path: "src-ts/tui/app.ts", text: probe }])).toEqual(["src-ts/tui/app.ts"]);
  expect(markedUsers([{ path: "src-ts/tui/app.ts", text: 'const m = await import("marked");\n' }])).toEqual(["src-ts/tui/app.ts"]);
  expect(markedUsers([{ path: "src-ts/tui/app.ts", text: 'import x from "marked/lib/marked.esm.js";\n' }])).toEqual(["src-ts/tui/app.ts"]);
  expect(markedUsers([{ path: "src-ts/tui/app.ts", text: 'import pc from "picocolors";\n' }])).toEqual([]);
});

test("deps: marked is imported only in src-ts/tui/markdown.ts", () => {
  const files = sources("src-ts").map((path) => ({ path, text: readFileSync(path, "utf8") }));
  expect(markedUsers(files).filter((f) => f !== join("src-ts", "tui", "markdown.ts"))).toEqual([]);
});

test("deps: marked is installed with no dependencies of its own", () => {
  const file = join("node_modules", "marked", "package.json");
  expect(existsSync(file)).toBe(true);
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  expect(pkg.name).toBe("marked");
  expect(pkg.dependencies).toBeUndefined();
});

const glyphs = ["●", "❯", "◦", "─", "│", "┌", "┬", "┐", "├", "┼", "┤", "└", "┴", "┘"];

test("V1: each assistant, prompt, bullet and box-drawing glyph occurs as a literal in exactly one file in src-ts/, renderer.ts", () => {
  const files = sources("src-ts").map((path) => ({ path, text: readFileSync(path, "utf8") }));
  for (const g of glyphs) expect(files.filter((f) => f.text.includes(g)).map((f) => f.path), g).toEqual([join("src-ts", "tui", "renderer.ts")]);
});

test("V1: no '● ' or '│ ' string literal in app.ts or markdown.ts", () => {
  for (const f of ["app.ts", "markdown.ts"]) {
    const text = readFileSync(join("src-ts", "tui", f), "utf8");
    expect(/["'`]● /.test(text), `${f} holds "● "`).toBe(false);
    expect(/["'`]│ /.test(text), `${f} holds "│ "`).toBe(false);
  }
});
