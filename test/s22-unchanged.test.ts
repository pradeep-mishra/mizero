import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { normalise } from "./golden/normalise";
import { createHarness } from "./harness";
import { cellStyles, codedRows, drive } from "./pty";
import { buildBase } from "./s22-base";
import { END, evidenceDirFor, light, saveRows } from "./s22-run";

type H = Awaited<ReturnType<typeof createHarness>>;

const cols = 100;
const rows = 120;
const fencedSource = ["fn main() { let n = 7; }", "// note", "let s = \"text\";"];
const markdown = [
  "# Heading",
  "",
  "A paragraph with `inline code` and **bold** and a [link](https://example.com).",
  "",
  "- one",
  "- two",
  "",
  "| a | b |",
  "|---|---|",
  "| 1 | 2 |",
  "",
  "```rust",
  ...fencedSource,
  "```",
  "",
  END,
].join("\n");
const tool = { toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: "seq 1 4", description: "Count to four" }) }] };
const tuiSteps = [
  { until: "\u276f ", after: 300 },
  { after: 300, send: light },
  { after: 120, send: "go" },
  { after: 120, send: "\r" },
  { until: "run this command?" },
  { after: 400, send: "y" },
  { until: END, after: 900 },
  { after: 300, send: "\x0f" },
  { after: 600 },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];
const source = fencedSource.join("\n");
const allowed = new Set(["31", "32", "33", "35", "36", "90", "38;5;63", "38;5;111"]);
const dir = evidenceDirFor("t5", "unchanged");

const mask = (text: string, h: H) =>
  normalise(text.split(h.canary).join("<key>").split(h.home).join("<home>").split(h.root).join("<root>").replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>"), { cwd: h.work });

const isFenced = (text: string) => {
  const rest = text.startsWith("  \u2502 ") ? text.slice(4).trim() : "";
  return rest !== "" && fencedSource.some((line) => line.includes(rest));
};

function finalRows(stdout: Buffer, end: number, h: H) {
  const bytes = stdout.subarray(0, end).toString();
  const grid = cellStyles(bytes, cols, rows);
  const coded = codedRows(bytes, cols, rows);
  return grid.map((cells, i) => {
    const text = cells.map((c) => c.text).join("");
    if (isFenced(text)) return `fenced|${cells.map((c) => c.text + (allowed.has(c.style) || c.style === "" ? "" : `{${c.style}}`)).join("")}`;
    return mask(coded[i]!, h);
  });
}

type Side = { coloured: boolean; name: string; tui: string[]; headless: Record<string, unknown>; files: unknown };

const sessionFiles = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  const ids = existsSync(root) ? readdirSync(root).sort() : [];
  const all = ids.map((id) => {
    const read = (f: string) => (existsSync(join(root, id, f)) ? readFileSync(join(root, id, f), "utf8") : null);
    const meta = read("meta.json");
    return {
      transcript: mask(read("transcript.json") ?? "", h),
      journal: mask(read("journal.jsonl") ?? "", h).split("\n"),
      metaKeys: meta ? Object.keys(JSON.parse(meta)).sort() : null,
    };
  });
  return all.sort((a, b) => (a.transcript < b.transcript ? -1 : a.transcript > b.transcript ? 1 : 0));
};

async function side(name: string, bin: string): Promise<Side> {
  const hs: H[] = [];
  const tuiH = await createHarness([tool, { text: markdown }]);
  hs.push(tuiH);
  const r = await drive(tuiH, { bin: "env", args: ["TERM=xterm-256color", bin, "--confirm"], cols, rows, timeoutMs: 60000, steps: tuiSteps });
  if (r.exit !== 0 || r.marks.length !== tuiSteps.length) throw new Error(`${name}: tui run did not finish: exit ${r.exit}, marks ${r.marks.length}`);
  const buffer = Buffer.from(r.stdout);
  const beforeCtrlO = finalRows(buffer, r.marks[6], tuiH);
  const afterCtrlO = finalRows(buffer, r.marks[8], tuiH);
  const headless: Record<string, unknown> = {};
  const h = await createHarness([{ text: "older" }, { text: "newer" }, { text: markdown }, tool, { text: markdown }, { text: markdown }, { text: "resumed" }]);
  hs.push(h);
  const result = async (key: string, args: string[]) => {
    await new Promise((go) => setTimeout(go, 1100));
    const x = await h.run(args, { bin, timeoutMs: 20000 });
    headless[key] = { stdout: mask(x.stdout, h), stderr: mask(x.stderr, h), status: x.status };
  };
  await result("one", ["-p", "one"]);
  await result("two", ["-p", "two"]);
  await result("fenced", ["-p", "three"]);
  await result("tool as json", ["-p", "four", "--json"]);
  await result("fenced json", ["-p", "five", "--json"]);
  await result("resumed", ["--resume", "-p", "again"]);
  const files = [sessionFiles(tuiH), sessionFiles(h)];
  for (const x of hs) await x.cleanup(join(dir, name)).catch(() => {});
  return { coloured: buffer.includes("\x1b[35m"), name, tui: [...beforeCtrlO, "--- after Ctrl+O ---", ...afterCtrlO], headless, files };
}

let base: ReturnType<typeof buildBase>;
let before: Side;
let after: Side;

beforeAll(async () => {
  base = buildBase();
  try {
    before = await side("base", base.bin);
    after = await side("current", process.env.MIZERO_BIN!);
  } finally {
    base.remove();
  }
}, 900000);

afterAll(() => {
  if (!before || !after) return;
  saveRows(dir, "base-rows", before.tui);
  saveRows(dir, "current-rows", after.tui);
  writeFileSync(join(dir, "headless.json"), JSON.stringify({ base: before.headless, current: after.headless }, null, 2));
  writeFileSync(join(dir, "sessions.json"), JSON.stringify({ base: before.files, current: after.files }, null, 2));
});

describe("S22: everything outside a fence is unchanged against 22f8391", () => {
  test("the base build was created and removed", () => {
    expect(existsSync(base.dir)).toBe(false);
  });

  test("every screen row outside a fence, with its codes, is equal before and after Ctrl+O", () => {
    expect(before.tui.length).toBeGreaterThan(30);
    const outside = (s: Side) => s.tui.filter((row) => !row.startsWith("fenced|"));
    expect(outside(after)).toEqual(outside(before));
  });

  test("the fence rows hold the same text and the same non-code styles, and the block is coloured on the current build only", () => {
    const fenced = (s: Side) => s.tui.filter((row) => row.startsWith("fenced|"));
    expect(fenced(before).length).toBeGreaterThan(2);
    expect(fenced(after)).toEqual(fenced(before));
    expect([before.coloured, after.coloured]).toEqual([false, true]);
  });

  test("the tool lines, the Ctrl+O output and the strip are among the compared rows", () => {
    const text = after.tui.join("\n");
    for (const needle of ["seq 1 4", "\u2502 1", "\u2502 4", "\u276f", "/400k", "Heading"]) expect(text.includes(needle), needle).toBe(true);
  });

  for (const key of ["one", "two", "fenced", "tool as json", "fenced json", "resumed"])
    test(`headless ${key}: stdout, stderr and status are equal`, () => {
      expect(after.headless[key]).toEqual(before.headless[key]);
    });

  test("transcript.json, journal.jsonl lines and meta.json keys of every session are equal", () => {
    expect(after.files).toEqual(before.files);
  });
});
