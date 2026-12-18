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

export type TuiCase = { name: string; cols: number; rows: number; steps: TuiStep[]; args?: string[]; before?: string[]; server?: Step[]; noKey?: boolean };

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
];

export const slashTuiCases: TuiCase[] = [
  {
    name: "history",
    cols: 100,
    rows: 20,
    steps: [ready, press("/model m-one"), press("\r"), quiet, press("/model m-two"), press("\r"), look, press(key.up), look, press(key.up), look, press(key.up), look, press(key.down), ...leave],
  },
];
