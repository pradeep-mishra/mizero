import type { Step } from "../fake-server";

export type Signal = "SIGINT" | "SIGTERM";

export type Case = {
  name: string;
  steps: Step[];
  args: string[];
  cacheControl?: boolean;
  noKey?: boolean;
  signal?: { name: Signal; when: "request" | "tool" };
  reader?: string;
  slowReplyMs?: number;
};

const bash = (id: string, command: string): Step => ({ toolCalls: [{ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a shell command" }) }] });
const failure = (status: number, retryAfter?: string): Step => ({ status, headers: retryAfter === undefined ? undefined : { "retry-after": retryAfter }, body: '{"error":{"message":"server error"}}' });
const rejected = (status: number): Step => ({ status, body: '{"error":{"message":"invalid message"}}' });
const fiveTimes = (step: () => Step) => Array.from({ length: 5 }, step);
const pieces = ["a\n", "b\n", "c\n", "d\n", "e\n"];
const slow: Step = { text: "late answer", delayMs: 10000 };
const prompt = ["-p", "count files here"];

export const cases: Case[] = [
  { name: "success with a tool call", steps: [bash("call_ls", "ls | wc -l"), { text: "There are 3 files." }], args: prompt },
  { name: "success with a tool call as --json", steps: [bash("call_ls", "ls | wc -l"), { text: "There are 3 files." }], args: [...prompt, "--json"] },
  { name: "tool seconds as JavaScript writes them", steps: [bash("call_sl", "sleep 0.25"), { text: "slept" }], args: [...prompt, "--json"] },
  { name: "cacheControl true", steps: [bash("call_ls", "ls | wc -l"), { text: "done" }], args: prompt, cacheControl: true },
  { name: "cacheControl false", steps: [bash("call_ls", "ls | wc -l"), { text: "done" }], args: prompt, cacheControl: false },
  { name: "usage error: --model alone", steps: [], args: ["--model"] },
  { name: "usage error: --model -x", steps: [], args: ["--model", "-x"] },
  { name: "usage error: --confirm with -p", steps: [], args: ["-p", "x", "--confirm"] },
  { name: "usage error: -p with no prompt", steps: [], args: ["-p"] },
  { name: "usage error: -p with a prompt starting with a dash", steps: [], args: ["-p", "-x"] },
  { name: "usage error: unknown flag with -p", steps: [], args: ["-p", "go", "-x"] },
  { name: "--version extra", steps: [], args: ["--version", "extra"] },
  { name: "usage error: unknown flag without -p", steps: [], args: ["--nope"] },
  { name: "401", steps: [{ status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}' }], args: prompt },
  { name: "401 as --json", steps: [{ status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}' }], args: [...prompt, "--json"] },
  { name: "403", steps: [{ status: 403, body: '{"error":{"message":"forbidden"}}' }], args: prompt },
  { name: "500 with retry-after 1 then success", steps: [failure(500, "1"), { text: "back" }], args: prompt },
  { name: "500 with retry-after 2 then success as --json", steps: [failure(500, "2"), { text: "back" }], args: [...prompt, "--json"] },
  { name: "always 500", steps: fiveTimes(() => failure(500, "0")), args: prompt },
  { name: "always 500 as --json", steps: fiveTimes(() => failure(500, "0")), args: [...prompt, "--json"] },
  { name: "no key", steps: [], args: prompt, noKey: true },
  { name: "SIGINT during a slow reply", steps: [slow], args: prompt, signal: { name: "SIGINT", when: "request" } },
  { name: "SIGINT during a tool call", steps: [bash("call_w", "__MARKER__")], args: prompt, signal: { name: "SIGINT", when: "tool" } },
  { name: "SIGTERM during a tool call", steps: [bash("call_w", "__MARKER__")], args: prompt, signal: { name: "SIGTERM", when: "tool" } },
  { name: "closed stdout: plain into true", steps: [{ text: pieces, gapMs: 200, split: [70, 140, 210, 280, 350] }], args: ["-p", "go"], reader: "true" },
  { name: "closed stdout: plain into head -c 1", steps: [{ text: pieces, gapMs: 200, split: [70, 140, 210, 280, 350] }], args: ["-p", "go"], reader: "head -c 1 >/dev/null" },
  { name: "closed stdout: --json into head -c 1", steps: [{ text: pieces, gapMs: 200, split: [70, 140, 210, 280, 350] }], args: ["-p", "go", "--json"], reader: "head -c 1 >/dev/null" },
  { name: "closed stdout: --json 401 into head -c 1", steps: [{ status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}' }], args: ["-p", "go", "--json"], reader: "head -c 1 >/dev/null" },
  { name: "closed stdout: --json always 500 into head -c 1", steps: fiveTimes(() => failure(500, "1")), args: ["-p", "go", "--json"], reader: "head -c 1 >/dev/null" },
  { name: "400 after a tool call restores the last good transcript", steps: [bash("call_ls", "ls | wc -l"), rejected(400), { text: "Recovered fine." }], args: prompt },
  { name: "422 after a tool call restores the last good transcript as --json", steps: [bash("call_ls", "ls | wc -l"), rejected(422), { text: "Recovered fine." }], args: [...prompt, "--json"] },
  { name: "stream split mid-line", steps: [{ text: "Split reply across chunks.", split: Array.from({ length: 80 }, (_, i) => (i + 1) * 3) }], args: prompt },
];
