import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cellStyles, codedRows } from "./pty";
import { bodyBetweenPromptAndStrip, colourBeforeGutter, ESC, evidenceDir, green, hasForeground, openColourAtEnd, runReply, saveRows, seeded, segmentsOf } from "./s22-run";

const cols = 40;
const rows = 40;
const reply = [
  "Intro line.",
  "",
  "```rust",
  "let a = 1; /* open",
  "still */ let b = \"q \\\" x\"; // trail",
  "x /* c */ y",
  "a // cmt don't",
  "let s = \"quoted text\";",
  "let t = \"a\\\\\"b\";",
  "let c = 'z' + foo(2); `tick",
  "more` end",
  "```",
  "",
  "After the fence.",
].join("\n");

type Run = Awaited<ReturnType<typeof runReply>>;
const runs = new Map<string, Run>();
const dir = evidenceDir("stream");
const upToEnd = (run: Run) => Buffer.from(run.out).subarray(0, run.r.marks[4]).toString();
const body = (run: Run, width = cols, height = rows) => bodyBetweenPromptAndStrip(codedRows(upToEnd(run), width, height));
const at = (needle: string, offset = 0) => [...reply.slice(0, reply.indexOf(needle) + offset)].length;
const every = Array.from({ length: [...reply].length - 1 }, (_, i) => i + 1);
const random = (seed: number, count: number) => {
  const next = seeded(seed);
  return Array.from({ length: count }, () => 1 + Math.floor(next() * ([...reply].length - 1)));
};
const named: Record<string, number[]> = {
  "inside a block comment opener": [at("x /* c */", 3)],
  "inside a line comment opener": [at("a // cmt", 3)],
  "after an opening quote": [at('"quoted text"', 1)],
  "after a backslash": [at('"a\\\\"b"', 3)],
};

beforeAll(async () => {
  const jobs: [string, number[] | undefined][] = [["whole", undefined], ["every character", every], ["random 1", random(11, 12)], ["random 2", random(22, 9)], ["random 3", random(33, 15)], ...Object.entries(named)];
  const done = await Promise.all(jobs.map(([name, cuts]) => runReply(name, reply, { cols, rows, cuts, gapMs: 4, timeoutMs: 90000 })));
  done.forEach((run) => runs.set(run.name, run));
}, 420000);

afterAll(async () => {
  for (const run of runs.values()) {
    saveRows(dir, run.name, body(run));
    await run.h.cleanup(dir);
  }
}, 120000);

describe("S22: the same reply cut anywhere ends with the same rows and codes as the reply sent whole", () => {
  test("every run exited 0 with every step fired", () => {
    for (const run of runs.values()) expect([run.name, run.r.exit], run.name).toEqual([run.name, 0]);
  });

  test("the whole reply is coloured as far as the spec says", () => {
    const rowsOfWhole = body(runs.get("whole")!);
    expect(rowsOfWhole.length).toBeGreaterThan(8);
    expect(runs.get("whole")!.out.includes(`${ESC}[90m/* open${ESC}[39m`)).toBe(true);
    expect(runs.get("whole")!.out.includes(green('"quoted text"'))).toBe(true);
  });

  test.each(["every character", "random 1", "random 2", "random 3", ...Object.keys(named)])("%s", (name) => {
    expect(body(runs.get(name)!)).toEqual(body(runs.get("whole")!));
  });

  test("every row of every frame of every run closes its colour and has no colour before a gutter", () => {
    for (const run of runs.values()) for (const segment of segmentsOf(run.out)) {
      expect(openColourAtEnd(segment), `${run.name}: ${JSON.stringify(segment)}`).toBe(false);
      expect(colourBeforeGutter(segment), `${run.name}: ${JSON.stringify(segment)}`).toBe(false);
    }
  });

  test("no colour on the strip or on the text after the closing fence", () => {
    for (const run of runs.values()) {
      const grid = cellStyles(upToEnd(run), cols, rows);
      const last = grid.findLastIndex((cells) => cells.map((c) => c.text).join("").includes("After the fence."));
      expect(last, run.name).toBeGreaterThanOrEqual(0);
      expect(grid[last]!.some((c) => hasForeground(c.style)), run.name).toBe(false);
      for (const cells of grid.slice(last + 1)) expect(cells.some((c) => hasForeground(c.style)), run.name).toBe(false);
    }
  });
});

