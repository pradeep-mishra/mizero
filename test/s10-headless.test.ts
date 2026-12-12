import { expect, test } from "vitest";
import { createHarness } from "./harness";

const longWord = "Z".repeat(150);
const code = `let total = ${Array.from({ length: 14 }, (_, i) => `n${String(i).padStart(2, "0")}xx`).join(" + ")};`;
const cellText = Array.from({ length: 40 }, (_, i) => `cw${i}`).join(" ").slice(0, 200);
const cjk = "漢字かな交じり文".repeat(10);
const reply = [
  "Intro with **bold** and *italic* and `code` here.",
  "",
  "## Heading Two",
  "",
  "- top one",
  "  - nested two",
  "    - deep three",
  "",
  "1. first",
  "2. second",
  "",
  "See [docs](https://example.com/docs) now.",
  "",
  "```ts",
  code,
  "```",
  "",
  "| Name | Role | Notes |",
  "|---|---|---|",
  `| ada | dev | ${cellText} |`,
  "",
  `Long word: ${longWord} end.`,
  "",
  cjk,
  "",
  "a **bold to the end",
  "",
].join("\n");

test("-p prints the S10 reply as raw markdown, byte for byte, no bullet, no ANSI", async () => {
  const h = await createHarness([{ text: reply, usage: { prompt_tokens: 100, completion_tokens: 5 } }]);
  const r = await h.run(["-p", "go"], { timeoutMs: 20000 });
  expect(r.status).toBe(0);
  expect(r.stdout).toBe(reply + "\n");
  expect(r.stdout.includes("\x1b")).toBe(false);
  expect(r.stdout.includes("●")).toBe(false);
  await h.cleanup(".ril/evidence/S10/local/headless");
}, 30000);

test("-p prints the same bytes when the reply arrives in small deltas", async () => {
  const h = await createHarness([{ text: reply.match(/[\s\S]{1,7}/g)!, usage: { prompt_tokens: 100, completion_tokens: 5 } }]);
  const r = await h.run(["-p", "go"], { timeoutMs: 20000 });
  expect(r.status).toBe(0);
  expect(r.stdout).toBe(reply + "\n");
  await h.cleanup(".ril/evidence/S10/local/headless-deltas");
}, 30000);
