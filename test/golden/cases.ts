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
  keptMessage?: boolean;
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
  { name: "SIGINT during a slow reply", steps: [slow], args: prompt, signal: { name: "SIGINT", when: "request" }, keptMessage: true },
  { name: "SIGTERM during a slow reply", steps: [slow], args: prompt, signal: { name: "SIGTERM", when: "request" }, keptMessage: true },
  { name: "SIGINT during a tool call", steps: [bash("call_w", "__MARKER__")], args: prompt, signal: { name: "SIGINT", when: "tool" } },
  { name: "SIGTERM during a tool call", steps: [bash("call_w", "__MARKER__")], args: prompt, signal: { name: "SIGTERM", when: "tool" } },
  { name: "closed stdout: plain into true", steps: [{ text: pieces, gapMs: 200, split: [70, 140, 210, 280, 350] }], args: ["-p", "go"], reader: "true" },
  { name: "closed stdout: plain into head -c 1", steps: [{ text: pieces, gapMs: 200, split: [70, 140, 210, 280, 350] }], args: ["-p", "go"], reader: "head -c 1 >/dev/null" },
  { name: "closed stdout: --json into head -c 1", steps: [{ text: pieces, gapMs: 200, split: [70, 140, 210, 280, 350] }], args: ["-p", "go", "--json"], reader: "head -c 1 >/dev/null", keptMessage: true },
  { name: "closed stdout: --json 401 into head -c 1", steps: [{ status: 401, body: '{"error":{"message":"No auth credentials found","code":401}}' }], args: ["-p", "go", "--json"], reader: "head -c 1 >/dev/null" },
  { name: "closed stdout: --json always 500 into head -c 1", steps: fiveTimes(() => failure(500, "1")), args: ["-p", "go", "--json"], reader: "head -c 1 >/dev/null", keptMessage: true },
  { name: "400 after a tool call restores the last good transcript", steps: [bash("call_ls", "ls | wc -l"), rejected(400), { text: "Recovered fine." }], args: prompt },
  { name: "422 after a tool call restores the last good transcript as --json", steps: [bash("call_ls", "ls | wc -l"), rejected(422), { text: "Recovered fine." }], args: [...prompt, "--json"] },
  { name: "stream split mid-line", steps: [{ text: "Split reply across chunks.", split: Array.from({ length: 80 }, (_, i) => (i + 1) * 3) }], args: prompt },
];

export type Mutation = "break transcript.json" | "break both transcripts" | "unreadable meta.json" | "config.json is a folder" | "session folder read-only" | "meta.json reordered with an unknown key";

export type FileRun = { args: string[]; env?: Record<string, string>; unsetKey?: boolean; before?: Mutation };

export type FileCase = { name: string; steps: Step[]; runs: FileRun[]; config?: Record<string, unknown> | string; dirs?: string[]; parseMessage?: boolean };

