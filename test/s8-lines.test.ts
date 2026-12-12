import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Run = { h: H; r: D; steps: object[] };

const base = join(".ril", "evidence", "S8", process.env.EVIDENCE_VERSION ?? "local", "t9");
const cols = 100;
const rowsN = 30;
const bin = process.env.MIZERO_BIN!;
const auth401: Step = { status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}' };
const exitKeys = [
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];

const parse = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const sessionsRoot = (h: H) => join(h.home, ".mizero", "sessions");
const folders = (h: H) => (existsSync(sessionsRoot(h)) ? readdirSync(sessionsRoot(h)).filter((n) => statSync(join(sessionsRoot(h), n)).isDirectory()).sort() : []);
const journal = (h: H, id: string) => read(join(sessionsRoot(h), id, "journal.jsonl")).split("\n").filter(Boolean).map(parse);
const meta = (h: H, id: string) => parse(read(join(sessionsRoot(h), id, "meta.json"))) ?? {};
const upto = (r: D, m?: number) => {
  const b = Buffer.from(r.stdout);
  return b.subarray(0, m ?? b.length).toString();
};
const view = (r: D, i?: number) => {
  const v = screen(upto(r, i === undefined ? undefined : r.marks[i]), cols, rowsN);
  while (v.lines.length && v.lines[v.lines.length - 1] === "") v.lines.pop();
  return v;
};
const errorLines = (lines: string[]) => lines.filter((l) => l.startsWith("● error:"));
const errorBlocks = (lines: string[]) =>
  lines.flatMap((l, i) => {
    if (!l.startsWith("● error:")) return [];
    const rest: string[] = [];
    for (let j = i + 1; j < lines.length && /^ {2}\S/.test(lines[j]!); j++) rest.push(lines[j]!.trim());
    return [{ at: i, rows: [l, ...lines.slice(i + 1, i + 1 + rest.length)], text: [l.slice(2), ...rest].join(" ").replace(/\s+/g, " "), above: lines[i - 1], below: lines[i + 1 + rest.length] }];
  });
const said = (s: string) => s.replace(/\s+/g, " ").trim();
const lastLine = (s: string) => s.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
const endsWithOneEnd = (js: any[]) => {
  const tail = js.slice(js.map((x) => x?.type).lastIndexOf("start"));
  return tail.length > 1 && tail.filter((x) => x?.type === "end").length === 1 && tail.at(-1)?.type === "end";
};
const restored = (r: D) => {
  const v = view(r);
  return { exit: r.exit, icanon: r.icanon, echo: r.echo, cursorVisible: v.cursorVisible, input: v.lines.includes("❯") };
};
const ok = { exit: 0, icanon: true, echo: true, cursorVisible: true, input: false };

async function tui(h: H, pre: string[], args: string[], steps: object[], timeoutMs = 20000): Promise<Run> {
  const r = await drive(h, { bin: "env", args: [...pre, "TERM=xterm-256color", bin, ...args], cols, rows: rowsN, steps: steps as any, timeoutMs });
  return { h, r, steps };
}

async function resumeRun() {
  const h = await createHarness([{ toolCalls: [{ id: "a1", name: "bash", arguments: JSON.stringify({ command: "true", description: "Do nothing" }) }] }, { text: "A done." }]);
  const p = await h.run(["-p", "first"], { timeoutMs: 15000 });
  const [id] = folders(h);
  writeFileSync(join(sessionsRoot(h), "zzzz-notes.txt"), "notes");
  writeFileSync(join(sessionsRoot(h), "99999999-999999-ffff"), "");
  const run = await tui(h, [], ["--resume", "--model", "test/resumed"], [{ until: "❯ " }, { after: 300 }, ...exitKeys]);
  return { ...run, id: id ?? "none", pStatus: p.status };
}

async function authRun() {
  const hh = await createHarness([auth401]);
  const headless = await hh.run(["-p", "hi"], { timeoutMs: 15000 });
  const h = await createHarness([auth401, { text: "fine" }]);
  const run = await tui(h, [], [], [
    { until: "❯ ", send: "hi" },
    { after: 300, send: "\r" },
    { until: "error:" },
    { after: 300, send: "again" },
    { after: 300, send: "\r" },
    { until: "fine" },
    ...exitKeys,
  ]);
  return { ...run, hh, line: lastLine(headless.stderr) };
}

