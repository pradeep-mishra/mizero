import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";
import { END, evidenceDirFor, light, saveRows, segmentsOf } from "./s22-run";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const cols = 100;
const rows = 60;
const reply = ["Intro here.", "", "```rust", "fn main() {", "    let n = 30; // count", "    foo(\"a\", Some(n));", "}", "```", "", "After."].join("\n");
const full = `${reply}\n\n${END}\n`;
const steps = [{ until: "\u276f ", after: 300 }, { after: 300, send: light }, { after: 120, send: "go" }, { after: 120, send: "\r" }, { until: END, after: 900 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }];
const scrub = ["-u", "CI", "-u", "FORCE_COLOR"];
const variants = [
  { name: "NO_COLOR=1", env: ["NO_COLOR=1", "TERM=xterm-256color"], args: [] as string[] },
  { name: "--no-color", env: ["TERM=xterm-256color"], args: ["--no-color"] },
  { name: "TERM=dumb", env: ["TERM=dumb"], args: [] as string[] },
];
const dir = evidenceDirFor("t5", "off");
const hs: H[] = [];
const runs = new Map<string, D>();
let on: D;
const headless = new Map<string, { stdout: string; stderr: string; status: number | null; h: H }>();

const bodyRows = (r: D, width = cols) => {
  const lines = screen(Buffer.from(r.stdout).subarray(0, r.marks[4]).toString(), width, rows).lines;
  const from = lines.findIndex((l) => l.includes("Intro here."));
  const to = lines.findIndex((l) => l.includes(END));
  return lines.slice(from, to);
};

const go = async (args: string[], env: string[]) => {
  const h = await createHarness([{ text: full }]);
  hs.push(h);
  const r = await drive(h, { bin: "env", args: [...scrub, ...env, process.env.MIZERO_BIN!, ...args], cols, rows, timeoutMs: 40000, steps });
  return r;
};

beforeAll(async () => {
  on = await go([], ["TERM=xterm-256color"]);
  for (const v of variants) runs.set(v.name, await go(v.args, v.env));
  for (const flag of ["-p", "--json"]) {
    const h = await createHarness([{ text: reply }]);
    hs.push(h);
    const args = flag === "-p" ? ["-p", "go"] : ["-p", "go", "--json"];
    const r = await h.run(args, { timeoutMs: 20000 });
    headless.set(flag, { stdout: r.stdout, stderr: r.stderr, status: r.status, h });
  }
}, 240000);

afterAll(async () => {
  for (const [name, r] of runs) saveRows(dir, name, bodyRows(r));
  saveRows(dir, "colour-on", bodyRows(on));
  for (const [name, r] of headless) saveRows(dir, `headless${name}`, r.stdout.split("\n"));
  for (const h of hs) await h.cleanup(dir).catch(() => {});
}, 60000);

describe("S22: colour off", () => {
  test("the colour-on reference run really colours the block", () => {
    expect(on.exit).toBe(0);
    expect(on.stdout.includes("\x1b[35mfn\x1b[39m")).toBe(true);
  });

  for (const v of variants) {
    test(`${v.name}: no SGR code on any row and the block rows equal the colour-on rows`, () => {
      const r = runs.get(v.name)!;
      expect(r.exit).toBe(0);
      for (const segment of segmentsOf(r.stdout)) expect(/\x1b\[(?:[\d;]*;)?(?:3[0-7]|9[0-7]|38;5;\d+)m/.test(segment), JSON.stringify(segment)).toBe(false);
      const code = bodyRows(r);
      expect(code.length).toBeGreaterThan(8);
      expect(code.some((l) => l.includes("\u2502 fn main() {"))).toBe(true);
      expect(code).toEqual(bodyRows(on));
    });

    test(`${v.name}: the block rows carry no SGR at all`, () => {
      const r = runs.get(v.name)!;
      const rowsWithGutter = segmentsOf(r.stdout).filter((s) => s.includes("\u2502 "));
      expect(rowsWithGutter.length).toBeGreaterThan(3);
      for (const s of rowsWithGutter) expect(s.includes("\x1b[") && /\x1b\[[\d;]*m/.test(s), JSON.stringify(s)).toBe(false);
    });
  }
});

describe("S22: headless and non-TTY", () => {
  test("-p prints the raw reply with no ESC byte", () => {
    const r = headless.get("-p")!;
    expect(r.status).toBe(0);
    expect(r.stdout.includes("\x1b")).toBe(false);
    expect(r.stderr.includes("\x1b")).toBe(false);
    expect(r.stdout.trimEnd()).toBe(reply);
  });

  test("--json prints the reply with no ESC byte, equal to the reply", () => {
    const r = headless.get("--json")!;
    expect(r.status).toBe(0);
    expect(r.stdout.includes("\x1b")).toBe(false);
    expect(JSON.stringify(reply).slice(1, -1)).toSatisfy((s: string) => r.stdout.includes(s));
  });

  test("the session folder and the journal hold the raw text with no colour code", () => {
    for (const [name, r] of headless) {
      const root = join(r.h.home, ".mizero", "sessions");
      const ids = existsSync(root) ? readdirSync(root) : [];
      expect(ids, name).toHaveLength(1);
      for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) {
        const text = readFileSync(join(root, ids[0]!, f), "utf8");
        expect(text.includes("\x1b"), `${name} ${f}`).toBe(false);
        expect(/\\u001b/i.test(text), `${name} ${f}`).toBe(false);
        if (f === "transcript.json") expect(text.includes(JSON.stringify(reply).slice(1, -1)), `${name} ${f}`).toBe(true);
      }
    }
  });
});