const usage = (prompt_tokens: number, completion_tokens: number) => ({ prompt_tokens, completion_tokens });
const calls = (...list: [string, string, number?][]): Step => ({
  toolCalls: list.map(([id, command, timeout]) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Run a shell command", ...(timeout ? { timeout_s: timeout } : {}) }) })),
  usage: usage(1200, 40),
});
const go = ["-p", "go"];
const standard = { baseURL: "__URL__", apiKey: "__KEY__", cacheControl: false };
const answered: Step[] = [{ text: "first answer", usage: usage(900, 12) }, { text: "second answer", usage: usage(1500, 9) }];
const editLastMessage = `python3 -c "import json,os;p=os.environ['MIZERO_SESSION']+'/transcript.json';m=json.load(open(p));m[0]['content']='go, edited';json.dump(m,open(p,'w'),indent=2)"`;

export const fileCases: FileCase[] = [
  {
    name: "session files: two calls in one step, cd, a non-zero exit, a timeout kill, usage",
    steps: [calls(["call_a", "mkdir -p sub && cd sub && printf 'one\\ntwo\\n'"], ["call_b", "echo err >&2; exit 3"]), calls(["call_c", "sleep 5", 1]), { text: "All done.", usage: usage(2600, 30) }],
    runs: [{ args: go }],
  },
  {
    name: "session files as --json",
    steps: [calls(["call_a", "ls -a"]), { text: "Listed.", usage: usage(1300, 5) }],
    runs: [{ args: [...go, "--json"] }],
  },
  {
    name: "session files: a retry with retry-after 1 then an answer",
    steps: [{ status: 503, headers: { "retry-after": "1" }, body: '{"error":{"message":"busy"}}' }, { text: "Back.", usage: usage(800, 3) }],
    runs: [{ args: go }],
  },
  {
    name: "session files: the model edits transcript.json",
    steps: [calls(["call_e", editLastMessage]), { text: "Edited.", usage: usage(1000, 4) }],
    runs: [{ args: go }],
  },
  { name: "config: invalid JSON", steps: [], config: "{bad", runs: [{ args: go }] },
  { name: "config: a JSON array", steps: [], config: "[1]", runs: [{ args: go }] },
  { name: "config: JSON null", steps: [], config: "null", runs: [{ args: go }] },
  { name: "config: config.json is a folder", steps: [], runs: [{ args: go, before: "config.json is a folder" }] },
  { name: "config: unknown provider in the file", steps: [], config: { ...standard, provider: "x" }, runs: [{ args: go }] },
  { name: "config: unknown provider in MIZERO_PROVIDER", steps: [], runs: [{ args: go, env: { MIZERO_PROVIDER: "x" } }] },
  { name: "config: cacheControl a string", steps: [], config: { ...standard, cacheControl: "yes" }, runs: [{ args: go }] },
  { name: "config: invalid JSON as --json", steps: [], config: "{bad", runs: [{ args: [...go, "--json"] }] },
  { name: "config: no key anywhere", steps: [], config: { baseURL: "__URL__", cacheControl: false }, runs: [{ args: go, unsetKey: true }] },
  { name: "config: a $NAME key whose variable is unset", steps: [], config: { ...standard, apiKey: "$MY_KEY" }, runs: [{ args: go, unsetKey: true }] },
  { name: "config: a bare $ key", steps: [], config: { ...standard, apiKey: "$" }, runs: [{ args: go, unsetKey: true }] },
  { name: "config: a $NAME key whose variable is set", steps: [{ text: "ok" }], config: { ...standard, apiKey: "$MY_KEY" }, runs: [{ args: go, unsetKey: true, env: { MY_KEY: "__KEY__" } }] },
  { name: "config: a literal key in the file", steps: [{ text: "ok" }], config: standard, runs: [{ args: go, unsetKey: true }] },
  { name: "precedence: MIZERO_API_KEY beats the file's key", steps: [{ text: "ok" }], config: { ...standard, apiKey: "file-key-not-used" }, runs: [{ args: go }] },
  { name: "precedence: --model beats MIZERO_MODEL beats the file", steps: [{ text: "ok" }], config: { ...standard, model: "m-file" }, runs: [{ args: [...go, "--model", "m-flag"], env: { MIZERO_MODEL: "m-env" } }] },
  { name: "precedence: MIZERO_MODEL beats the file", steps: [{ text: "ok" }], config: { ...standard, model: "m-file" }, runs: [{ args: go, env: { MIZERO_MODEL: "m-env" } }] },
  { name: "precedence: the file's model beats the default", steps: [{ text: "ok" }], config: { ...standard, model: "m-file" }, runs: [{ args: go }] },
  { name: "precedence: the default model", steps: [{ text: "ok" }], config: standard, runs: [{ args: go }] },
  { name: "precedence: MIZERO_BASE_URL beats the file's baseURL", steps: [{ text: "ok" }], config: { ...standard, baseURL: "http://127.0.0.1:9/v1" }, runs: [{ args: go, env: { MIZERO_BASE_URL: "__URL__" } }] },
  { name: "precedence: file settings reach the request", steps: [{ text: "ok" }], config: { ...standard, cacheControl: true, maxOutputTokens: 1234, contextWindow: 50000 }, runs: [{ args: go }] },
  { name: "resume: --resume takes the latest", steps: answered, runs: [{ args: ["-p", "first"] }, { args: ["--resume", "-p", "again"] }] },
  { name: "resume: --resume <id>", steps: answered, runs: [{ args: ["-p", "first"] }, { args: ["--resume", "__ID__", "-p", "again"] }] },
  { name: "resume: nothing to resume", steps: [], runs: [{ args: ["--resume", "-p", "x"] }] },
  { name: "resume: an unknown id", steps: answered, runs: [{ args: ["-p", "first"] }, { args: ["--resume", "20000101-000000-dead", "-p", "x"] }] },
  { name: "resume: an unreadable meta.json", steps: answered, runs: [{ args: ["-p", "first"] }, { args: ["--resume", "__ID__", "-p", "x"], before: "unreadable meta.json" }] },
  { name: "resume: neither transcript valid", steps: answered, runs: [{ args: ["-p", "first"] }, { args: ["--resume", "-p", "x"], before: "break both transcripts" }] },
  { name: "resume: neither transcript valid as --json", steps: answered, runs: [{ args: ["-p", "first"] }, { args: ["--resume", "-p", "x", "--json"], before: "break both transcripts" }] },
  { name: "resume: an invalid transcript.json falls back to transcript.last_good.json", steps: answered, runs: [{ args: ["-p", "first"] }, { args: ["--resume", "-p", "again"], before: "break transcript.json" }] },
  { name: "resume: setup fails after the session folder is known", steps: [{ text: "ok" }], runs: [{ args: go }, { args: ["--resume", "-p", "next"], before: "session folder read-only" }] },
  { name: "resume: meta.json key order and an unknown key are kept", steps: answered, runs: [{ args: ["-p", "first"] }, { args: ["--resume", "-p", "again"], before: "meta.json reordered with an unknown key" }] },
  {
    name: "a corrupt transcript.last_good.json then a 400 ends fatal",
    steps: [calls(["c1", `echo '[{' > "$MIZERO_SESSION/transcript.last_good.json"`]), { status: 400, body: '{"error":{"message":"bad"}}' }],
    runs: [{ args: go }],
    parseMessage: true,
  },
  {
    name: "a corrupt transcript.last_good.json then a 422 ends fatal as --json",
    steps: [calls(["c1", `echo '[{' > "$MIZERO_SESSION/transcript.last_good.json"`]), { status: 422, body: '{"error":{"message":"bad"}}' }],
    runs: [{ args: [...go, "--json"] }],
    parseMessage: true,
  },
  { name: "resume: a tool call, then --resume with a new model", steps: [calls(["call_r", "cd sub && pwd"]), ...answered], dirs: ["sub"], runs: [{ args: ["-p", "first"] }, { args: ["--resume", "-p", "again"], env: { MIZERO_MODEL: "m-resumed" } }] },
];

export type TuiStep = { until?: string; after?: number; send?: string; cols?: number; rows?: number; quiet?: boolean };

export type TuiCase = { name: string; cols: number; rows: number; steps: TuiStep[]; args?: string[]; env?: string[]; before?: string[]; server?: Step[]; noKey?: boolean; source?: string };

const key = { left: "\x1b[D", right: "\x1b[C", up: "\x1b[A", down: "\x1b[B", backspace: "\x7f", delete: "\x1b[3~", shiftLeft: "\x1b[1;2D", shiftRight: "\x1b[1;2C", shiftUp: "\x1b[1;2A", shiftDown: "\x1b[1;2B", altEnter: "\x1b\r", ctrlC: "\x03" };
const ready: TuiStep = { until: "❯ ", after: 400 };
const press = (send: string): TuiStep => ({ after: 120, send });
const quiet: TuiStep = { after: 600 };
const look: TuiStep = { after: 600, quiet: true };
const exitNow: TuiStep[] = [{ after: 600, quiet: true, send: "/exit" }, { after: 300, send: "\r" }];
const leave: TuiStep[] = [{ after: 600, quiet: true, send: key.ctrlC }, { after: 200, send: "/exit" }, { after: 300, send: "\r" }];
const wide = "表示幅のテストです。wide 文字と絵文字 👍🏽 が混ざる行 end";

export const tuiCases: TuiCase[] = [
  {
    name: "type and edit",
    cols: 100,
    rows: 20,
    steps: [{ ...ready, quiet: true }, press("hello world"), press(key.left.repeat(5)), press(key.backspace), press("X"), look, press(key.delete), press(key.right.repeat(9)), press(key.backspace.repeat(2)), ...leave],
  },
  {
    name: "arrows over wide text",
    cols: 30,
    rows: 12,
    steps: [ready, press(wide), look, press(key.left.repeat(4)), look, press(key.up), look, press(key.up), look, press(key.down), look, press(key.right.repeat(3)), ...leave],
  },
  {
    name: "selection",
    cols: 30,
    rows: 12,
    steps: [ready, press("select this text please and wrap it onto a second row"), press(key.shiftLeft.repeat(6)), look, press(key.shiftRight.repeat(2)), look, press("Z"), look, press(key.shiftUp), look, press(key.shiftDown), look, press(key.backspace), ...leave],
  },
  {
    name: "Alt+Enter",
    cols: 40,
    rows: 12,
    steps: [ready, press("first"), press(key.altEnter), press("second"), press("\n"), press("third"), look, press(key.up), look, press(key.backspace), look, ...leave],
  },
  {
    name: "Shift+Enter",
    cols: 40,
    rows: 12,
    steps: [ready, press("one"), press("\x1b[13;2u"), press("two"), press("\x1b[27;2;13~"), press("three"), look, press(key.up.repeat(2)), look, press(key.backspace), look, ...leave],
  },
  {
    name: "resize to 40x12 and back",
    cols: 100,
    rows: 24,
    steps: [ready, press("a long line of input that wraps when the window gets narrow, then unwraps again"), look, { after: 200, cols: 40, rows: 12 }, look, { after: 200, cols: 100, rows: 24 }, look, ...leave],
  },
  { name: "--resume at 160 columns", cols: 160, rows: 20, args: ["--resume"], before: ["-p", "first"], server: [{ text: "first answer" }], steps: [{ ...ready, quiet: true }, ...exitNow] },
  { name: "no API key: a submitted turn shows the error block", cols: 100, rows: 20, noKey: true, steps: [ready, press("hi"), press("\r"), { after: 1500, quiet: true }, ...exitNow] },
  { name: "--resume at 40 columns", cols: 40, rows: 12, args: ["--resume"], before: ["-p", "first"], server: [{ text: "first answer" }], steps: [{ ...ready, quiet: true }, ...exitNow] },
  {
    name: "history",
    cols: 100,
    rows: 20,
    steps: [ready, press("/model m-one"), press("\r"), quiet, press("/model m-two"), press("\r"), look, press(key.up), look, press(key.up), look, press(key.up), look, press(key.down), ...leave],
  },
];

const frameBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
const streamed = (text: string, cuts: number[]): Step => {
  const pieces = [0, ...cuts, text.length].map((at, i, all) => text.slice(at, all[i + 1] ?? text.length)).slice(0, -1);
  return { text: pieces, split: pieces.slice(0, -1).map((_, i) => pieces.slice(0, i + 1).reduce((sum, piece) => sum + frameBytes(piece), 0)), gapMs: 25 };
};
const spread = (text: string, parts = 7) => Array.from({ length: parts - 1 }, (_, i) => Math.floor(((i + 1) * text.length) / parts));
const bashCall = (id: string, command: string) => ({ id, name: "bash", arguments: JSON.stringify({ command, description: "Step" }) });
const END = "zzend";
const once = (_reply: string): TuiCase["steps"] => [ready, press("go"), press("\r"), { until: END, after: 900, quiet: true }, ...exitNow];

const corpusEmphasis = [
  "Emphasis: **bold** *italic* ***both*** _under_ __strong__ ~~gone~~ and a*b*c plus snake_case_word, 2 * 3 = 6.",
  "",
  "Runs: ***a**b* then **a*b** then *a **b** c* then **a *b* c** then *foo**bar**baz*.",
  "",
  "Odd: a **bold to the end",
  "",
  "- list **bold** item",
  "  - nested *it* item with `code`",
  END,
].join("\n");
const corpusCode = [
  "Spans: `plain` and `` a`b `` and ```a``b``` and ` padded ` and `*not emphasis*` here.",
  "",
  "Escapes: \\*literal\\* and \\_under\\_ and \\[x\\](y) and a\\\\b and \\# \\> \\&.",
  "",
  "Unclosed: `half a span",
  "",
  "Controls: a\x01b \x07 tab\there and ESC \x1b[31m not red",
  END,
].join("\n");
const corpusLinks = [
  "Bare: see https://example.com/a?b=1 and www.example.com and mail me@example.com now.",
  "",
  "Auto: <https://example.com/x> and [https://example.com](https://example.com) and [docs](https://example.com/docs \"title\").",
  "",
  "Image: ![alt text](https://example.com/i.png) and html <b>tag</b> and <br> and <!-- c --> inline.",
  "",
  "Entities: &amp; &lt; &gt; &copy; &#35; &nosuch; a & b.",
  "",
  "Hard  ",
  "break and a bad [link](oops and [[nested](u)](v).",
  END,
].join("\n");
const corpusBlocks = [
  "# Heading One",
  "",
  "## Heading **Two** with `code`",
  "",
  "1. first",
  "2. second with **bold**",
  "   - nested bullet",
  "     - deeper bullet",
  "",
  "```ts",
  "const total = a + b; // **not bold** `tick`",
  "    indented line that is rather long and will need to wrap at narrow widths for sure",
  "```",
  "",
  "| Name | Role | Notes |",
  "|:--|:-:|--:|",
  "| ada | **dev** | `code` and [link](https://e.com) |",
  "| bob | ops | a much longer note that wraps inside its cell when the window is narrow |",
  "",
  "after the table",
  END,
].join("\n");
const corpusWide = [
  "CJK: \u8868\u793a\u5e45\u306e\u30c6\u30b9\u30c8\u3067\u3059 and emoji \ud83d\udc4d\ud83c\udffd \ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67 \ud83c\uddef\ud83c\uddf5 and \u2764\ufe0f vs16.",
  "",
  "Combining: e\u0301 n\u0303o and Indic \u0915\u094d\u0937 \u0915\u093e and ambiguous \u00b1 \u2192 \u2026 \u2605.",
  "",
  "**\u5b57\u6f22** *\ud83d\ude00* _\ud835\udc00_ \ud835\udc00_a_\ud835\udc00 \ud840\udc00*b*.",
  END,
].join("\n");

const corpus = (name: string, text: string, cols: number, rows: number): TuiCase => ({ name, cols, rows, server: [streamed(text, spread(text))], steps: once(text), source: text });

const lookSteps: Step = {
  toolCalls: [bashCall("c1", "echo hi"), bashCall("c2", "false"), bashCall("c3", "cat /dev/null"), bashCall("c4", "grep zzz /dev/null"), bashCall("c5", "echo oops 1>&2; exit 3")],
};

const compactHeadings = ["Goal", "Constraints", "Done", "In progress", "Decisions", "Next steps", "Critical context"];
const compactSummary = `${compactHeadings.map((x, i) => `## ${x}\nitem ${i} /tmp/s18-${i}.txt`).join("\n\n")}\n\n`;
const compactCall = (id: string): Step => ({ toolCalls: [bashCall(id, "head -c 4000 /dev/zero | tr '\\0' x")] });

const retryBusy: Step = { status: 503, headers: { "retry-after": "1" }, body: '{"error":{"message":"busy"}}' };
const stalled = (text: string): Step => ({ ...streamed(text, [Math.floor(text.length / 2)]), gapMs: 6000 });
const light = "\x1b]11;rgb:ffff/ffff/ffff\x07";
const dark = "\x1b]11;rgb:0000/0000/0000\x07";
const styled = `**bold** and *it* and \`code\` and [link](https://e.com) ${END}`;
const matrix = (name: string, env: string[], args: string[], reply: string): TuiCase => ({
  name: `colour matrix: ${name}`,
  cols: 100,
  rows: 24,
  env,
  args,
  server: [{ text: styled }, { text: styled }],
  steps: [ready, { after: 300, send: reply }, press("go"), press("\r"), { until: END, after: 800, quiet: true }, ...exitNow],
});

export const lookCases: TuiCase[] = [
  corpus("corpus: emphasis and delimiter runs", corpusEmphasis, 100, 46),
  corpus("corpus: code spans, escapes, controls", corpusCode, 100, 46),
  corpus("corpus: links, autolinks, images, html, entities", corpusLinks, 100, 46),
  corpus("corpus: headings, lists, fence, table at 100 columns", corpusBlocks, 100, 46),
  corpus("corpus: headings, lists, fence, table at 40 columns", corpusBlocks, 40, 30),
  corpus("corpus: headings, lists, fence, table at 30 columns", corpusBlocks, 30, 40),
  corpus("corpus: wide, emoji, combining", corpusWide, 100, 30),
  corpus("corpus: wide, emoji, combining at 24 columns", corpusWide, 24, 40),
  {
    name: "tool lines and Ctrl+O",
    cols: 100,
    rows: 46,
    server: [lookSteps, { reasoning: "think one\nthink two\nthink three", text: END }],
    steps: [ready, press("go"), press("\r"), { until: END, after: 900, quiet: true }, press("\x0f"), { after: 700, quiet: true }, press("\x0f"), { after: 500, quiet: true }, ...exitNow],
  },
  {
    name: "tool lines and Ctrl+O at 40 columns",
    cols: 40,
    rows: 40,
    server: [lookSteps, { reasoning: "think one\nthink two", text: END }],
    steps: [ready, press("go"), press("\r"), { until: END, after: 900, quiet: true }, press("\x0f"), { after: 700, quiet: true }, ...exitNow],
  },
  {
    name: "confirm: refuse, run, then Esc",
    cols: 100,
    rows: 30,
    args: ["--confirm"],
    server: [bash("c1", "echo first"), bash("c2", "echo second"), bash("c3", "echo third"), { text: END }],
    steps: [ready, press("go"), press("\r"), { until: "run this command?", after: 800, quiet: true }, press("n"), { until: "run this command?", after: 800, quiet: true }, press("y"), { until: "run this command?", after: 800, quiet: true }, press("\x1b"), { after: 900, quiet: true }, ...exitNow],
  },
  {
    name: "confirm at 40x12",
    cols: 40,
    rows: 12,
    args: ["--confirm"],
    server: [bash("c1", "echo a-very-long-command-line-that-must-wrap-in-the-narrow-window one two three four"), { text: END }],
    steps: [ready, press("go"), press("\r"), { until: "run this command?", after: 800, quiet: true }, press("n"), { until: END, after: 800, quiet: true }, ...exitNow],
  },
  {
    name: "error block, then a good turn",
    cols: 100,
    rows: 30,
    server: [{ status: 422, body: '{"error":{"message":"invalid message"}}' }, { text: END }],
    steps: [ready, press("go"), press("\r"), { after: 1500, quiet: true }, press("again"), press("\r"), { until: END, after: 800, quiet: true }, ...exitNow],
  },
  {
    name: "retry line",
    cols: 100,
    rows: 30,
    server: [retryBusy, retryBusy, { text: END }],
    steps: [ready, press("go"), press("\r"), { until: "retry 1 of 4", after: 150, quiet: true }, { until: "retry 2 of 4", after: 150, quiet: true }, { until: END, after: 800, quiet: true }, ...exitNow],
  },
  {
    name: "slash commands: /model, error, /clear",
    cols: 100,
    rows: 30,
    server: [{ text: "one zzend" }, { text: "two zzend" }],
    steps: [ready, press("hi"), press("\r"), { until: "one zzend", after: 700, quiet: true }, press("/model other/model"), press("\r"), { after: 500, quiet: true }, press("/model"), press("\r"), { after: 500, quiet: true }, press("/clear"), press("\r"), { after: 500, quiet: true }, press("fresh"), press("\r"), { until: "two zzend", after: 700, quiet: true }, ...exitNow],
  },
  {
    name: "/compact with nothing to compact, before and after a turn",
    cols: 100,
    rows: 30,
    server: [{ text: "hello zzend" }, { text: "after zzend" }],
    steps: [ready, press("/compact"), press("\r"), { after: 800, quiet: true }, press("hi"), press("\r"), { until: "hello zzend", after: 700, quiet: true }, press("/compact"), press("\r"), { after: 800, quiet: true }, press("more"), press("\r"), { until: "after zzend", after: 700, quiet: true }, ...exitNow],
  },
  {
    name: "/compact of a long conversation",
    cols: 100,
    rows: 30,
    server: [
      { ...compactCall("s1"), usage: { prompt_tokens: 1000, completion_tokens: 1 }, delayMs: 1500 },
      ...Array.from({ length: 25 }, (_, i): Step => ({ ...compactCall(`s${i + 2}`), usage: { prompt_tokens: 1000, completion_tokens: 1 } })),
      { text: "ready zzend", usage: { prompt_tokens: 48200, completion_tokens: 1 } },
      { text: compactSummary, usage: { prompt_tokens: 1000, completion_tokens: 1 } },
      { text: "after zzend", usage: { prompt_tokens: 6000, completion_tokens: 1 } },
    ],
    steps: [ready, press("go"), press("\r"), { until: "ready zzend", after: 900, quiet: true }, press("/compact"), press("\r"), { until: "compacted the conversation", after: 900, quiet: true }, press("next?"), press("\r"), { until: "after zzend", after: 900, quiet: true }, ...exitNow],
  },
  {
    name: "Esc stopped line during a stalled stream",
    cols: 100,
    rows: 30,
    server: [stalled("first half of the reply and then the second half zzend"), { text: END }],
    steps: [ready, press("go"), press("\r"), { until: "first half", after: 300 }, press("\x1b"), { after: 900, quiet: true }, press("next"), press("\r"), { until: END, after: 800, quiet: true }, ...exitNow],
  },
  {
    name: "resize after a streamed reply",
    cols: 100,
    rows: 46,
    server: [streamed(corpusBlocks, spread(corpusBlocks))],
    source: corpusBlocks,
    steps: [ready, press("go"), press("\r"), { until: END, after: 900, quiet: true }, { after: 300, cols: 40, rows: 24 }, { after: 600, quiet: true }, { after: 300, cols: 100, rows: 46 }, { after: 600, quiet: true }, ...exitNow],
  },
];

export const matrixCases: TuiCase[] = [
  matrix("default, light background", [], [], light),
  matrix("default, dark background", [], [], dark),
  matrix("NO_COLOR=1", ["NO_COLOR=1"], [], dark),
  matrix("NO_COLOR empty", ["NO_COLOR="], [], dark),
  matrix("FORCE_COLOR=0", ["FORCE_COLOR=0"], [], light),
  matrix("FORCE_COLOR=1", ["FORCE_COLOR=1"], [], dark),
  matrix("CI=1", ["CI=1"], [], light),
  matrix("TERM=dumb", ["TERM=dumb"], [], dark),
  matrix("--no-color", [], ["--no-color"], dark),
  matrix("--color", [], ["--color"], light),
  matrix("--no-color with FORCE_COLOR=1", ["FORCE_COLOR=1"], ["--no-color"], dark),
];

export type SetupCase = { name: string; steps: Step[]; args: string[]; setup: "no bash" | "unwritable HOME" };

export const setupCases: SetupCase[] = [
  { name: "missing bash: the tool result is error: spawn bash ENOENT and the run goes on", steps: [bash("call_ls", "ls | wc -l"), { text: "No shell here." }], args: prompt, setup: "no bash" },
  { name: "missing bash as --json", steps: [bash("call_ls", "ls | wc -l"), { text: "No shell here." }], args: [...prompt, "--json"], setup: "no bash" },
  { name: "unwritable HOME: one error line, exit 1", steps: [], args: prompt, setup: "unwritable HOME" },
  { name: "unwritable HOME as --json", steps: [], args: [...prompt, "--json"], setup: "unwritable HOME" },
];

export type ExitStep = { until?: string; after?: number; send?: string; signal?: "SIGINT" | "SIGTERM" | "SIGHUP"; closeExtra?: boolean };

export type ExitCase = { name: string; expect: number; extra?: "stdin" | "stdout" | "pipe"; steps: ExitStep[] };

const idle: ExitStep = { until: "❯ ", after: 300 };

export const exitCases: ExitCase[] = [
  { name: "exit: /exit", expect: 0, steps: [idle, { send: "/exit" }, { after: 300, send: "\r" }] },
  { name: "exit: Ctrl+C twice on empty input", expect: 0, steps: [idle, { send: "\x03" }, { after: 300, send: "\x03" }] },
  { name: "exit: SIGINT", expect: 130, steps: [{ ...idle, signal: "SIGINT" }] },
  { name: "exit: SIGTERM", expect: 143, steps: [{ ...idle, signal: "SIGTERM" }] },
  { name: "exit: SIGHUP", expect: 129, steps: [{ ...idle, signal: "SIGHUP" }] },
  { name: "exit: stdin end", expect: 129, extra: "stdin", steps: [{ ...idle, closeExtra: true }] },
  { name: "exit: stdout EIO", expect: 129, extra: "stdout", steps: [{ ...idle, closeExtra: true }, { after: 300, send: "a" }] },
  { name: "exit: stdout a pipe is refused", expect: 1, extra: "pipe", steps: [{ after: 1000 }] },
];

export type ClosedPipeCase = { name: string; args: string[]; closed: "stdout" | "stderr"; expect: number; steps?: Step[]; journal?: string[]; requests?: number; toolRan?: boolean };

export const closedPipeCases: ClosedPipeCase[] = [
  { name: "closed stdout: --version writes nothing to stderr and exits 0", args: ["--version"], closed: "stdout", expect: 0 },
  { name: "closed stderr: --nope exits 1", args: ["--nope"], closed: "stderr", expect: 1 },
  { name: "closed stderr: -p with no prompt exits 1", args: ["-p"], closed: "stderr", expect: 1 },
  {
    name: "closed stderr during -p: the model calls bash, the tool never runs",
    args: ["-p", "go"],
    closed: "stderr",
    expect: 1,
    steps: [bash("call_t", "touch tool-ran"), { text: "done" }],
    journal: ["start", "request"],
    requests: 1,
    toolRan: false,
  },
  {
    name: "closed stderr during -p: a 503 retry then ok exits at the retry notice",
    args: ["-p", "go"],
    closed: "stderr",
    expect: 1,
    steps: [failure(503, "1"), { text: "ok" }],
    journal: ["start", "request", "retry"],
    requests: 1,
    toolRan: false,
  },
];

export type AbortCase = { name: string; steps: Step[]; args?: string[]; files: string[]; tui?: ExitStep[]; sigintAfterSeconds?: number; expect: number };

const twoCalls = (first: string): Step[] => [
  { toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: first, description: "First call" }) }, { id: "call_2", name: "bash", arguments: JSON.stringify({ command: "touch f2", description: "Second call" }) }] },
  { text: "FIN" },
];
const finish: ExitStep[] = [{ until: "FIN" }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }];