async function noKeyRun() {
  const hh = await createHarness([]);
  writeFileSync(join(hh.home, ".mizero", "config.json"), JSON.stringify({ baseURL: hh.server.url }));
  const headless = await hh.run(["-u", "MIZERO_API_KEY", bin, "-p", "hi"], { bin: "/usr/bin/env", timeoutMs: 15000 });
  const h = await createHarness([]);
  writeFileSync(join(h.home, ".mizero", "config.json"), JSON.stringify({ baseURL: h.server.url }));
  const run = await tui(h, ["-u", "MIZERO_API_KEY"], [], [{ until: "❯ ", send: "hi" }, { after: 300, send: "\r" }, { until: "MIZERO_API_KEY" }, ...exitKeys]);
  return { ...run, hh, line: lastLine(headless.stderr) };
}

async function diesRun() {
  const h = await createHarness([...Array.from({ length: 5 }, () => ({ text: "partial reply text", close: true })), { text: "back" }]);
  return tui(
    h,
    [],
    [],
    [{ until: "❯ ", send: "hi" }, { after: 300, send: "\r" }, { until: "error:" }, { after: 300, send: "again" }, { after: 300, send: "\r" }, { until: "back" }, ...exitKeys],
    40000,
  );
}

let RS: Awaited<ReturnType<typeof resumeRun>>;
let AU: Awaited<ReturnType<typeof authRun>>;
let NK: Awaited<ReturnType<typeof noKeyRun>>;
let DI: Run;

beforeAll(async () => {
  [RS, AU, NK, DI] = await Promise.all([resumeRun(), authRun(), noKeyRun(), diesRun()]);
}, 120000);

afterAll(async () => {
  const bad: string[] = [];
  const save = async (name: string, h: H | undefined, id = h && folders(h)[0]) => {
    if (!h) return;
    const out = join(base, name);
    mkdirSync(out, { recursive: true });
    if (id) for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(sessionsRoot(h), id, f))) copyFileSync(join(sessionsRoot(h), id, f), join(out, f));
    await h.cleanup(out).catch(() => bad.push(name));
  };
  await save("resume", RS?.h, RS?.id);
  await save("auth", AU?.h);
  await save("auth-headless", AU?.hh);
  await save("nokey", NK?.h);
  await save("nokey-headless", NK?.hh);
  await save("dies", DI?.h);
  if (bad.length) throw new Error(`cleanup failed: ${bad.join(",")}`);
}, 60000);

test("every step fired in each run", () => {
  expect([RS, AU, NK, DI].map((x) => x.r.marks.length)).toEqual([RS, AU, NK, DI].map((x) => x.steps.length));
});

test("path 8 / DL 31: the first committed line is the dim 'resumed session <id> · 2 turns · <cwd>' row with the -p run's id, cut to one row, the first content row, then only blank rows, then the strip", () => {
  const prefix = `resumed session ${RS.id} · 2 turns · `;
  const full = prefix + realpathSync(RS.h.work);
  const v = view(RS.r, 1).lines;
  expect(RS.pStatus).toBe(0);
  expect(v[0] === full || (v[0]!.startsWith(prefix) && v[0]!.endsWith("…") && full.startsWith(v[0]!.slice(0, -1)))).toBe(true);
  expect(v).toHaveLength(30);
  expect(v.slice(1, 26).every((l) => l === "")).toBe(true);
  expect(/^─+$/.test(v[26]!)).toBe(true);
  expect(v[27]).toBe("❯");
  expect(/^─+$/.test(v[28]!)).toBe(true);
  expect(v[29]!.includes("test/resumed ·")).toBe(true);
  expect(upto(RS.r).includes(`\x1b[2mresumed session ${RS.id}`)).toBe(true);
});

test("resume ignores stray files, reuses the -p session and saves meta.model from --model before any send", () => {
  expect(folders(RS.h)).toEqual([RS.id]);
  expect(RS.h.server.requests.length).toBe(2);
  expect(meta(RS.h, RS.id).model).toBe("test/resumed");
});

