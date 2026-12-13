import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";
import { drive, screen } from "./pty";

type H = Awaited<ReturnType<typeof createHarness>>;
type D = Awaited<ReturnType<typeof drive>>;
type Kind = "read" | "search" | "shell";
type Case = { commands: string[]; want?: string };

const base = join(".ril", "evidence", "S9", process.env.EVIDENCE_VERSION ?? "local", "t1", "classes");
const cols = 100;
const rows = 46;

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const pools: Record<string, string[]> = {
  read: ["cat f", "cat a b", "head -n 3 f", "tail f", "sed -n 1,5p f", "less f", "bat f", "  cat f", "cat a | grep b", "cat f | wc -l", "head f | sed s/a/b/"],
  search: ["grep x f", "rg x .", "find . -name x", "fd x", "ls", "ls -la", "grep -r x . | head", "  ls"],
  shell: ["sed -i s/a/b/ f", "echo hi", "true", "cd sub && cat f", "FOO=1 cat f", "sed s/a/b/ f", "printf x", "catx f", "grepx x", "echo cat | cat"],
  odd: ["", "   ", "\x1b[31mcat a", "cat a\necho b"],
};
const pool = [...pools.read!, ...pools.search!, ...pools.shell!, ...pools.odd!, ...pools.read!, ...pools.search!, ...pools.shell!];

const classOf = (command: string): Kind => {
  if (/[\x00-\x1f\x7f]/.test(command) || !command.trim()) return "shell";
  const [first = "", second = ""] = command.split("|")[0]!.trim().split(/\s+/);
  if (["cat", "head", "tail", "less", "bat"].includes(first) || (first === "sed" && second === "-n")) return "read";
  if (["grep", "rg", "find", "fd", "ls"].includes(first)) return "search";
  return "shell";
};

const verbs: Record<Kind, string> = { read: "read", search: "searched", shell: "ran" };
const nouns: Record<Kind, [string, string]> = { read: ["file", "files"], search: ["pattern", "patterns"], shell: ["shell command", "shell commands"] };

const oracle = (commands: string[]) => {
  const counts = new Map<Kind, number>();
  for (const command of commands) counts.set(classOf(command), (counts.get(classOf(command)) ?? 0) + 1);
  const text = [...counts].map(([kind, n]) => `${verbs[kind]} ${n} ${nouns[kind][n === 1 ? 0 : 1]}`).join(", ");
  return `  ${text[0]!.toUpperCase()}${text.slice(1)}`;
};

const fixed: Case[] = [
  { commands: ["head f", "tail f", "sed -n 1,5p f", "less f", "bat f"], want: "  Read 5 files" },
  { commands: ["rg x .", "find . -name x", "fd x", "ls"], want: "  Searched 4 patterns" },
  { commands: ["sed -i s/a/b/ f", "npm test", "echo hi"], want: "  Ran 3 shell commands" },
  { commands: ["cat a | grep b"], want: "  Read 1 file" },
  { commands: ["grep x f"], want: "  Searched 1 pattern" },
  { commands: ["npm test"], want: "  Ran 1 shell command" },
  { commands: ["cd sub && cat f", "FOO=1 cat f"], want: "  Ran 2 shell commands" },
  { commands: ["echo a", "cat f", "grep x f", "echo b"], want: "  Ran 2 shell commands, read 1 file, searched 1 pattern" },
];

const random = seeded(90210);
const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]!;
const generated: Case[] = Array.from({ length: 200 }, () => ({ commands: Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(pool)) }));
const cases = [...fixed, ...generated];

const steps = [
  { until: "❯ ", after: 400 },
  { send: "go" },
  { after: 300, send: "\r" },
  { until: "zzend", after: 600 },
  { after: 300, send: "/exit" },
  { after: 300, send: "\r" },
];

let h: H;
let r: D;
let lines: string[];

beforeAll(async () => {
  const script: Step[] = cases.map(({ commands }, i) => ({
    text: `c${i}`,
    toolCalls: commands.map((command, j) => ({ id: `call_${i}_${j}`, name: "bash", arguments: JSON.stringify({ command, description: "step" }) })),
  }));
  h = await createHarness([...script, { text: "zzend" }]);
  r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols, rows, steps, timeoutMs: 170000 });
  lines = screen(r.stdout, cols, rows).lines;
}, 200000);

afterAll(async () => {
  const root = join(h.home, ".mizero", "sessions");
  const dir = existsSync(root) ? readdirSync(root).map((id) => join(root, id))[0] : undefined;
  if (dir) {
    mkdirSync(base, { recursive: true });
    for (const f of ["transcript.json", "journal.jsonl", "meta.json"]) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(base, f));
  }
  await h?.cleanup(base);
}, 60000);

const rowsOfRun = (i: number) => {
  const from = lines.indexOf(`● c${i}`);
  const to = lines.indexOf(i + 1 < cases.length ? `● c${i + 1}` : "● zzend");
  expect(from, `run ${i} block`).toBeGreaterThanOrEqual(0);
  expect(to, `run ${i} next block`).toBeGreaterThan(from);
  return lines.slice(from + 1, to).filter((l) => l !== "");
};

test("every step fired and mizero exited 0", () => {
  expect([r.marks.length, r.exit]).toEqual([steps.length, 0]);
});

for (const [i, { commands, want }] of fixed.entries())
  test(`path 2: ${JSON.stringify(commands)} gives exactly one row ${JSON.stringify(want)}`, () => {
    expect(rowsOfRun(i)).toEqual([want]);
  });

test("gen-summary: 200 seeded runs each leave one summary row whose classes, counts, plurals and order match the first-word rule", () => {
  expect(generated.length).toBe(200);
  for (const [i, { commands }] of generated.entries()) {
    const at = fixed.length + i;
    expect(rowsOfRun(at), JSON.stringify(commands)).toEqual([oracle(commands)]);
  }
});

test("gen-summary: the counts in each generated row add up to the calls in its run", () => {
  for (const [i, { commands }] of generated.entries()) {
    const [row] = rowsOfRun(fixed.length + i);
    const total = [...row!.matchAll(/\b(\d+) (?:files?|patterns?|shell commands?)\b/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    expect(total, JSON.stringify(commands)).toBe(commands.length);
  }
});

test("no tool command or description text reaches scrollback", () => {
  expect(lines.filter((l) => l.startsWith("  $ ") || l.includes("[exit")).length).toBe(0);
  expect(lines.join("\n")).not.toContain("npm test");
});
