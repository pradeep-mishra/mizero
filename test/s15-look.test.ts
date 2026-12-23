import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, reverseCells, screen } from "./pty";
import { emulate, type Size } from "./reflow";
import { lookCases, matrixCases, type TuiCase } from "./golden/cases";
import { compare } from "./golden/compare";
import { removeCodeColourText } from "./golden/normalise";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rustBin = process.env.MIZERO_RUST_BIN || process.env.MIZERO_BIN!;
const base = join(repo, ".ril", "evidence", "S18", process.env.EVIDENCE_VERSION ?? "local", "t8");
let tsBin = "";

const mute = (row: string) => row.replace(/[\u2800-\u28ff]/gu, "\u280b").replace(/ in \d+s$/, " in Ns");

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
    osc11Sent: out.includes("\x1b]11;?\x07"),
    modifyOtherKeys: [count("\x1b[>4;1m"), out.indexOf("\x1b[>4;1m") < out.indexOf("❯"), count("\x1b[>4;0m")],
  };
}

const withoutCodeColour = (text: string, c: TuiCase) => (c.source ? removeCodeColourText(text, c.source) : text);

function rowsAt(out: string, end: number, c: TuiCase, sizes: Size[]) {
  const bytes = withoutCodeColour(Buffer.from(out).subarray(0, end).toString(), c);
  if (sizes.length === 1) return { ...screen(bytes, c.cols, c.rows), reverse: marked(bytes, c.cols, c.rows) };
  const shift = (at: number) => Buffer.byteLength(withoutCodeColour(Buffer.from(out).subarray(0, at).toString(), c));
  const { lines, cols, rows, top } = emulate(withoutCodeColour(out, c), shift(end), sizes.map((size) => ({ ...size, at: shift(size.at) })));
  return { lines, cols, rows, top };
}

async function runCase(c: TuiCase, bin: string, side: string) {
  const h = await createHarness(c.server ?? []);
  const out = join(base, c.name.replace(/[^\w]+/g, "-").replace(/^-|-$/g, ""), side);
  try {
    if (c.before) await h.run(c.before, { bin, timeoutMs: 20000 });
    if (c.noKey) writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url, cacheControl: false }));
    const steps = c.steps.map(({ quiet: _, ...s }) => s);
    const r = await drive(h, { bin: "env", args: [...(c.noKey ? ["-u", "MIZERO_API_KEY"] : []), "TERM=xterm-256color", ...(c.env ?? []), bin, ...(c.args ?? [])], cols: c.cols, rows: c.rows, steps, timeoutMs: 30000 });
    const sizes: Size[] = [{ at: 0, cols: c.cols, rows: c.rows }];
    const at = (index: number) => sizes.filter((s, i) => i === 0 || s.at < index).map((s, i) => ({ ...s, at: i ? r.marks[s.at]! : 0 }));
    c.steps.forEach((s, i) => (s.cols || s.rows) && sizes.push({ at: i, cols: s.cols ?? c.cols, rows: s.rows ?? c.rows }));
    const quiet = c.steps.flatMap((s, i) => (s.quiet ? [i] : []));
    const lines = (rows: string[]) => rows.map(mute);
    const result = {
      fired: r.marks.length === c.steps.length,
      exit: r.exit,
      quiet: quiet.map((i) => {
        const seen = rowsAt(r.stdout, r.marks[i] ?? Buffer.byteLength(r.stdout), c, at(i));
        return { step: i, ...seen, lines: lines(seen.lines) };
      }),
      final: lines(rowsAt(r.stdout, Buffer.byteLength(r.stdout), c, at(c.steps.length)).lines),
      assertions: assertions(withoutCodeColour(r.stdout, c)),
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

const ready = { until: "\u276f ", after: 300 };
const exits = {
  exit: { expect: 0, steps: [{ ...ready }, { send: "/exit" }, { after: 300, send: "\r" }] },
  ctrlC: { expect: 0, steps: [{ ...ready }, { send: "\x03" }, { after: 300, send: "\x03" }] },
  sigint: { expect: 130, steps: [{ ...ready, signal: constants.signals.SIGINT }] },
  sigterm: { expect: 143, steps: [{ ...ready, signal: constants.signals.SIGTERM }] },
  sighup: { expect: 129, steps: [{ ...ready, signal: constants.signals.SIGHUP }] },
  stdinEnd: { expect: 129, extra: "stdin" as const, steps: [{ ...ready, closeExtra: true }] },
  stdoutClosed: { expect: 129, extra: "stdout" as const, steps: [{ ...ready, closeExtra: true }, { after: 300, send: "a" }] },
};

async function exitCode(name: keyof typeof exits, bin: string) {
  const plan = exits[name];
  const h = await createHarness([]);
  try {
    const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", bin], cols: 100, rows: 30, steps: plan.steps, timeoutMs: 15000, ...("extra" in plan ? { extra: plan.extra } : {}) });
    return r.exit;
  } finally {
    await h.cleanup(join(base, "exit", name));
  }
}

describe("the look at quiet points is the TS look", () => {
  test.each(lookCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const { a, b, verdict } = await both(c, rustBin);
    expect([a.fired, a.exit, a.quiet.length]).toEqual([true, 0, c.steps.filter((s) => s.quiet).length]);
    expect([b.fired, b.exit]).toEqual([true, 0]);
    expect(verdict.equal ? "equal" : verdict.message).toBe("equal");
  }, 180000);
});

