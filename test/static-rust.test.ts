import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, test, vi } from "vitest";
import setupInstall from "./install";

vi.setConfig({ testTimeout: 120_000 });

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SYS_IMPORTERS = ["src/tools/bash.rs", "src/tui/terminal.rs", "src/session/store.rs", "src/agent/prompt.rs", "src/headless.rs", "src/cli.rs", "src/main.rs"];
const ENTROPY_IMPORTERS = ["src/session/store.rs", "src/llm/retry.rs"];
const JSNUM_IMPORTERS = ["src/tools/bash.rs", "src/session/journal.rs", "src/agent/status.rs", "src/agent/turn_loop.rs", "src/agent/events.rs"];
const ESCAPE_HOMES = ["src/tui/terminal.rs", "src/tui/renderer.rs"];
const EXIT_HOMES = ["src/main.rs", "src/tui/app.rs", "src/headless.rs"];
const ENV_NAME_HOMES = ["src/tools/bash.rs", "src/agent/prompt.rs", "src/tui/look.rs"];
const FOUR_CRATES = ["serde_json", "ureq", "unicode-segmentation", "unicode-width"];
const ALLOWED_USES: Record<string, string[]> = {
  llm: ["llm", "entropy", "nodecompat"],
  tools: ["tools", "sys", "jsnum", "nodecompat"],
  session: ["session", "sys", "entropy", "jsnum", "llm", "nodecompat"],
  config: ["config", "llm", "nodecompat"],
  agent: ["agent", "llm", "session", "tools", "config", "jsnum", "sys", "nodecompat"],
  headless: ["headless", "agent", "session", "llm", "config", "sys", "nodecompat"],
  sys: ["sys"],
  entropy: ["entropy"],
  jsnum: ["jsnum"],
  nodecompat: ["nodecompat"],
};
const NODECOMPAT_USERS = ["config", "agent", "session", "tools", "llm", "tui", "headless"];
const GLYPH_POINTS = new Set<number>([0x25cf, 0x276f, 0x25e6, 0x2500, 0x2502, 0x280b, 0x2819, 0x2839, 0x2838, 0x283c, 0x2834, 0x2826, 0x2827, 0x2807, 0x280f]);
const GLYPH_TEXT = ["●", "❯", "◦", "─", "│", "⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ESC = String.raw`(?:\\x1[bB]|\\u\{0*1[bB]\})`;
const SGR = new RegExp(`${ESC}\\[[0-9;:]*m`);
const MOVE_ERASE_SYNC = new RegExp(`${ESC}\\[[?0-9;]*[A-HJKSTfhl]`);

type Lexed = { comments: number; code: string };

function lexRust(text: string): Lexed {
  let comments = 0;
  let code = "";
  const blank = (piece: string) => piece.replace(/[^\n]/g, " ");
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    if (rest.startsWith("//")) {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      code += blank(text.slice(i, stop));
      i = stop;
      comments++;
      continue;
    }
    if (rest.startsWith("/*")) {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text.startsWith("/*", j)) {
          depth++;
          j += 2;
        } else if (text.startsWith("*/", j)) {
          depth--;
          j += 2;
        } else j++;
      }
      code += blank(text.slice(i, j));
      i = j;
      comments++;
      continue;
    }
    const raw = /^(?:br|rb|r)(#*)"/.exec(rest);
    if (raw && !/[A-Za-z0-9_]/.test(text[i - 1] ?? "")) {
      const close = `"${raw[1]}`;
      const end = text.indexOf(close, i + raw[0].length);
      const stop = end < 0 ? text.length : end + close.length;
      code += blank(text.slice(i, stop));
      i = stop;
      continue;
    }
    if (rest.startsWith('"') || (rest.startsWith('b"') && !/[A-Za-z0-9_]/.test(text[i - 1] ?? ""))) {
      let j = i + (rest.startsWith("b") ? 2 : 1);
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      code += blank(text.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (rest.startsWith("'") || rest.startsWith("b'")) {
      const start = rest.startsWith("b") ? i + 1 : i;
      const after = text.slice(start + 1);
      const escaped = /^\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)'/u.exec(after);
      const plain = /^[^\\'\n]'/u.exec(after);
      const match = escaped ?? plain;
      if (match) {
        const stop = start + 1 + match[0].length;
        code += blank(text.slice(i, stop));
        i = stop;
        continue;
      }
    }
    code += text[i];
    i++;
  }
  return { comments, code };
}

function walkFiles(dir: string, keep: (file: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "target" ? [] : walkFiles(path, keep);
    return keep(path) ? [path] : [];
  });
}

const rustFiles = (root: string) => [...walkFiles(join(root, "src"), (f) => f.endsWith(".rs")), ...(existsSync(join(root, "build.rs")) ? [join(root, "build.rs")] : [])];
const rel = (root: string, file: string) => relative(root, file).split("\\").join("/");
const homeModule = (path: string) => (basename(path) === "tests.rs" ? `${dirname(path)}.rs` : path);
const folderOf = (path: string) => {
  const parts = (path.startsWith("src/") ? path.slice(4) : path).split("/");
  return parts.length === 1 ? parts[0]!.replace(/\.rs$/, "") : parts[0]!;
};

function cargoMetadata(root: string) {
  const r = spawnSync("cargo", ["metadata", "--no-deps", "--format-version", "1", "--manifest-path", join(root, "Cargo.toml")], { encoding: "utf8", maxBuffer: 1 << 26 });
  return { ok: r.status === 0, text: r.stdout, error: r.stderr };
}

function checkDeps(root: string): string[] {
  const out: string[] = [];
  if (!existsSync(join(root, "Cargo.lock"))) out.push("Cargo.lock is missing");
  const meta = cargoMetadata(root);
  if (!meta.ok) return [`cargo metadata failed: ${meta.error.trim()}`];
  const pkg = JSON.parse(meta.text).packages.find((p: { name: string }) => p.name === "mizero");
  if (!pkg) return ["no package named mizero"];
  const deps: { name: string; req: string; kind: string | null; uses_default_features: boolean }[] = pkg.dependencies;
  const names = deps.map((d) => d.name).sort();
  if (JSON.stringify(names) !== JSON.stringify([...FOUR_CRATES].sort())) out.push(`dependencies are ${names.join(", ")}, not exactly ${FOUR_CRATES.join(", ")}`);
  for (const d of deps) {
    if (d.kind !== null) out.push(`${d.name} is a ${d.kind}-dependency`);
    if (!d.req.startsWith("=")) out.push(`${d.name} requirement ${d.req} is not pinned with =`);
    if (d.name === "ureq" && d.uses_default_features) out.push("ureq uses default features");
  }
  const manifest = readFileSync(join(root, "Cargo.toml"), "utf8");
  if (/^\s*\[(dev-dependencies|build-dependencies)\]/m.test(manifest)) out.push("Cargo.toml has a dev- or build-dependencies table");
  return out;
}

