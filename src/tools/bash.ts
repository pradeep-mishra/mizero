import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, statSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const bashSpec = {
  name: "bash",
  description: "Run a bash command",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      description: { type: "string", description: "5-10 words, for the UI" },
      timeout_s: { type: "integer", description: "default 120" },
    },
    required: ["command", "description"],
  },
};

export type BashCtx = { dir: string; turn: number; call: number; cwd: string; timeoutS: number; maxChars: number; keyVar?: string; signal?: AbortSignal };

export function parseBashArgs(args: string): { command: string; description: string; timeout_s?: number } | string {
  let a: any;
  try {
    a = JSON.parse(args);
  } catch {
    return "error: arguments are not valid JSON";
  }
  if (!a || typeof a.command !== "string" || !a.command.trim()) return "error: command must be a non-empty string";
  if (a.timeout_s !== undefined && !(Number.isInteger(a.timeout_s) && a.timeout_s > 0)) return "error: timeout_s must be a positive integer";
  return { command: a.command, description: typeof a.description === "string" ? a.description : "", timeout_s: a.timeout_s };
}

export async function runBash(args: string, ctx: BashCtx, a = parseBashArgs(args)) {
  if (typeof a === "string") return { content: a, cwd: ctx.cwd, exit: null, seconds: 0, killed: false, path: "" };
  if (ctx.signal?.aborted) return { content: "[killed: aborted]", cwd: ctx.cwd, exit: null, seconds: 0, killed: true, path: "" };
  let dir = ctx.cwd;
  while (!isDir(dir)) dir = dirname(dir);
  const timeoutS = a.timeout_s ?? ctx.timeoutS;
  const path = join(ctx.dir, "outputs", `t${String(ctx.turn).padStart(3, "0")}_c${ctx.call}.txt`);
  const cwdFile = join(ctx.dir, "cwd");
  const env: NodeJS.ProcessEnv = { ...process.env, PAGER: "cat", GIT_PAGER: "cat", CI: "1", TERM: "dumb", NO_COLOR: "1", MIZERO_SESSION: ctx.dir, MIZERO_CWD_FILE: cwdFile };
  delete env.MIZERO_API_KEY;
  if (ctx.keyVar) delete env[ctx.keyVar];
  const fd = openSync(path, "w");
  const start = Date.now();
  let killed = false;
  const result = await new Promise<{ exit: number | string | null; error?: string }>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn("bash", ["-lc", `trap 'pwd > "$MIZERO_CWD_FILE"' EXIT; ${a.command}`], { cwd: dir, stdio: ["ignore", fd, fd], detached: true, env });
    } catch (e) {
      return resolve({ exit: null, error: (e as Error).message });
    }
    const kill = () => {
      killed = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    };
    const timer = setTimeout(kill, Math.min(timeoutS, 2147483) * 1000);
    ctx.signal?.addEventListener("abort", kill, { once: true });
    const end = (r: { exit: number | string | null; error?: string }) => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", kill);
      resolve(r);
    };
    child.on("error", (e) => end({ exit: null, error: e.message }));
    child.on("exit", (code, sig) => end({ exit: code ?? sig }));
  });
  closeSync(fd);
  const seconds = Math.round((Date.now() - start) / 100) / 10;
  if (result.error) return { content: `error: ${result.error}`, cwd: dir, exit: null, seconds, killed, path };
  const cwd = killed ? dir : (await readFile(cwdFile, "utf8").catch(() => "")).trim() || dir;
  let out = await readEnds(path, ctx.maxChars).catch(() => "");
  if (out && !out.endsWith("\n")) out += "\n";
  const tail = killed ? (ctx.signal?.aborted ? "[killed: aborted]" : `[killed after ${timeoutS}s timeout]`) : `[exit ${result.exit}, ${seconds}s]`;
  return { content: out + tail, cwd, exit: result.exit, seconds, killed, path };
}

async function readEnds(path: string, max: number) {
  const f = await open(path);
  try {
    const { size } = await f.stat();
    const half = size > max ? Math.floor(max / 2) : size;
    const read = async (pos: number) => {
      const b = Buffer.alloc(half);
      const { bytesRead } = await f.read(b, 0, half, pos);
      return b.toString("utf8", 0, bytesRead);
    };
    if (size <= max) return read(0);
    return `${await read(0)}\n[${size - 2 * half} bytes truncated; full output: ${path}]\n${await read(size - half)}`;
  } finally {
    await f.close();
  }
}

function isDir(p: string) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
