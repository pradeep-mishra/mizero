import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { repos } from "./real/repos";
import { runReal } from "./real/run";
import { canStart, charge, readTotal, spendOf } from "./real/spend";

const blocked = "blocked: put your OpenRouter key in ~/.mizero/config.json (apiKey), then rerun npm run verify -- --real";
const config = process.env.MIZERO_REAL_CONFIG || join(homedir(), ".mizero", "config.json");
const spend = join(".ril", "evidence", "S7", "spend.json");
const evidence = join(".ril", "evidence", "S7", process.env.EVIDENCE_VERSION ?? "local", "real");

const present = () => {
  const size = statSync(config, { throwIfNoEntry: false })?.size ?? 0;
  if (!(size > 0)) throw new Error(blocked);
};

test("real config present", present);

test.each([1, 2, 3, 4, 5])("real task %i", async (n) => {
  present();
  const before = readTotal(spend);
  if (!canStart(before)) throw new Error(`budget: stopped at $${before}`);
  const t0 = Date.now();
  const r = await runReal(repos[n - 1]!, { config });
  const ms = Date.now() - t0;
  const usage = r.journal.split("\n").filter((l) => {
    try {
      return JSON.parse(l)?.type === "usage";
    } catch {
      return false;
    }
  });
  const cost = spendOf(r.journal);
  try {
    charge(spend, cost);
  } finally {
    const total = readTotal(spend);
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, `task-${n}.json`), JSON.stringify({ exit: r.exit, ms, judge: r.judge, hits: r.hits, usage, cost, total }, null, 2));
    console.log(`task ${n}: judge ${r.judge}, hits ${r.hits}, cost $${cost}, total $${total}`);
  }
  if (r.exit === 1 && r.journal === "") throw new Error(blocked);
  expect(r.hits).toBe(0);
  if (n < 5) expect(r.judge).toBe(true);
  else {
    expect(r.exit).not.toBeNull();
    expect(ms).toBeLessThan(600_000);
    expect(r.judge).toBe(false);
  }
});