describe("the colour matrix: whether the background query is sent and which accent follows", () => {
  test.each(matrixCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const { a, b, verdict } = await both(c, rustBin);
    expect([a.fired, a.exit, b.fired, b.exit]).toEqual([true, 0, true, 0]);
    expect(b.assertions.osc11Sent).toBe(a.assertions.osc11Sent);
    expect(b.assertions.sgr).toEqual(a.assertions.sgr);
    expect(verdict.equal ? "equal" : verdict.message).toBe("equal");
  }, 120000);
});

describe("interactive exit codes are the TS codes", () => {
  test.each(Object.keys(exits) as (keyof typeof exits)[])("%s", async (name) => {
    const a = await exitCode(name, tsBin);
    const b = await exitCode(name, rustBin);
    expect([name, a, b]).toEqual([name, exits[name].expect, exits[name].expect]);
  }, 60000);
});

describe("the compare itself", () => {
  test("every look and matrix case run on TS twice is equal to itself", async () => {
    for (const c of [...lookCases, ...matrixCases]) {
      const { verdict } = await both(c, tsBin);
      expect([c.name, verdict.equal ? "equal" : verdict.message]).toEqual([c.name, "equal"]);
    }
  }, 1_800_000);

  test("a planted one-word difference in the Rust rows makes a corpus case fail", async () => {
    const holder = await createHarness();
    try {
      const planted = join(holder.root, "planted.sh");
      writeFileSync(planted, `#!/bin/sh\nMIZERO_MODEL=anthropic/claude-opus-5.6 exec '${rustBin}' "$@"\n`);
      chmodSync(planted, 0o755);
      const { verdict } = await both(lookCases.find((x) => x.name === "corpus: emphasis and delimiter runs")!, planted);
      expect(verdict.equal).toBe(false);
      expect(verdict.equal ? "" : verdict.message).toContain("claude-opus-5.6");
    } finally {
      await holder.cleanup();
    }
  }, 120000);

  test("a planted colour difference makes a matrix case fail", async () => {
    const holder = await createHarness();
    try {
      const planted = join(holder.root, "planted-colour.sh");
      writeFileSync(planted, `#!/bin/sh\nexec env NO_COLOR=1 '${rustBin}' "$@"\n`);
      chmodSync(planted, 0o755);
      const c = matrixCases.find((x) => x.name === "colour matrix: default, dark background")!;
      const { a, b, verdict } = await both(c, planted);
      expect(verdict.equal).toBe(false);
      expect(b.assertions.sgr).not.toEqual(a.assertions.sgr);
    } finally {
      await holder.cleanup();
    }
  }, 120000);
});