export const abortCases: AbortCase[] = [
  {
    name: "abort: --confirm with two calls, Esc at the first prompt",
    steps: twoCalls("touch f1"),
    args: ["--confirm"],
    files: ["f1", "f2"],
    expect: 0,
    tui: [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "run this command?" }, { after: 500, send: "\x1b" }, { after: 1500 }, { send: "next" }, { after: 300, send: "\r" }, ...finish],
  },
  {
    name: "abort: Esc during the first of two calls",
    steps: twoCalls("sleep 3"),
    files: ["f2"],
    expect: 0,
    tui: [{ until: "❯ ", send: "go" }, { after: 300, send: "\r" }, { until: "running sleep" }, { after: 700, send: "\x1b" }, { after: 1500 }, { send: "next" }, { after: 300, send: "\r" }, ...finish],
  },
  { name: "abort: -p, SIGINT during the first of two calls", steps: twoCalls("sleep 3"), args: ["-p", "go"], files: ["f2"], sigintAfterSeconds: 1.5, expect: 130 },
  { name: "abort: -p --json, SIGINT during the first of two calls", steps: twoCalls("sleep 3"), args: ["-p", "go", "--json"], files: ["f2"], sigintAfterSeconds: 1.5, expect: 130 },
];

export type ClosedResumeCase = { name: string; args: string[]; steps: Step[]; expect: number };

