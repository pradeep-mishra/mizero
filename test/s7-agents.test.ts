import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHarness } from "./harness";

const evidence = join(".ril", "evidence", "S7", process.env.EVIDENCE_VERSION ?? "local", "t2-agents");
const cases = ["base", "both", "big", "cwd", "home", "empty", "binary", "bom"] as const;
type Out = { status: number | null; requests: number; sys: string };
const out = {} as Record<(typeof cases)[number], Out>;
const tag = (p: string) => `${p}-${randomBytes(6).toString("hex")}`;
const t = { bothCwd: tag("CWD"), bothHome: tag("HOME"), big: randomBytes(10000).toString("hex"), cwd: tag("CWD"), home: tag("HOME"), bom: tag("BOM") };
let h: Awaited<ReturnType<typeof createHarness>>;

const at = (s: string, x: string) => s.indexOf(x);

beforeAll(async () => {
  h = await createHarness(cases.map(() => ({ text: "Done." })));
  const cwdFile = join(h.work, "AGENTS.md");
  const homeFile = join(h.home, ".mizero", "AGENTS.md");
  const sessions = join(h.home, ".mizero", "sessions");
  const list = () => (existsSync(sessions) ? readdirSync(sessions) : []);
  const setup: Record<(typeof cases)[number], () => void> = {
    base: () => {},
    both: () => {
      writeFileSync(cwdFile, t.bothCwd);
      writeFileSync(homeFile, t.bothHome);
    },
    big: () => writeFileSync(cwdFile, t.big),
    cwd: () => writeFileSync(cwdFile, t.cwd),
    home: () => writeFileSync(homeFile, t.home),
    empty: () => writeFileSync(cwdFile, ""),
    binary: () => writeFileSync(cwdFile, Buffer.from(Array.from({ length: 256 }, (_, i) => i))),
    bom: () => writeFileSync(cwdFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(t.bom)])),
  };
  for (const c of cases) {
    rmSync(cwdFile, { force: true });
    rmSync(homeFile, { force: true });
    setup[c]();
    const before = new Set(list());
    const n = h.server.requests.length;
    const r = await h.run(["-p", "say done"], { timeoutMs: 15000 });
    const sid = list().find((s) => !before.has(s));
    const req = h.server.requests[n];
    const body = req ? JSON.parse(req.body) : {};
    const content = body.messages?.[0]?.content;
    const raw = typeof content === "string" ? content : JSON.stringify(content ?? "");
    out[c] = { status: r.status, requests: h.server.requests.length - n, sys: sid ? raw.split(sid).join("<sid>") : raw };
  }
  rmSync(cwdFile, { force: true });
  rmSync(homeFile, { force: true });
}, 180000);

afterAll(async () => {
  await h.cleanup(evidence);
});

test("base: neither file, exit 0, one request, system message B", () => {
  expect(out.base.status).toBe(0);
  expect(out.base.requests).toBe(1);
  expect(out.base.sys.length).toBeGreaterThan(0);
});

test("both: B is a prefix, cwd text then home text, both after B", () => {
  const s = out.both.sys;
  const b = out.base.sys.length;
  expect(out.both.status).toBe(0);
  expect(s.startsWith(out.base.sys)).toBe(true);
  expect(at(s, t.bothCwd)).toBeGreaterThanOrEqual(b);
  expect(at(s, t.bothHome)).toBeGreaterThanOrEqual(b);
  expect(at(s, t.bothCwd) < at(s, t.bothHome)).toBe(true);
});

test("big: a 20,000-byte cwd AGENTS.md arrives whole", () => {
  expect(out.big.status).toBe(0);
  expect(t.big.length).toBe(20000);
  expect(out.big.sys.startsWith(out.base.sys)).toBe(true);
  expect(out.big.sys.includes(t.big)).toBe(true);
});

test("cwd only: only the cwd text appended", () => {
  const s = out.cwd.sys;
  expect(out.cwd.status).toBe(0);
  expect(s.startsWith(out.base.sys)).toBe(true);
  expect(at(s, t.cwd)).toBeGreaterThanOrEqual(out.base.sys.length);
  expect(s.includes(t.home)).toBe(false);
});

test("home only: only the home text appended", () => {
  const s = out.home.sys;
  expect(out.home.status).toBe(0);
  expect(s.startsWith(out.base.sys)).toBe(true);
  expect(at(s, t.home)).toBeGreaterThanOrEqual(out.base.sys.length);
  expect(s.includes(t.cwd)).toBe(false);
});

test("empty: 0-byte cwd AGENTS.md, exit 0, system message equals B", () => {
  expect(out.empty.status).toBe(0);
  expect(out.empty.requests).toBe(1);
  expect(out.empty.sys.length).toBe(out.base.sys.length);
  expect(out.empty.sys === out.base.sys).toBe(true);
});

test("binary: 256 bytes 0x00 to 0xff, exit 0, one request", () => {
  expect(out.binary.status).toBe(0);
  expect(out.binary.requests).toBe(1);
});

test("bom: leading EF BB BF, exit 0, text appears", () => {
  expect(out.bom.status).toBe(0);
  expect(out.bom.sys.includes(t.bom)).toBe(true);
});