function namesBesidesLookAndStd(code: string): boolean {
  const lookOnly = (piece: string) => /^(?:self::)?tui::look\b/.test(piece.trim());
  for (const m of code.matchAll(/\bcrate::\{([^}]*(?:\{[^}]*\}[^}]*)*)\}/g)) if (m[1]!.split(/,(?![^{]*\})/).some((piece) => piece.trim() && !lookOnly(piece))) return true;
  for (const m of code.matchAll(/\bcrate::(\w+)(?:::(\w+))?/g)) if (m[1] !== "tui" || (m[2] !== undefined && m[2] !== "look")) return true;
  for (const m of code.matchAll(/\bcrate::tui::\{([^}]*)\}/g)) if (m[1]!.split(",").some((piece) => piece.trim() && !/^look\b|^self$/.test(piece.trim()))) return true;
  for (const m of code.matchAll(/\bsuper::(\w+)/g)) if (m[1] !== "look") return true;
  return /\b(serde_json|ureq|unicode_width|unicode_segmentation)\b/.test(code);
}

function checkImports(root: string): string[] {
  const out: string[] = [];
  for (const file of rustFiles(root)) {
    const path = rel(root, file);
    const isTest = basename(path) === "tests.rs";
    const home = homeModule(path);
    const text = readFileSync(file, "utf8");
    const { code } = lexRust(text);
    const folder = folderOf(path);
    if (/\bureq\b/.test(code) && path !== "src/llm/providers/chat_completions.rs" && !path.startsWith("src/llm/providers/chat_completions/")) out.push(`${path}: names ureq`);
    if (/\b(unicode_width|unicode_segmentation)\b/.test(code) && !path.startsWith("src/tui/width")) out.push(`${path}: names a unicode crate outside tui/width`);
    if (/\b(unsafe|extern)\b/.test(code) && path !== "src/sys.rs") out.push(`${path}: unsafe or extern outside sys.rs`);
    if (/\basync\s+fn\b/.test(code) || /\b(tokio|anyhow|thiserror)\b/.test(code)) out.push(`${path}: async fn or a banned crate`);
    if (/\bprocess::exit\b/.test(code) && !EXIT_HOMES.includes(home)) out.push(`${path}: process::exit outside main.rs, tui/app.rs and headless.rs`);
    if (MOVE_ERASE_SYNC.test(text) && !ESCAPE_HOMES.includes(home)) out.push(`${path}: cursor, erase or sync escape outside terminal.rs and renderer.rs`);
    if (path === "src/nodecompat.rs" && /\b(serde_json|ureq|unicode_width|unicode_segmentation)\b/.test(code)) out.push(`${path}: nodecompat must use std only`);
    if (isTest) continue;
    if (path === "src/tui/scan.rs" && namesBesidesLookAndStd(code)) out.push(`${path}: names a module other than look and std`);
    if (!["src/tui/markdown.rs", "src/tui/scan.rs"].includes(path) && /\b(?:crate::tui|tui|super)::(?:scan\b|\{[^}]*\bscan\b)/.test(code)) out.push(`${path}: names scan outside markdown.rs`);
    if (!["src/tui/look.rs", "src/tui/scan.rs"].includes(path) && /\blook::paint\b|\bpaint\s*\(\s*Role\b/.test(code)) out.push(`${path}: calls paint outside scan.rs`);
    const used: { name: string; second?: string }[] = [];
    for (const m of code.matchAll(/\bcrate::(\w+)(?:::(\w+))?/g)) used.push({ name: m[1]!, second: m[2] });
    for (const m of code.matchAll(/\bcrate::\{([^}]*)\}/g)) for (const piece of m[1]!.split(",")) used.push({ name: piece.trim().split("::")[0]!, second: piece.trim().split("::")[1] });
    for (const { name, second } of used) {
      if (name === "tui" && folder !== "tui" && path !== "src/cli.rs") out.push(`${path}: names tui outside tui and cli.rs`);
      const allowed = ALLOWED_USES[folder];
      if (allowed && Object.keys(ALLOWED_USES).includes(name) && !allowed.includes(name)) out.push(`${path}: ${folder} may not use crate::${name}`);
      if (folder === "session" && name === "llm" && second !== "types") out.push(`${path}: session may use only llm::types`);
      if (folder === "agent" && name === "sys" && path !== "src/agent/prompt.rs") out.push(`${path}: only agent::prompt may use sys`);
      if (name === "sys" && !SYS_IMPORTERS.includes(path)) out.push(`${path}: names sys outside its importers`);
      if (name === "entropy" && !ENTROPY_IMPORTERS.includes(path)) out.push(`${path}: names entropy outside its importers`);
      if (name === "jsnum" && !JSNUM_IMPORTERS.includes(path) && folder !== "session") out.push(`${path}: names jsnum outside its importers`);
      if (name === "nodecompat" && !NODECOMPAT_USERS.includes(folder) && folder !== "nodecompat") out.push(`${path}: names nodecompat outside its importers`);
    }
  }
  return [...new Set(out)];
}

function codePoints(text: string): number[] {
  const points = [...text].map((c) => c.codePointAt(0)!);
  for (const m of text.matchAll(/\\u\{([0-9a-fA-F_]+)\}/g)) points.push(parseInt(m[1]!.replace(/_/g, ""), 16));
  return points;
}

function checkGlyphs(root: string): string[] {
  const out: string[] = [];
  for (const file of rustFiles(root)) {
    const path = rel(root, file);
    if (path === "src/tui/look.rs") continue;
    const text = readFileSync(file, "utf8");
    const literal = text;
    const hit = codePoints(literal).find((p) => GLYPH_POINTS.has(p) || (p >= 0x2500 && p <= 0x257f));
    if (hit !== undefined || GLYPH_TEXT.some((g) => literal.includes(g))) out.push(`${path}: a glyph outside look.rs`);
    if (SGR.test(literal)) out.push(`${path}: an SGR escape outside look.rs`);
  }
  return out;
}