test("resume: /exit exits 0 restored and the journal ends with one end row", () => {
  expect(restored(RS.r)).toEqual(ok);
  const js = journal(RS.h, RS.id);
  expect([js.filter((x) => x?.type === "start").length, endsWithOneEnd(js)]).toEqual([2, true]);
});

test("path 9 / DL 28: a 401 gives one committed '● error: …' block with a blank row around it, bold red 'error:', the headless text, no stack, no key", () => {
  const v = view(AU.r).lines;
  expect(AU.line.startsWith("error: ")).toBe(true);
  expect(errorLines(v).length).toBe(1);
  const [b] = errorBlocks(v);
  expect([b?.text, b?.above, b?.below]).toEqual([said(AU.line), "", ""]);
  const sgr = /((?:\x1b\[[\d;]*m)+)error:/.exec(AU.r.stdout)?.[1] ?? "";
  const codes = [...sgr.matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => m[1].split(";"));
  expect([codes.includes("1"), codes.includes("31")]).toEqual([true, true]);
  expect(AU.r.stdout.includes("    at ")).toBe(false);
  expect(AU.r.stdout.includes(AU.h.canary)).toBe(false);
});

test("401: journal holds error {kind: auth, status: 401}, then 'again' gets 'fine', journal ends with one end row", () => {
  const [id] = folders(AU.h);
  const js = journal(AU.h, id ?? "none");
  expect(js.some((x) => x?.type === "error" && x.kind === "auth" && x.status === 401)).toBe(true);
  const v = view(AU.r).lines;
  expect(AU.h.server.requests.length).toBe(2);
  expect(v.lastIndexOf("● fine")).toBeGreaterThan(errorBlocks(v)[0]!.at);
  expect(endsWithOneEnd(js)).toBe(true);
  expect(AU.r.exit).toBe(0);
});

test("missing key: the TUI opens, 'hi' commits one '● error: …' block equal to headless's text naming the config file and MIZERO_API_KEY, no request, /exit exits 0", () => {
  const first = view(NK.r, 0).lines;
  expect([first.some((l) => l.includes("/400k")), first.includes("❯")]).toEqual([true, true]);
  expect([NK.line.includes("~/.mizero/config.json"), NK.line.includes("MIZERO_API_KEY")]).toEqual([true, true]);
  const v = view(NK.r).lines;
  expect(errorLines(v).length).toBe(1);
  expect(errorBlocks(v)[0]?.text).toBe(said(NK.line));
  expect(NK.h.server.requests.length).toBe(0);
  expect(restored(NK.r)).toEqual(ok);
  for (const id of folders(NK.h)) expect(endsWithOneEnd(journal(NK.h, id))).toBe(true);
});

test("break-it server dies: the partial rows shown stay with a dim 'retrying (attempt N)' row each, then one '● error: stream interrupted after 5 tries; ...' block, 'again' gets 'back'", () => {
  const v = view(DI.r).lines;
  const errs = errorBlocks(v);
  expect(errs.length).toBe(1);
  expect(errs[0]?.text.startsWith("error: stream interrupted after 5 tries; ")).toBe(true);
  expect(errs[0]?.above).toBe("");
  expect(v.filter((l) => l.trim().startsWith("retrying (attempt")).map((l) => l.trim())).toEqual([2, 3, 4, 5].map((n) => `retrying (attempt ${n})`));
  expect(v.lastIndexOf("● partial reply text")).toBeLessThan(errs[0]!.at);
  expect(v.slice(errs[0]!.at).some((l) => l.includes("partial"))).toBe(false);
  expect(v.lastIndexOf("● back")).toBeGreaterThan(errs[0]!.at);
  expect(DI.h.server.requests.length).toBe(6);
  expect(DI.r.exit).toBe(0);
});

test("server dies: journal holds error {kind: retryable} and ends with one end row", () => {
  const [id] = folders(DI.h);
  const js = journal(DI.h, id ?? "none");
  expect(js.some((x) => x?.type === "error" && x.kind === "retryable")).toBe(true);
  expect(endsWithOneEnd(js)).toBe(true);
});
