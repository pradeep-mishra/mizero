import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import stringWidth from "string-width";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Msg = { role: string; content?: string; tool_call_id?: string };
type Spec = { until?: string; after?: number; send?: string };

const base = join(".ril", "evidence", "S10", process.env.EVIDENCE_VERSION ?? "local", "confirm");
const lead = "run this command? [y/N]";
const keys: [string, string][] = [["y", "y"], ["n", "n"], ["enter", "\r"], ["esc", "\x1b"]];
const call = (command: string): Step => ({ delayMs: 600, toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command, description: "Say hi" }) }] });

const hs: H[] = [];
type Run = { h: H; r: D; cols: number; rows: number; key: string };
const go = async (cols: number, rows: number, key?: string): Promise<Run> => {
  const h = await createHarness([call("echo hi-from-confirm"), { text: "end" }]);
  hs.push(h);
  const steps: Spec[] = [{ until: "❯ ", after: 400 }, { send: "go" }, { after: 300, send: "\r" }, { until: "run this command?", after: 1500 }];
  steps.push(key === undefined ? { send: "n" } : { send: key }, key === undefined ? { until: "end", after: 300 } : { after: 1500 });
  steps.push({ after: 200, send: "/exit" }, { after: 300, send: "\r" });
  const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!, "--confirm"], cols, rows, timeoutMs: 30000, steps });
  return { h, r, cols, rows, key: key ?? "" };
};

const shapes: [number, number][] = [[100, 5], [100, 4], [40, 4], [100, 3], [40, 3]];
let shown: Run[];
let answered: Map<string, Run>;

beforeAll(async () => {
  shown = await Promise.all(shapes.map(([c, r]) => go(c, r)));
  const entries = await Promise.all(
    [4, 3].flatMap((rows) => keys.map(async ([name, key]) => [`${rows}:${name}`, await go(100, rows, key)] as const)),
  );
  answered = new Map(entries);
}, 240000);

afterAll(async () => {
  for (const [i, h] of hs.entries()) {
    const root = join(h.home, ".mizero", "sessions");
    const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
    if (dir) {
      mkdirSync(join(base, String(i)), { recursive: true });
      for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, String(i), f));
    }
    await h.cleanup(join(base, String(i)));
  }
}, 90000);

const visible = (c: Run) => {
  const mark = 3;
  const v = screen(Buffer.from(c.r.stdout).subarray(0, c.r.marks[mark]).toString(), c.cols, c.rows);
  return { v, rows: v.lines.slice(v.scrollback, v.scrollback + c.rows) };
};
const tool = (c: Run) => (JSON.parse(c.h.server.requests[1]?.body ?? "{}").messages as Msg[] | undefined)?.find((m) => m.role === "tool")?.content;

test("every run finished its steps and exited 0", () => {
  for (const c of [...shown, ...answered.values()]) expect([c.r.exit, c.r.marks.length > 4], `${c.cols}x${c.rows} ${c.key}`).toEqual([0, true]);
});

test("at 5 rows the plan 9 layout is unchanged: the lead, then rule, input, rule, status", () => {
  const { rows } = visible(shown[0]!);
  expect(rows.length).toBe(5);
  expect(rows[0]).toBe(`  ${lead} enter or n refuses, esc stops the turn`);
  expect(/^─+$/.test(rows[1]!)).toBe(true);
  expect(rows[2]).toBe("❯");
  expect(/^─+$/.test(rows[3]!)).toBe(true);
  expect(rows[4]).toContain("/400k");
});

for (const [index, [cols, rowsN]] of [...shapes.entries()].filter(([, [, r]]) => r < 5)) {
  test(`at ${cols}x${rowsN} with --confirm the lead '${lead}' stays visible, the status row gives way and one input row is kept`, () => {
    const { v, rows } = visible(shown[index]!);
    expect(rows.some((l) => l.startsWith(`  ${lead}`)), JSON.stringify(rows)).toBe(true);
    expect(rows.some((l) => l.includes("/400k")), JSON.stringify(rows)).toBe(false);
    expect(rows.filter((l) => l === "❯" || l.startsWith("❯ ")).length, JSON.stringify(rows)).toBe(1);
    for (const l of rows) expect(stringWidth(l)).toBeLessThanOrEqual(cols);
    expect(rows[v.cursor.row]!.startsWith(`  ${lead}`)).toBe(true);
  });
}

for (const rowsN of [4, 3]) {
  test(`at 100x${rowsN} the key y still runs the command and the model gets its output`, () => {
    const c = answered.get(`${rowsN}:y`)!;
    expect(c.h.server.requests.length).toBe(2);
    expect(tool(c)).toContain("hi-from-confirm");
    expect(tool(c)).toContain("[exit 0");
  });

  for (const name of ["n", "enter"]) {
    test(`at 100x${rowsN} the key ${name} still refuses and the model gets '[refused by user]'`, () => {
      const c = answered.get(`${rowsN}:${name}`)!;
      expect(c.h.server.requests.length).toBe(2);
      expect(tool(c)).toBe("[refused by user]");
    });
  }

  test(`at 100x${rowsN} the key esc still stops the turn: the command never runs and no second request is made`, () => {
    const c = answered.get(`${rowsN}:esc`)!;
    expect([c.r.exit, c.r.stdout.includes("run this command?")]).toEqual([0, true]);
    expect(c.h.server.requests.length).toBe(1);
    expect(c.r.stdout.includes("hi-from-confirm\n")).toBe(false);
  });
}