type CommentReport = { rust: number; suite: number; python: string[] };

function suiteCommentTokens(text: string): number {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  const stack: ("brace" | "template")[] = [];
  const endsValue = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.Identifier,
    ts.SyntaxKind.NumericLiteral,
    ts.SyntaxKind.StringLiteral,
    ts.SyntaxKind.RegularExpressionLiteral,
    ts.SyntaxKind.NoSubstitutionTemplateLiteral,
    ts.SyntaxKind.TemplateTail,
    ts.SyntaxKind.CloseParenToken,
    ts.SyntaxKind.CloseBracketToken,
    ts.SyntaxKind.CloseBraceToken,
    ts.SyntaxKind.ThisKeyword,
    ts.SyntaxKind.TrueKeyword,
    ts.SyntaxKind.FalseKeyword,
    ts.SyntaxKind.NullKeyword,
    ts.SyntaxKind.SuperKeyword,
  ]);
  let count = 0;
  let previous: ts.SyntaxKind = ts.SyntaxKind.Unknown;
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    if (kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia) {
      count++;
      continue;
    }
    if (kind === ts.SyntaxKind.WhitespaceTrivia || kind === ts.SyntaxKind.NewLineTrivia) continue;
    if (kind === ts.SyntaxKind.OpenBraceToken) stack.push("brace");
    else if (kind === ts.SyntaxKind.TemplateHead) stack.push("template");
    else if (kind === ts.SyntaxKind.CloseBraceToken) {
      if (stack.pop() === "template") {
        kind = scanner.reScanTemplateToken(false);
        if (kind === ts.SyntaxKind.TemplateMiddle) stack.push("template");
      }
    } else if ((kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken) && !endsValue.has(previous)) kind = scanner.reScanSlashToken();
    previous = kind;
  }
  return count;
}

function checkComments(root: string): CommentReport {
  let rust = 0;
  for (const file of rustFiles(root)) rust += lexRust(readFileSync(file, "utf8")).comments;
  let suite = 0;
  const suiteFiles = [...walkFiles(join(root, "test"), (f) => /\.(ts|mts|mjs)$/.test(f)), ...(existsSync(join(root, "vitest.config.ts")) ? [join(root, "vitest.config.ts")] : [])];
  for (const file of suiteFiles) suite += suiteCommentTokens(readFileSync(file, "utf8"));
  const python: string[] = [];
  const py = join(root, "test", "pty_drive.py");
  if (existsSync(py))
    readFileSync(py, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/^\s*#/.test(line) || / #/.test(line)) python.push(`test/pty_drive.py:${i + 1}`);
      });
  return { rust, suite, python };
}

function runCargo(args: string[], env: NodeJS.ProcessEnv = process.env, timeoutMs = 540_000) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn("cargo", args, { env: { ...env, CARGO_BUILD_JOBS: "2" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      done({ status: null, stdout, stderr: stderr + String(e) });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr });
    });
  });
}

async function checkFmt(root: string): Promise<string[]> {
  const r = await runCargo(["fmt", "--check", "--manifest-path", join(root, "Cargo.toml")]);
  return r.status === 0 ? [] : [`cargo fmt --check exits ${r.status}: ${(r.stdout + r.stderr).slice(0, 400)}`];
}

async function checkLint(root: string): Promise<string[]> {
  const r = await runCargo(["clippy", "--all-targets", "--manifest-path", join(root, "Cargo.toml"), "--", "-D", "warnings"], { ...process.env, CARGO_TARGET_DIR: join(repo, "target", "static-rust-lint") });
  return r.status === 0 ? [] : [`cargo clippy exits ${r.status}: ${(r.stdout + r.stderr).slice(0, 3000)}`];
}

function checkEnvNames(root: string): string[] {
  const out: string[] = [];
  for (const file of rustFiles(root)) {
    const path = rel(root, file);
    if (ENV_NAME_HOMES.includes(homeModule(path))) continue;
    if (/NO_COLOR|FORCE_COLOR|\bTERM\b/.test(readFileSync(file, "utf8"))) out.push(`${path}: names NO_COLOR, FORCE_COLOR or TERM`);
  }
  return out;
}

const throwaways: string[] = [];

