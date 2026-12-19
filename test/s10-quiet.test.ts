import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S18", process.env.EVIDENCE_VERSION ?? "local", "t6");
const cols = 100;
const rows = 30;
const term = { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows };
const frame = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const late: Step = { text: ["first words here", " and the LATETAIL"], split: [frame("first words here")], gapMs: 1500 };

const escSteps = [
  { until: "❯ ", send: "go" },
  { after: 300, send: "\r" },
  { until: "first words here" },
  { after: 300, send: "\x1b" },
  { after: 600 },
  { after: 2000 },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];
const clearSteps = [
  { until: "❯ ", send: "hi" },
  { after: 300, send: "\r" },
  { until: "one" },
  { after: 300, send: "/clear" },
  { after: 300, send: "\r" },
  { after: 800 },
  { after: 200, signal: 15 },
];

const hs: H[] = [];
let esc: D;
let hEsc: H;
let cleared: D;
let hClear: H;

beforeAll(async () => {
  hEsc = await createHarness([{ ...late }, { text: "unused" }]);
  hs.push(hEsc);
  esc = await drive(hEsc, { ...term, steps: escSteps, timeoutMs: 25000 });
  hClear = await createHarness([{ text: "one" }]);
  hs.push(hClear);
  cleared = await drive(hClear, { ...term, steps: clearSteps, timeoutMs: 15000 });
}, 90000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) {
    const root = join(h.home, ".mizero", "sessions");
    const out = join(base, String(i));
    if (existsSync(root)) {
      for (const [n, id] of readdirSync(root).entries()) {
        mkdirSync(join(out, String(n)), { recursive: true });
        for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(root, id, f))) copyFileSync(join(root, id, f), join(out, String(n), f));
      }
    }
    await h.cleanup(out);
  }
}, 60000);

const dirs = (h: H) => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).sort().map((id) => join(root, id)) : [];
};
const read = (dir: string, f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
const journal = (dir: string) =>
  read(dir, "journal.jsonl")
    .split("\n")
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
const view = (r: D, i: number) => {
  const v = screen(Buffer.from(r.stdout).subarray(0, r.marks[i]).toString(), cols, rows);
  while (v.lines.length && v.lines.at(-1) === "") v.lines.pop();
  return v;
};

test("every step fired in both runs", () => {
  expect([esc.marks.length, esc.exit]).toEqual([escSteps.length, 0]);
  expect(cleared.marks.length).toBe(clearSteps.length);
});

test("never-true 4: after Esc during a stalled stream, 2 s of quiet change the screen not at all and the late tail never shows", () => {
  const soon = view(esc, 4);
  const later = view(esc, 5);
  expect(soon.lines.some((l) => l.includes("stopped by esc, the reply above is incomplete"))).toBe(true);
  expect(later.lines).toEqual(soon.lines);
  expect(later.cursor).toEqual(soon.cursor);
  expect(Buffer.from(esc.stdout).toString().includes("LATETAIL")).toBe(false);
});

test("never-true 4: the transcript and the journal never hold the late tail, and the journal has one end row", () => {
  const [dir] = dirs(hEsc);
  expect(dirs(hEsc).length).toBe(1);
  expect(read(dir!, "transcript.json").includes("LATETAIL")).toBe(false);
  expect(read(dir!, "journal.jsonl").includes("LATETAIL")).toBe(false);
  expect(journal(dir!).filter((e) => e?.type === "end").length).toBe(1);
  expect(hEsc.server.requests.length).toBe(1);
});

test("/clear then SIGTERM: the end row of the signal goes to the new session folder and the old journal is left as it was", () => {
  const found = dirs(hClear);
  expect(found.length).toBe(2);
  const old = found.find((d) => read(d, "transcript.json").includes('"hi"'))!;
  const fresh = found.find((d) => d !== old)!;
  const oldEnds = journal(old).filter((e) => e?.type === "end");
  expect(oldEnds.length).toBe(1);
  expect(oldEnds[0]).toMatchObject({ reason: "done" });
  expect(journal(old).at(-1)).toMatchObject({ type: "end", reason: "done" });
  expect(journal(fresh)[0]?.type).toBe("start");
  expect(journal(fresh).at(-1)?.type).toBe("end");
  expect(journal(fresh).filter((e) => e?.type === "end").length).toBe(1);
});

test("/clear then SIGTERM exits 143 with the terminal restored", () => {
  expect(cleared.exit).toBe(143);
  expect(cleared.icanon).toBe(true);
  expect(cleared.echo).toBe(true);
});
