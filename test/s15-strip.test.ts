import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, reverseCells, screen } from "./pty";
import { emulate, type Size } from "./reflow";
import { slashTuiCases, tuiCases, type TuiCase } from "./golden/cases";
import { compare } from "./golden/compare";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rustBin = process.env.MIZERO_RUST_BIN || process.env.MIZERO_BIN!;
const base = join(repo, ".ril", "evidence", "S18", process.env.EVIDENCE_VERSION ?? "local", "t7");
let tsBin = "";

const mask = (text: string, h: Harness) => {
  let out = text;
  for (const path of [realpathSync(h.root), h.root]) out = out.split(path).join("<root>");
  return out.split(h.canary).join("<key>");
};

const marked = (bytes: string, cols: number, rows: number) =>
  reverseCells(bytes, cols, rows).map((row) => row.map((on) => (on ? "#" : ".")).join("").replace(/\.+$/, ""));

function assertions(out: string) {
  const csi = [...out.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])/g)].map((m) => ({ params: m[1]!, cmd: m[2]! }));
  const kinds = (letters: string, withParams: boolean) => [...new Set(csi.filter((c) => letters.includes(c.cmd) && !c.params.startsWith("?")).map((c) => (withParams ? c.params : "") + c.cmd))].sort();
  const sync = [...out.matchAll(/\x1b\[\?2026([hl])/g)].map((m) => m[1]).join("");
  const count = (seq: string) => out.split(seq).length - 1;
  return {
    moves: kinds("ABCDEFGHd", false),
    erases: kinds("JKLMPX", true),
    sgr: [...new Set(csi.filter((c) => c.cmd === "m" && !c.params.startsWith(">")).flatMap((c) => (c.params || "0").split(";")))].sort(),
    modes: [...new Set(csi.filter((c) => c.params.startsWith("?")).map((c) => c.params + c.cmd))].sort(),
    framesBalanced: /^(hl)+$/.test(sync),
    modifyOtherKeys: [count("\x1b[>4;1m"), out.indexOf("\x1b[>4;1m") < out.indexOf("❯"), count("\x1b[>4;0m")],
  };
}

function rowsAt(out: string, end: number, c: TuiCase, sizes: Size[]) {
  const bytes = Buffer.from(out).subarray(0, end).toString();
  if (sizes.length === 1) return { ...screen(bytes, c.cols, c.rows), reverse: marked(bytes, c.cols, c.rows) };
  const { lines, cols, rows, top } = emulate(out, end, sizes);
  return { lines, cols, rows, top };
}

async function runCase(c: TuiCase, bin: string, side: string) {
  const h = await createHarness(c.server ?? []);
  const out = join(base, c.name.replace(/[^\w]+/g, "-").replace(/^-|-$/g, ""), side);
  try {
    if (c.before) await h.run(c.before, { bin, timeoutMs: 20000 });
    if (c.noKey) writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, cacheControl: false }));
    const steps = c.steps.map(({ quiet: _, ...s }) => s);
    const r = await drive(h, { bin: "env", args: [...(c.noKey ? ["-u", "MIZERO_API_KEY"] : []), "TERM=xterm-256color", bin, ...(c.args ?? [])], cols: c.cols, rows: c.rows, steps, timeoutMs: 30000 });
    const sizes: Size[] = [{ at: 0, cols: c.cols, rows: c.rows }];
    const at = (index: number) => sizes.filter((s, i) => i === 0 || s.at < index).map((s, i) => ({ ...s, at: i ? r.marks[s.at]! : 0 }));
    c.steps.forEach((s, i) => (s.cols || s.rows) && sizes.push({ at: i, cols: s.cols ?? c.cols, rows: s.rows ?? c.rows }));
    const quiet = c.steps.flatMap((s, i) => (s.quiet ? [i] : []));
    const result = {
      fired: r.marks.length === c.steps.length,
      exit: r.exit,
      quiet: quiet.map((i) => ({ step: i, ...rowsAt(r.stdout, r.marks[i] ?? Buffer.byteLength(r.stdout), c, at(i)) })),
      final: rowsAt(r.stdout, Buffer.byteLength(r.stdout), c, at(c.steps.length)).lines,
      assertions: assertions(r.stdout),
    };
    mkdirSync(out, { recursive: true });
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).sort().map((id) => join(root, id)).at(-1) : undefined;
    if (dir) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(out, f));
    return JSON.parse(mask(JSON.stringify(result), h));
  } finally {
    await h.cleanup(out);
  }
}

async function both(c: TuiCase, rust: string) {
  const a = await runCase(c, tsBin, "ts");
  const b = await runCase(c, rust, "rust");
  return { a, b, verdict: compare(a, b) };
}

beforeAll(() => {
  if (process.env.MIZERO_TS_BIN) {
    tsBin = process.env.MIZERO_TS_BIN;
    return;
  }
  const built = spawnSync("node", [join(repo, "test", "golden", "build-ts.mjs")], { cwd: repo, encoding: "utf8", env: { ...process.env }, timeout: 600_000 });
  if (built.status !== 0) throw new Error(`build-ts.mjs exited ${built.status}: ${built.stderr || built.stdout}`);
  tsBin = built.stdout.trim().split("\n").pop()!;
}, 660_000);

describe("the TUI rows at quiet points are the TS rows", () => {
  test.each(tuiCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const { a, b, verdict } = await both(c, rustBin);
    expect([a.fired, a.exit, a.quiet.length]).toEqual([true, 0, c.steps.filter((s) => s.quiet).length]);
    if (c.noKey) expect(a.quiet[0].lines).toContain("● error: no API key: set apiKey in ~/.mizero/config.json or MIZERO_API_KEY");
    expect([b.fired, b.exit]).toEqual([true, 0]);
    expect(verdict.equal ? "equal" : verdict.message).toBe("equal");
  }, 120000);
});

describe("the compare itself", () => {
  test("every case run on TS twice is equal to itself", async () => {
    for (const c of [...tuiCases, ...slashTuiCases]) {
      const { verdict } = await both(c, tsBin);
      expect([c.name, verdict.equal ? "equal" : verdict.message]).toEqual([c.name, "equal"]);
    }
  }, 600000);

  test("a planted one-word difference in the Rust rows makes a case fail", async () => {
    const holder = await createHarness();
    try {
      const planted = join(holder.root, "planted.sh");
      writeFileSync(planted, `#!/bin/sh\nMIZERO_MODEL=anthropic/claude-opus-5.6 exec '${rustBin}' "$@"\n`);
      chmodSync(planted, 0o755);
      const { verdict } = await both(tuiCases.find((x) => x.name === "type and edit")!, planted);
      expect(verdict.equal).toBe(false);
      expect(verdict.equal ? "" : verdict.message).toContain("claude-opus-5.6");
    } finally {
      await holder.cleanup();
    }
  }, 120000);
});