export const closedResumeCases: ClosedResumeCase[] = [
  { name: "closed stderr: -p --resume after a corrupted transcript", args: ["-p", "go"], steps: [{ text: "a" }, { text: "b" }], expect: 1 },
  { name: "closed stderr: -p --json --resume after a corrupted transcript", args: ["-p", "go", "--json"], steps: [{ text: "a" }, { text: "b" }], expect: 1 },
];

const names = (list: { name: string }[]) => list.map((c) => c.name);
const matrixNamed = (...suffixes: string[]) => suffixes.map((s) => `colour matrix: ${s}`);

export const inventory: Record<string, string[]> = {
  "config error: cannot read": ["config: config.json is a folder"],
  "config error: invalid JSON": ["config: invalid JSON", "config: invalid JSON as --json", "config: a JSON array", "config: JSON null"],
  "config error: unknown provider": ["config: unknown provider in the file", "config: unknown provider in MIZERO_PROVIDER"],
  "config error: cacheControl must be true or false": ["config: cacheControl a string"],
  "config error: no API key": ["config: no key anywhere", "no key"],
  "config error: no API key with a $NAME": ["config: a $NAME key whose variable is unset", "config: a bare $ key", "config: a $NAME key whose variable is set"],
  "precedence: flag, env, file, default": [
    "precedence: --model beats MIZERO_MODEL beats the file",
    "precedence: MIZERO_MODEL beats the file",
    "precedence: the file's model beats the default",
    "precedence: the default model",
    "precedence: MIZERO_BASE_URL beats the file's baseURL",
    "precedence: MIZERO_API_KEY beats the file's key",
    "config: unknown provider in MIZERO_PROVIDER",
  ],
  "resume error: no session to resume": ["resume: nothing to resume"],
  "resume error: no session named": ["resume: an unknown id"],
  "resume error: no readable meta.json": ["resume: an unreadable meta.json"],
  "resume error: no valid transcript": ["resume: neither transcript valid", "resume: neither transcript valid as --json"],
  "resume: the fallback warning": ["resume: an invalid transcript.json falls back to transcript.last_good.json"],
  "interactive exit: Ctrl+C and /exit 0": ["exit: /exit", "exit: Ctrl+C twice on empty input"],
  "interactive exit: SIGINT 130": ["exit: SIGINT"],
  "interactive exit: SIGTERM 143": ["exit: SIGTERM"],
  "interactive exit: SIGHUP and stdin end 129": ["exit: SIGHUP", "exit: stdin end"],
  "interactive exit: stdout EIO or EPIPE 129": ["exit: stdout EIO", "exit: stdout a pipe is refused"],
  "colour detection: NO_COLOR, FORCE_COLOR, CI, TERM=dumb, flags": matrixNamed("NO_COLOR=1", "NO_COLOR empty", "FORCE_COLOR=0", "FORCE_COLOR=1", "CI=1", "TERM=dumb", "--no-color", "--color", "--no-color with FORCE_COLOR=1"),
  "colour detection: non-TTY": ["success with a tool call", "success with a tool call as --json"],
  "OSC 11 accent per reply": matrixNamed("default, light background", "default, dark background"),
  "a missing bash": ["missing bash: the tool result is error: spawn bash ENOENT and the run goes on", "missing bash as --json"],
  "an unwritable HOME": ["unwritable HOME: one error line, exit 1", "unwritable HOME as --json"],
  "a closed stdout or stderr pipe": closedPipeCases.map((c) => c.name),
  "an abort with several calls: Esc or SIGINT on the first of two": names(abortCases),
  "a closed stderr with --resume after a corrupted transcript": names(closedResumeCases),
};

export const registeredNames = (): string[] => [...names(cases), ...names(fileCases), ...names(tuiCases), ...names(lookCases), ...names(matrixCases), ...names(setupCases), ...names(exitCases), ...names(closedPipeCases), ...names(abortCases), ...names(closedResumeCases)];