function copyTree(): string {
  const root = mkdtempSync(join(tmpdir(), "mizero-static-"));
  throwaways.push(root);
  for (const name of ["Cargo.toml", "Cargo.lock", "vitest.config.ts"]) if (existsSync(join(repo, name))) copyFileSync(join(repo, name), join(root, name));
  cpSync(join(repo, "src"), join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"));
  for (const file of walkFiles(join(repo, "test"), (f) => /\.(ts|mts|mjs|py|json)$/.test(f))) {
    const target = join(root, "test", relative(join(repo, "test"), file));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
  return root;
}

function planted(files: Record<string, string> = {}, edit?: (root: string) => void): string {
  const root = copyTree();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  edit?.(root);
  return root;
}

const append = (path: string, text: string) => (root: string) => writeFileSync(join(root, path), readFileSync(join(root, path), "utf8") + text);
const replaceIn = (path: string, from: string | RegExp, to: string) => (root: string) => writeFileSync(join(root, path), readFileSync(join(root, path), "utf8").replace(from, to));

afterAll(() => throwaways.forEach((dir) => rmSync(dir, { recursive: true, force: true })), 120_000);

const baseline = new Map<string, string[]>();
const baselineOf = (name: string, check: (root: string) => string[]) => {
  if (!baseline.has(name)) baseline.set(name, check(repo));
  return baseline.get(name)!;
};
const fresh = (name: string, check: (root: string) => string[], root: string) => check(root).filter((v) => !baselineOf(name, check).includes(v));
const freshAsync = async (name: string, check: (root: string) => Promise<string[]>, root: string) => {
  if (!baseline.has(name)) baseline.set(name, await check(repo));
  const known = baseline.get(name)!;
  return (await check(root)).filter((v) => !known.includes(v));
};

describe("the seven static checks on the tree as built", () => {
  test("deps", () => expect(checkDeps(repo)).toEqual([]));
  test("imports", () => expect(checkImports(repo)).toEqual([]));
  test("glyphs", () => expect(checkGlyphs(repo)).toEqual([]));
  test("comments", () => {
    const report = checkComments(repo);
    console.log(`comment tokens: ${report.rust + report.suite + report.python.length}`);
    expect(report).toEqual({ rust: 0, suite: 0, python: [] });
  });
  test("fmt", async () => expect(await checkFmt(repo)).toEqual([]));
  test("lint", async () => expect(await checkLint(repo)).toEqual([]), 600_000);
  test("env-names", () => expect(checkEnvNames(repo)).toEqual([]));
});

describe("deps fails on its planted violations", () => {
  test("a fifth crate", () => {
    const root = planted({}, replaceIn("Cargo.toml", "[dependencies]\n", '[dependencies]\nrand = "=0.8.5"\n'));
    expect(fresh("deps", checkDeps, root).join("\n")).toContain("not exactly");
  });
  test("an unpinned version", () => {
    const root = planted({}, replaceIn("Cargo.toml", /unicode-width = "=0\.2\.3"/, 'unicode-width = "0.2.3"'));
    expect(fresh("deps", checkDeps, root).join("\n")).toContain("unicode-width requirement ^0.2.3 is not pinned");
  });
  test("a dev-dependencies table", () => {
    const root = planted({}, append("Cargo.toml", '\n[dev-dependencies]\ntempfile = "=3.0.0"\n'));
    const found = fresh("deps", checkDeps, root).join("\n");
    expect(found).toMatch(/dev-dependencies|dev-dependency/);
  });
  test("a build-dependencies table", () => {
    const root = planted({}, append("Cargo.toml", '\n[build-dependencies]\ncc = "=1.0.0"\n'));
    expect(fresh("deps", checkDeps, root).join("\n")).toMatch(/build-dependenc/);
  });
  test("ureq with default features", () => {
    const root = planted({}, replaceIn("Cargo.toml", /default-features = false, /, ""));
    expect(fresh("deps", checkDeps, root).join("\n")).toContain("ureq uses default features");
  });
  test("a missing Cargo.lock", () => {
    const root = planted({}, (r) => rmSync(join(r, "Cargo.lock")));
    expect(fresh("deps", checkDeps, root).join("\n")).toContain("Cargo.lock is missing");
  });
});

describe("imports fails on its planted violations and leaves the allowed homes alone", () => {
  const cases: [string, Record<string, string>, string][] = [
    ["use ureq in another file", { "src/llm/planted.rs": "use ureq::Agent;\n" }, "src/llm/planted.rs: names ureq"],
    ["unsafe outside sys.rs", { "src/planted.rs": "fn f() { unsafe { } }\n" }, "src/planted.rs: unsafe or extern outside sys.rs"],
    ["extern outside sys.rs", { "src/planted.rs": 'unsafe extern "C" { fn getpid() -> i32; }\n' }, "src/planted.rs: unsafe or extern outside sys.rs"],
    ["use crate::tui inside agent", { "src/agent/planted.rs": "use crate::tui::app;\n" }, "src/agent/planted.rs: names tui outside tui and cli.rs"],
    ["a grouped crate::tui import outside tui", { "src/session/planted.rs": "use crate::{tui::app, llm::types};\n" }, "src/session/planted.rs: names tui outside tui and cli.rs"],
    ["use crate::session inside llm", { "src/llm/planted.rs": "use crate::session::store;\n" }, "src/llm/planted.rs: llm may not use crate::session"],
    ["session using more than llm::types", { "src/session/planted.rs": "use crate::llm::retry;\n" }, "src/session/planted.rs: session may use only llm::types"],
    ["sys named outside its seven importers", { "src/tui/planted.rs": "use crate::sys;\n" }, "src/tui/planted.rs: names sys outside its importers"],
    ["sys named in agent outside prompt", { "src/agent/planted.rs": "use crate::sys;\n" }, "src/agent/planted.rs: only agent::prompt may use sys"],
    ["entropy named outside its two importers", { "src/tui/planted.rs": "use crate::entropy;\n" }, "src/tui/planted.rs: names entropy outside its importers"],
    ["jsnum named outside its importers", { "src/tui/markdown.rs": "use crate::jsnum;\n" }, "src/tui/markdown.rs: names jsnum outside its importers"],
    ["nodecompat named outside its seven importer folders", { "src/cli.rs": "use crate::nodecompat::js_trim;\n" }, "src/cli.rs: names nodecompat outside its importers"],
    ["nodecompat using another module", { "src/nodecompat.rs": "use crate::sys;\n" }, "src/nodecompat.rs: nodecompat may not use crate::sys"],
    ["nodecompat using an outside crate", { "src/nodecompat.rs": "use serde_json::Value;\n" }, "src/nodecompat.rs: nodecompat must use std only"],
    ["async fn", { "src/planted.rs": "async fn planted() {}\n" }, "src/planted.rs: async fn or a banned crate"],
    ["a banned crate", { "src/planted.rs": "use anyhow::Result;\n" }, "src/planted.rs: async fn or a banned crate"],
    ["a cursor escape outside terminal and renderer", { "src/agent/planted.rs": 'const A: &str = "\\x1b[2J";\n' }, "src/agent/planted.rs: cursor, erase or sync escape"],
    ["a sync escape written as a unicode escape", { "src/tools/planted.rs": 'const A: &str = "\\u{1b}[?2026h";\n' }, "src/tools/planted.rs: cursor, erase or sync escape"],
    ["process::exit outside main and the app", { "src/agent/planted.rs": "fn f() { std::process::exit(1); }\n" }, "src/agent/planted.rs: process::exit outside"],
    ["unicode_width outside tui/width", { "src/tui/planted.rs": "use unicode_width::UnicodeWidthStr;\n" }, "src/tui/planted.rs: names a unicode crate outside tui/width"],
    ["scan.rs naming renderer", { "src/tui/scan.rs": "use crate::tui::renderer;\n" }, "src/tui/scan.rs: names a module other than look and std"],
    ["scan.rs naming renderer in a group", { "src/tui/scan.rs": "use crate::tui::{look, renderer};\n" }, "src/tui/scan.rs: names a module other than look and std"],
    ["scan.rs naming a top-level module", { "src/tui/scan.rs": "use crate::nodecompat::js_trim;\n" }, "src/tui/scan.rs: names a module other than look and std"],
    ["scan.rs naming a sibling through super", { "src/tui/scan.rs": "use super::width::text_width;\n" }, "src/tui/scan.rs: names a module other than look and std"],
    ["scan.rs naming an outside crate", { "src/tui/scan.rs": "use serde_json::Value;\n" }, "src/tui/scan.rs: names a module other than look and std"],
    ["scan imported in app.rs", { "src/tui/app.rs": "use crate::tui::scan::Scan;\n" }, "src/tui/app.rs: names scan outside markdown.rs"],
    ["scan imported through super", { "src/tui/renderer.rs": "use super::scan::Scan;\n" }, "src/tui/renderer.rs: names scan outside markdown.rs"],
    ["scan imported in a group", { "src/tui/inline.rs": "use crate::tui::{look, scan};\n" }, "src/tui/inline.rs: names scan outside markdown.rs"],
    ["scan imported outside tui", { "src/cli.rs": "use crate::tui::scan::Scan;\n" }, "src/cli.rs: names scan outside markdown.rs"],
    ["paint called from markdown.rs", { "src/tui/markdown.rs": "fn f() -> String { crate::tui::look::paint(Role::Str, \"x\") }\n" }, "src/tui/markdown.rs: calls paint outside scan.rs"],
    ["paint called from app.rs", { "src/tui/app.rs": "fn f() -> String { paint(Role::Str, \"x\") }\n" }, "src/tui/app.rs: calls paint outside scan.rs"],
    ["paint called from renderer.rs through look", { "src/tui/renderer.rs": "fn f() -> String { look::paint(Role::Hunk, \"x\") }\n" }, "src/tui/renderer.rs: calls paint outside scan.rs"],
  ];
  test.each(cases)("%s", (_name, files, message) => {
    const root = planted(files);
    expect(fresh("imports", checkImports, root).join("\n")).toContain(message);
  });

  test("the allowed homes are not flagged", () => {
    const root = planted({
      "src/tui/terminal.rs": 'const A: &str = "\\x1b[2J\\x1b[>4;1m"; use crate::sys;\n',
      "src/tui/renderer.rs": 'const A: &str = "\\x1b[?2026h";\n',
      "src/main.rs": "fn main() { std::process::exit(0); }\nuse crate::sys;\n",
      "src/tui/app.rs": "use crate::agent::status;\nfn f() { std::process::exit(1); }\n",
      "src/llm/providers/chat_completions.rs": "use ureq::Agent;\n",
      "src/tui/width.rs": "use unicode_width::UnicodeWidthStr;\nuse unicode_segmentation::UnicodeSegmentation;\n",
      "src/sys.rs": 'unsafe extern "C" { fn getpid() -> i32; }\n',
      "src/cli.rs": "use crate::tui::app;\nuse crate::sys;\n",
      "src/llm/retry.rs": "use crate::entropy;\n",
      "src/agent/status.rs": "use crate::jsnum;\n",
      "src/session/store.rs": "use crate::jsnum::js_number;\n",
      "src/nodecompat.rs": "use std::path::Path;\n",
      "src/config.rs": "use crate::nodecompat::normalize_path;\n",
      "src/agent/planted_ok.rs": "use crate::nodecompat::js_trim;\n",
      "src/tui/planted_ok.rs": "use crate::nodecompat::js_trim;\n",
      "src/headless.rs": "use crate::nodecompat::js_trim;\n",
      "src/session/planted_ok.rs": "use crate::llm::types::Message;\n",
      "src/tui/scan.rs": "use crate::tui::look::{self, Role};\nuse std::fmt::Write;\nfn f() -> String { look::paint(Role::Str, \"x\") }\n",
      "src/tui/markdown.rs": "use crate::tui::scan::Scan;\nuse super::look;\n",
      "src/tui/look.rs": "pub fn paint(role: Role, text: &str) -> String { text.to_string() }\n",
    });
    expect(fresh("imports", checkImports, root)).toEqual([]);
  });

  test("a scan.rs that names only look through a grouped crate path and super is not flagged", () => {
    const root = planted({ "src/tui/scan.rs": "use crate::{tui::look};\nuse super::look::Role;\n" });
    expect(fresh("imports", checkImports, root)).toEqual([]);
  });

  test("a test file beside scan is judged as a test and may name what it needs", () => {
    const root = planted({ "src/tui/scan/tests.rs": "use super::*;\nuse crate::tui::look;\nuse crate::tui::renderer;\nfn f() { look::paint(Role::Str, \"x\"); }\n" });
    expect(fresh("imports", checkImports, root)).toEqual([]);
  });

  test("a test file beside its module is judged as that module", () => {
    const root = planted({ "src/tools/bash/tests.rs": 'use crate::sys::signal_name;\nconst X: &str = "TERM";\n', "src/jsnum/tests.rs": "use super::*;\n" });
    expect(fresh("imports", checkImports, root)).toEqual([]);
    expect(fresh("env-names", checkEnvNames, root)).toEqual([]);
  });

  test("strings and comments do not count as code", () => {
    const root = planted({ "src/tui/planted.rs": 'fn f() -> &\'static str { "use ureq; unsafe async fn crate::sys" }\nconst R: &str = r#"crate::tui process::exit"#;\n' });
    expect(fresh("imports", checkImports, root)).toEqual([]);
  });
});

describe("glyphs fails on its planted violations", () => {
  const cases: [string, string][] = [
    ["a bullet glyph", 'const A: &str = "●";\n'],
    ["a bullet written as a unicode escape", 'const A: &str = "\\u{25cf}";\n'],
    ["a bullet written as an upper-case unicode escape", 'const A: &str = "\\u{25CF}";\n'],
    ["the prompt chevron", 'const A: &str = "❯";\n'],
    ["a box-drawing line", 'const A: &str = "─";\n'],
    ["a box-drawing bar escape", 'const A: &str = "\\u{2502}";\n'],
    ["a spinner frame", 'const A: &str = "⠋";\n'],
    ["a spinner frame escape", 'const A: &str = "\\u{280b}";\n'],
    ["a bold escape", 'const A: &str = "\\x1b[1m";\n'],
    ["a colour escape in unicode form", 'const A: &str = "\\u{1b}[38;5;63m";\n'],
    ["a reset escape", 'const A: &str = "\\x1b[0m";\n'],
  ];
  test.each(cases)("%s", (_name, text) => {
    const root = planted({ "src/agent/planted.rs": text });
    expect(fresh("glyphs", checkGlyphs, root).join("\n")).toContain("src/agent/planted.rs");
  });

  test("an SGR literal planted in scan.rs is flagged", () => {
    const root = planted({ "src/tui/scan.rs": 'const A: &str = "\\x1b[32m";\n' });
    expect(fresh("glyphs", checkGlyphs, root).join("\n")).toContain("src/tui/scan.rs: an SGR escape outside look.rs");
  });

  test("a glyph planted in scan.rs is flagged", () => {
    const root = planted({ "src/tui/scan.rs": 'const A: &str = "\u2502";\n' });
    expect(fresh("glyphs", checkGlyphs, root).join("\n")).toContain("src/tui/scan.rs: a glyph outside look.rs");
  });

  test("look.rs may hold them all and the modifyOtherKeys codes in terminal.rs are not flagged", () => {
    const root = planted({
      "src/tui/look.rs": 'const A: &str = "●❯─│⠋ \\x1b[1m \\u{25cf}";\n',
      "src/tui/terminal.rs": 'const ON: &str = "\\x1b[>4;1m"; const OFF: &str = "\\x1b[>4;0m";\n',
    });
    expect(fresh("glyphs", checkGlyphs, root)).toEqual([]);
  });
});

describe("comments counts comment tokens by a Rust lexer and the TS scanner", () => {
  const delta = (files: Record<string, string>, edit?: (root: string) => void) => {
    const root = copyTree();
    const before = checkComments(root);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    edit?.(root);
    const after = checkComments(root);
    return { rust: after.rust - before.rust, suite: after.suite - before.suite, python: after.python.length - before.python.length };
  };
  const tokens = (text: string) => delta({ "src/planted.rs": text }).rust;

  test("a line comment, a block comment and a doc comment each count 1", () => {
    expect(tokens("fn a() {} // x\n")).toBe(1);
    expect(tokens("fn a() {} /* x */\n")).toBe(1);
    expect(tokens("/// doc\nfn a() {}\n")).toBe(1);
    expect(tokens("//! inner\nfn a() {}\n")).toBe(1);
    expect(tokens("/** doc */\nfn a() {}\n")).toBe(1);
    expect(tokens("/* a /* nested */ b */\nfn a() {}\n")).toBe(1);
    expect(tokens("// one\n// two\nfn a() {}\n")).toBe(2);
  });

  test("a // inside a string, a raw string, a byte string or a char literal counts 0", () => {
    expect(tokens('const A: &str = "// not";\n')).toBe(0);
    expect(tokens('const A: &str = "a \\" // still a string";\n')).toBe(0);
    expect(tokens('const A: &str = r#"// raw "quoted" /* too */"#;\n')).toBe(0);
    expect(tokens('const A: &[u8] = b"// bytes";\n')).toBe(0);
    expect(tokens("const A: char = '/';\nconst B: char = '\\'';\nconst C: char = '\"';\n")).toBe(0);
    expect(tokens("fn f<'a>(x: &'a str) -> &'a str { x }\n")).toBe(0);
    expect(tokens('const A: &str = "/*";\nconst B: &str = "*/";\n')).toBe(0);
  });

  test("a lifetime does not hide a real comment after it", () => {
    expect(tokens("fn f<'a>(x: &'a str) -> &'a str { x } // why\n")).toBe(1);
  });

  test("a build.rs counts too", () => {
    expect(delta({ "build.rs": "fn main() {} // x\n" }).rust).toBe(1);
  });

  test("the suite's own files are scanned with the TypeScript scanner", () => {
    const cases: [string, string, number][] = [
      ["test/planted.ts", "export const a = 1; // x\n", 1],
      ["test/planted.ts", "/* x */ export const a = 1;\n", 1],
      ["test/planted.mjs", "export const a = 1; // x\n", 1],
      ["test/planted.ts", 'export const a = "// in a string";\n', 0],
      ["test/planted.ts", "export const a = `http://x ${1} //y`;\n", 0],
      ["test/planted.ts", "export const a = /\\/\\//.test(`${1}`);\n", 0],
      ["test/planted.ts", "export const a = x / 2; // d\n", 1],
    ];
    for (const [path, text, count] of cases) expect(delta({ [path]: text }).suite, text).toBe(count);
    expect(delta({}, replaceIn("vitest.config.ts", /^/, "// x\n")).suite).toBe(1);
  });

  test("a comment line in pty_drive.py is found, and so is one after code", () => {
    expect(delta({}, append("test/pty_drive.py", "\n    # note\n")).python).toBe(1);
    expect(delta({}, append("test/pty_drive.py", "\nx = 1 # note\n")).python).toBe(1);
    expect(delta({}, append("test/pty_drive.py", '\nx = "a#b"\n')).python).toBe(0);
  });
});

describe("fmt and lint fail on their planted violations", () => {
  test("fmt: an unformatted file", async () => {
    const root = planted({}, append("src/main.rs", "\nfn   planted_unformatted ( )  { }\n"));
    expect((await freshAsync("fmt", checkFmt, root)).join("\n")).toContain("cargo fmt --check exits 1");
  });

  test("lint: a clippy warning", async () => {
    const root = planted({}, append("src/main.rs", "\n#[allow(dead_code)]\nfn planted_lint() -> bool {\n    let v: Vec<u8> = Vec::new();\n    v.len() == 0\n}\n"));
    expect((await freshAsync("lint", checkLint, root)).join("\n")).toContain("len_zero");
  }, 600_000);
});

describe("env-names fails on its planted violations", () => {
  test.each([
    ["NO_COLOR in app.rs", "src/tui/app.rs", 'const A: &str = "NO_COLOR";\n'],
    ["FORCE_COLOR in the agent", "src/agent/planted.rs", 'const A: &str = "FORCE_COLOR";\n'],
    ["TERM in config.rs", "src/config.rs", 'fn t() -> &\'static str { "TERM" }\n'],
  ])("%s", (_name, path, text) => {
    const root = planted({ [path]: text });
    expect(fresh("env-names", checkEnvNames, root).join("\n")).toContain(`${path}: names NO_COLOR, FORCE_COLOR or TERM`);
  });

  test("bash, prompt and look may name them, and SIGTERM is not TERM", () => {
    const root = planted({
      "src/tools/bash.rs": 'const A: &str = "TERM NO_COLOR";\n',
      "src/agent/prompt.rs": 'const A: &str = "NO_COLOR";\n',
      "src/tui/look.rs": 'const A: &str = "FORCE_COLOR TERM";\n',
      "src/sys.rs": 'const A: &str = "SIGTERM";\n',
    });
    expect(fresh("env-names", checkEnvNames, root)).toEqual([]);
  });
});

const SYS_UNSAFE_FUNCTIONS = ["enable_raw_mode", "window_size", "watch_signals", "spawn_in_new_session", "kill_process_group", "local_time"];
const BANNED_NAMES = /\b(tokio|async\s+fn|anyhow|thiserror|crossterm|ratatui|clap)\b/;

function checkToolchain(root: string): string[] {
  const out: string[] = [];
  const manifest = readFileSync(join(root, "Cargo.toml"), "utf8");
  if (!/^edition\s*=\s*"2024"/m.test(manifest)) out.push('Cargo.toml edition is not "2024"');
  for (const file of [join(root, "Cargo.toml"), ...rustFiles(root)]) {
    const text = file.endsWith(".rs") ? lexRust(readFileSync(file, "utf8")).code : readFileSync(file, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    const hit = BANNED_NAMES.exec(text);
    if (hit) out.push(`${rel(root, file)}: names ${hit[1]}`);
  }
  const tree = spawnSync("cargo", ["tree", "--depth", "1", "--prefix", "none", "--manifest-path", join(root, "Cargo.toml")], { encoding: "utf8" });
  if (tree.status !== 0) out.push(`cargo tree exits ${tree.status}: ${tree.stderr.slice(0, 300)}`);
  else {
    const names = tree.stdout.split("\n").filter((l) => l.trim()).map((l) => l.split(" ")[0]!).filter((n) => n !== "mizero");
    if (names.includes("serde")) out.push("cargo tree --depth 1 lists serde");
    if (JSON.stringify([...new Set(names)].sort()) !== JSON.stringify([...FOUR_CRATES].sort())) out.push(`cargo tree --depth 1 lists ${[...new Set(names)].sort().join(", ")}, not exactly ${[...FOUR_CRATES].sort().join(", ")}`);
  }
  return out;
}

async function checkLocked(root: string): Promise<string[]> {
  const r = await runCargo(["build", "--locked", "--manifest-path", join(root, "Cargo.toml")], { ...process.env, CARGO_TARGET_DIR: join(repo, "target", "static-rust-lint") });
  return r.status === 0 ? [] : [`cargo build --locked exits ${r.status}: ${(r.stdout + r.stderr).slice(0, 600)}`];
}

function checkUnsafeHome(root: string): string[] {
  const out: string[] = [];
  const path = join(root, "src", "sys.rs");
  if (!existsSync(path)) return ["src/sys.rs is missing"];
  const raw = readFileSync(path, "utf8");
  const { code } = lexRust(raw);
  for (const name of SYS_UNSAFE_FUNCTIONS) if (!new RegExp(`\\bfn\\s+${name}\\b`).test(code)) out.push(`src/sys.rs has no function ${name}`);
  if (!/\bunsafe\s+extern\s+"C"/.test(raw)) out.push('src/sys.rs has no unsafe extern "C" block');
  if (!/\bcompile_error!/.test(code)) out.push("src/sys.rs has no compile_error! for other operating systems");
  if (!/\bcfg\s*\(\s*target_os/.test(raw)) out.push("src/sys.rs has no per-OS cfg layout");
  if (!/\bFD_CLOEXEC\b/.test(code)) out.push("src/sys.rs never sets FD_CLOEXEC");
  const scopes: (string | null)[] = [];
  let pending: string | null = null;
  for (const m of code.matchAll(/\bfn\s+(\w+)|\bunsafe\s*\{|[{};]|\bunsafe\s+fn\s+(\w+)/g)) {
    if (m[1] !== undefined) pending = m[1];
    else if (m[2] !== undefined) pending = m[2];
    else if (m[0] === ";") pending = null;
    else if (m[0] === "}") scopes.pop();
    else {
      if (m[0] !== "{") {
        const owner = [...scopes].reverse().find((name) => name !== null) ?? pending ?? "<none>";
        if (owner === "<none>") out.push("src/sys.rs: an unsafe use sits outside a named function");
      }
      scopes.push(m[0] === "{" ? pending : null);
      pending = null;
    }
  }
  return [...new Set(out)];
}

function checkNoForcedPanic(root: string): string[] {
  const out: string[] = [];
  for (const file of rustFiles(root)) {
    const path = rel(root, file);
    if (basename(path) === "tests.rs") continue;
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/"((?:--?|[A-Z][A-Z0-9_]*)[A-Za-z0-9_-]*panic[A-Za-z0-9_-]*)"/gi)) out.push(`${path}: the flag or variable ${m[1]} names panic`);
  }
  return out;
}

function checkGoldenCaptures(root: string): string[] {
  const golden = join(root, "test", "golden");
  return readdirSync(golden)
    .filter((name) => name.endsWith(".json"))
    .filter((name) => !existsSync(join(golden, "capture", name.replace(/\.json$/, ".capture.mjs"))))
    .map((name) => `test/golden/${name} has no test/golden/capture/${name.replace(/\.json$/, ".capture.mjs")}`);
}

describe("the S20 wording beyond the seven checks holds on the tree as built", () => {
  test("toolchain: edition 2024, no banned crate or keyword, cargo tree --depth 1 shows the four crates and no serde", () => expect(checkToolchain(repo)).toEqual([]));
  test("locked: cargo build --locked passes", async () => expect(await checkLocked(repo)).toEqual([]), 600_000);
  test("unsafe: only src/sys.rs, in named functions including the six, with extern C, cfg layouts, compile_error! and FD_CLOEXEC", () => expect(checkUnsafeHome(repo)).toEqual([]));
  test("no environment variable or flag in product code forces a panic", () => expect(checkNoForcedPanic(repo)).toEqual([]));
  test("every golden file has its committed capture script", () => expect(checkGoldenCaptures(repo)).toEqual([]));
});

describe("the S20 wording checks fail on their planted violations", () => {
  test("toolchain: edition 2021", () => {
    const root = planted({}, replaceIn("Cargo.toml", /edition = "2024"/, 'edition = "2021"'));
    expect(checkToolchain(root).join("\n")).toContain("edition");
  });
  test.each([["crossterm"], ["ratatui"], ["clap"], ["tokio"], ["anyhow"]])("toolchain: %s named in src", (name) => {
    const root = planted({ "src/tui/planted.rs": `use ${name}::x;\n` });
    expect(checkToolchain(root).join("\n")).toContain(`src/tui/planted.rs: names ${name}`);
  });
  test("toolchain: a banned name in Cargo.toml", () => {
    const root = planted({}, replaceIn("Cargo.toml", "[dependencies]\n", '[dependencies]\nclap = "=4.0.0"\n'));
    expect(checkToolchain(root).join("\n")).toMatch(/Cargo\.toml: names clap|cargo tree exits/);
  });
  test("locked: a missing Cargo.lock", async () => {
    const root = planted({}, (r) => rmSync(join(r, "Cargo.lock")));
    expect((await checkLocked(root)).join("\n")).toContain("cargo build --locked exits");
  }, 300_000);
  test("unsafe: an unsafe block outside any function", () => {
    const root = planted({}, append("src/sys.rs", "\nstatic PLANTED: u8 = unsafe { 0 };\n"));
    expect(checkUnsafeHome(root).join("\n")).toContain("an unsafe use sits outside a named function");
  });
  test("unsafe: a named function renamed", () => {
    const root = planted({}, replaceIn("src/sys.rs", /\bfn kill_process_group\b/g, "fn kill_group"));
    expect(checkUnsafeHome(root).join("\n")).toContain("no function kill_process_group");
  });
  test("unsafe: no compile_error!, no FD_CLOEXEC", () => {
    const root = planted({}, (r) => {
      replaceIn("src/sys.rs", /compile_error!/g, "compile_warning!")(r);
      replaceIn("src/sys.rs", /FD_CLOEXEC/g, "FD_OTHER")(r);
    });
    const found = checkUnsafeHome(root).join("\n");
    expect(found).toContain("compile_error!");
    expect(found).toContain("FD_CLOEXEC");
  });
  test("unsafe: the existing imports check still flags unsafe outside sys.rs", () => {
    const root = planted({ "src/tools/planted.rs": "fn f() { unsafe { } }\n" });
    expect(fresh("imports", checkImports, root).join("\n")).toContain("unsafe or extern outside sys.rs");
  });
  test.each([["MIZERO_PANIC"], ["--panic"], ["FORCE_PANIC_NOW"]])("panic: %s forced a panic", (name) => {
    const root = planted({ "src/main_planted.rs": `const A: &str = "${name}";\n` });
    expect(checkNoForcedPanic(root).join("\n")).toContain(`names panic`);
  });
  test("panic: a test file may name it", () => {
    const root = planted({ "src/tui/app/tests.rs": 'const A: &str = "MIZERO_PANIC";\n' });
    expect(checkNoForcedPanic(root)).toEqual([]);
  });
  test("golden: a golden file without a capture script", () => {
    const root = planted({ "test/golden/planted.json": "{}" });
    expect(checkGoldenCaptures(root)).toEqual(["test/golden/planted.json has no test/golden/capture/planted.capture.mjs"]);
  });
});

describe("the Rust-only guard in install.ts", () => {
  const saved = { ...process.env };
  const attempt = async () => {
    try {
      const result = await setupInstall();
      if (typeof result === "function") result();
      return undefined;
    } catch (error) {
      return error as Error;
    }
  };
  const under = async (bin: string | undefined) => {
    if (bin === undefined) delete process.env.MIZERO_BIN;
    else process.env.MIZERO_BIN = bin;
    try {
      return await attempt();
    } finally {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  };
  const targetScratch = join(repo, "target", `guard-${process.pid}`);
  afterAll(() => rmSync(targetScratch, { recursive: true, force: true }));

  test("refuses a binary outside <repo>/target/", async () => {
    const outside = mkdtempSync(join(tmpdir(), "mizero-guard-"));
    throwaways.push(outside);
    copyFileSync("/bin/echo", join(outside, "mizero"));
    expect(await under(join(outside, "mizero"))).toBeInstanceOf(Error);
    expect(await under(process.execPath)).toBeInstanceOf(Error);
  });

  test("refuses a script starting with #! even under target/", async () => {
    mkdirSync(targetScratch, { recursive: true });
    const script = join(targetScratch, "mizero");
    writeFileSync(script, '#!/bin/sh\necho 0.1.0\n', { mode: 0o755 });
    expect(await under(script)).toBeInstanceOf(Error);
  });

  test("refuses a binary under target/ whose --version is not 0.1.0", async () => {
    mkdirSync(targetScratch, { recursive: true });
    const other = join(targetScratch, "echo");
    copyFileSync("/bin/echo", other);
    expect(await under(other)).toBeInstanceOf(Error);
  });

  test("refuses a path that does not exist and an unset MIZERO_BIN with no release build named", async () => {
    expect(await under(join(repo, "target", "release", "no-such-binary"))).toBeInstanceOf(Error);
  });

  test("passes with the real release binary", async () => {
    const real = join(repo, "target", "release", "mizero");
    expect(existsSync(real), "run cargo build --release first").toBe(true);
    expect(await under(real)).toBeUndefined();
  }, 600_000);
});

describe("no dead code is kept alive by an attribute", () => {
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? sources(path) : entry.name.endsWith(".rs") ? [path] : [];
    });

  test("no file under src has an allow or expect attribute for dead_code, unused or warnings", () => {
    const hits = sources(join(repo, "src")).filter((path) => /\b(?:allow|expect)\s*\([^)]*\b(?:dead_code|unused\w*|warnings)\b/.test(readFileSync(path, "utf8")));
    expect(hits.map((path) => relative(repo, path))).toEqual([]);
  });

  test("Cargo.toml has no lints table", () => {
    expect(readFileSync(join(repo, "Cargo.toml"), "utf8")).not.toMatch(/^\s*\[(?:workspace\.)?lints(?:[.\]])/m);
  });
});