describe("S22: generated code, 200 seeded blocks over widths 20 to 300 with the risky alphabet", () => {
  const widths = [20, 40, 60, 80, 100, 150, 200, 300];
  const alphabet = ["\"", "'", "`", "\\", "/", "*", "#", "-", "0", "1", "9", "a", "Z", "x", "_", "{", "}", "(", ")", " ", " ", "if", "None", "Some", "\u5b57", "\ud83d\ude00", "//", "/*", "*/", "--", "foo(", "+", "."];
  const blocks = (seed: number, count: number) => {
    const next = seeded(seed);
    return Array.from({ length: count }, (_, k) => {
      const lines = Array.from({ length: 1 + Math.floor(next() * 5) }, () => {
        const line = Array.from({ length: 1 + Math.floor(next() * 30) }, () => alphabet[Math.floor(next() * alphabet.length)]!).join("");
        return line.trimStart().startsWith("```") ? ` ${line}` : line;
      });
      return `\`\`\`\n${lines.join("\n")}\n\`\`\`\n\nafter ${k}`;
    }).join("\n\n");
  };
  const generated = new Map<number, Run>();

  beforeAll(async () => {
    const done = await Promise.all(widths.map((width, i) => runReply(`generated ${width}`, blocks(500 + i, 25), { cols: width, rows: 50, timeoutMs: 90000 })));
    done.forEach((run, i) => generated.set(widths[i]!, run));
  }, 420000);

  afterAll(async () => {
    for (const [width, run] of generated) {
      saveRows(dir, `generated-${width}`, bodyBetweenPromptAndStrip(codedRows(upToEnd(run), width, 50)));
      await run.h.cleanup(dir);
    }
  }, 120000);

  test("every row balances, no colour opens before a gutter, and no code colour is on the strip or after a closing fence", () => {
    expect(generated.size).toBe(widths.length);
    for (const [width, run] of generated) {
      expect(run.r.exit, `width ${width}`).toBe(0);
      for (const segment of segmentsOf(run.out)) {
        expect(openColourAtEnd(segment), `width ${width}: ${JSON.stringify(segment)}`).toBe(false);
        expect(colourBeforeGutter(segment), `width ${width}: ${JSON.stringify(segment)}`).toBe(false);
      }
      const grid = cellStyles(upToEnd(run), width, 50);
      grid.forEach((cells, i) => {
        const text = cells.map((c) => c.text).join("");
        if (/^ {2}after \d+$/.test(text) || /^[\u2500]+$/.test(text)) expect(cells.some((c) => hasForeground(c.style)), `width ${width} row ${i}: ${text}`).toBe(false);
      });
      const strip = grid.slice(grid.findLastIndex((cells) => /^[\u2500]+$/.test(cells.map((c) => c.text).join(""))) - 2);
      for (const cells of strip) expect(cells.some((c) => hasForeground(c.style)), `width ${width} strip`).toBe(false);
    }
  });
});

describe("S22: an unclosed fence", () => {
  let run: Run;
  beforeAll(async () => {
    run = await runReply("unclosed", "Intro.\n\n```\nlet a = 1 // c\nfoo(\"open", { cols: 100, rows: 30 });
  }, 120000);
  afterAll(async () => {
    if (!run) return;
    saveRows(dir, "unclosed", bodyBetweenPromptAndStrip(codedRows(upToEnd(run), 100, 30)));
    await run.h.cleanup(dir);
  }, 60000);

  test("stays coloured as far as it went and leaves a clean strip", () => {
    expect(run.r.exit).toBe(0);
    expect(run.out.includes(green('"open'))).toBe(true);
    const grid = cellStyles(upToEnd(run), 100, 30);
    const strip = grid.slice(grid.findLastIndex((cells) => /^[\u2500]+$/.test(cells.map((c) => c.text).join(""))) - 2);
    for (const cells of strip) expect(cells.some((c) => hasForeground(c.style))).toBe(false);
  });
});
