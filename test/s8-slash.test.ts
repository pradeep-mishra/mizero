import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";
import { parts } from "./layout";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "t7");
const cols = 100;
const rows = 30;
const other = "test/other-model";
const need = "● error: /model needs a model name, for example: /model anthropic/claude-opus-5.5";
const steps = [
  { until: "❯ ", send: "hi" },
  { after: 300, send: "\r" },
  { until: "one" },
  { after: 300, send: `/model ${other}` },
  { after: 300, send: "\r" },
  { after: 500, send: "again" },
  { after: 300, send: "\r" },
  { until: "two" },
  { after: 300, send: "/clear" },
  { after: 300, send: "\r" },
  { after: 500, send: "fresh" },
  { after: 300, send: "\r" },
  { until: "three" },
  { after: 300, send: "/model" },
  { after: 300, send: "\r" },
  { after: 500, send: "/exit" },
  { after: 300, send: "\r" },
];
const afterModel = 5;
const beforeClear = 9;
const afterClear = 10;
const afterError = 15;

let h: H;
let r: D;

const dirs = () => {
  const root = join(h.home, ".mizero", "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id)) : [];
};
const read = (dir: string, f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
const journal = (dir?: string) =>
  dir
    ? read(dir, "journal.jsonl").split("\n").flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      })
    : [];
const old = () => dirs().find((d) => read(d, "transcript.json").includes('"hi"'));
const fresh = () => dirs().find((d) => d !== old());
const body = (i: number) => JSON.parse(h.server.requests[i]?.body ?? "{}");
const upto = (m?: number) => {
  const b = Buffer.from(r.stdout);
  return b.subarray(0, m ?? b.length).toString();
};
const view = (i?: number) => {
  const v = screen(upto(i === undefined ? undefined : r.marks[i]), cols, rows);
  while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
  return v;
};
const statusModel = (l: string) => /^(esc to stop · )?[\d.]+k?\/400k · /.exec(l) !== null;

beforeAll(async () => {
  h = await createHarness([{ text: "one" }, { text: "two" }, { text: "three" }]);
  r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, steps, timeoutMs: 25000 });
}, 60000);

afterAll(async () => {
  for (const dir of h ? dirs() : []) {
    const to = join(base, dir.split("/").pop()!);
    mkdirSync(to, { recursive: true });
    for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(to, f));
  }
  await h?.cleanup(base);
}, 30000);

test("every step fired", () => {
  expect(r.marks.length).toBe(steps.length);
});

test("path 6: exactly 3 requests, none carrying a slash command", () => {
  expect(h.server.requests.length).toBe(3);
  expect(h.server.requests.some((q) => /"\/(model|clear|exit)/.test(q.body))).toBe(false);
});

test("path 6 / DL 21: after '/model test/other-model' the status line shows 'test/other-model' as its model field", () => {
  const ls = view(afterModel).lines;
  expect(ls.some((l) => statusModel(l) && l.includes(` · ${other} · `))).toBe(true);
  expect(ls.some((l) => statusModel(l) && l.includes("anthropic/claude-opus-5.5"))).toBe(false);
});

test("path 6: request 2's model is test/other-model and the old meta.json model is test/other-model", () => {
  expect(body(1).model).toBe(other);
  expect(JSON.parse(read(old() ?? "", "meta.json") || "{}").model).toBe(other);
});

test("path 6: /clear keeps scrollback above unchanged and clears no screen", () => {
  const before = view(beforeClear).lines;
  const kept = parts(before).content;
  expect(kept.length).toBeGreaterThan(0);
  expect(statusModel(before.at(-1)!)).toBe(true);
  expect(kept.includes("● two")).toBe(true);
  for (const m of [afterClear, afterError]) expect(parts(view(m).lines).content.slice(0, kept.length)).toEqual(kept);
  expect(/\x1b\[[23]J/.test(Buffer.from(r.stdout).subarray(r.marks[beforeClear], r.marks[afterClear + 1]).toString())).toBe(false);
});

test("path 6: /clear makes a second session folder; old journal ends end done, new one starts with start", () => {
  expect(dirs().length).toBe(2);
  expect(old()).toBeDefined();
  expect(fresh()).toBeDefined();
  expect(journal(old()).at(-1)).toMatchObject({ type: "end", reason: "done" });
  expect(journal(fresh())[0]?.type).toBe("start");
});

test("path 6: request 3 holds only system then user 'fresh' and model test/other-model", () => {
  const b = body(2);
  expect((b.messages ?? []).map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
  expect(b.messages?.[1]?.content).toBe("fresh");
  expect(b.model).toBe(other);
});

test("rule 19: '/model' alone commits one error line naming an example and sends nothing", () => {
  const ls = view(afterError).lines;
  expect(ls.filter((l) => l === need).length).toBe(1);
  expect(ls.filter((l) => l.startsWith("● error:")).length).toBe(1);
  expect(h.server.requests.length).toBe(3);
});

test("path 10: /exit exits 0 restored, no status or input line left, new journal ends end done", () => {
  const v = view();
  expect({ exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible, input: v.lines.includes("❯"), status: v.lines.some((l) => l.includes("/400k")) }).toEqual({
    exit: 0,
    icanon: true,
    echo: true,
    cursorVisible: true,
    input: false,
    status: false,
  });
  expect(journal(fresh()).at(-1)).toMatchObject({ type: "end", reason: "done" });
});
