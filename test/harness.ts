import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeServer, type Step } from "./fake-server";

type Run = { stdout: string; stderr: string; status: number | null; signal: string | null; timedOut: boolean; done: boolean };

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p) : e.isFile() ? [p] : [];
  });

const pauseMs = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function leftover(pattern: string, flag = "-f"): boolean {
  let last = spawnSync("pgrep", [flag, pattern], { encoding: "utf8", timeout: 5000 });
  for (let attempt = 1; attempt < 5 && last.status !== 0 && last.status !== 1; attempt++) {
    pauseMs(100);
    last = spawnSync("pgrep", [flag, pattern], { encoding: "utf8", timeout: 5000 });
  }
  if (last.status === 0 || last.status === 1) return last.status === 0;
  const code = (last.error as NodeJS.ErrnoException | undefined)?.code ?? null;
  throw new Error(`leftover check failed: pgrep status ${last.status} signal ${last.signal} error ${code} stderr ${JSON.stringify(last.stderr ?? "")}`);
}

export async function createHarness(script: Step[] = []) {
  const root = mkdtempSync(join(tmpdir(), "mizero-kit-"));
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(join(home, ".mizero"), { recursive: true });
  mkdirSync(work);
  const canary = `sk-or-v1-canary-${randomBytes(8).toString("hex")}`;
  const marker = `sleep 60.${Math.floor(Math.random() * 1e9)}`;
  const server = await startFakeServer(script);
  const config = join(home, ".mizero", "config.json");
  writeFileSync(config, JSON.stringify({ baseURL: server.url, apiKey: canary, cacheControl: false }));
  const runs: Run[] = [];
  const groups: number[] = [];
  let cleaned = false;

  const run = (args: string[], opts: { bin?: string; timeoutMs?: number; openStdin?: boolean } = {}) => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("MIZERO_") && k !== "NO_COLOR" && k !== "FORCE_COLOR"),
    );
    const child = spawn(opts.bin ?? process.env.MIZERO_BIN!, args, {
      cwd: work,
      detached: true,
      stdio: [opts.openStdin ? "pipe" : "ignore", "pipe", "pipe"],
      env: { ...env, HOME: home, MIZERO_API_KEY: canary },
    });
    if (child.pid) groups.push(child.pid);
    const r: Run = { stdout: "", stderr: "", status: null, signal: null, timedOut: false, done: false };
    runs.push(r);
    child.stdout!.setEncoding("utf8").on("data", (d) => (r.stdout += d));
    child.stderr!.setEncoding("utf8").on("data", (d) => (r.stderr += d));
    const promise = new Promise<Run>((resolve) => {
      const timer = setTimeout(() => {
        r.timedOut = true;
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, opts.timeoutMs ?? 4000);
      const done = (status: number | null, signal: string | null) => {
        clearTimeout(timer);
        Object.assign(r, { status, signal, done: true });
        resolve(r);
      };
      child.on("error", (e) => {
        r.stderr += String(e);
        done(null, null);
      });
      child.on("close", done);
    });
    return Object.assign(promise, { pid: child.pid!, kill: (signal?: NodeJS.Signals) => child.kill(signal) });
  };

  const verify = async () => {
    const problems: string[] = [];
    const leaked =
      runs.some((r) => r.stdout.includes(canary) || r.stderr.includes(canary)) ||
      [...files(home).filter((f) => f !== config), ...files(work)].some((f) => readFileSync(f).includes(canary));
    if (leaked) problems.push("canary key found in output or under home or work");
    if (server.requests.some((r) => r.body.includes(canary))) problems.push("canary key found in a request body");
    if (runs.some((r) => !r.done)) problems.push("a run is still in flight");
    if (server.requests.some((r) => r.status === 404)) problems.push("a request hit the wrong method or path");
    if (runs.some((r) => r.timedOut)) problems.push("a run hung past its timeout");
    if (server.requests.some((r) => r.extra)) problems.push("a request arrived after the script ran out");
    if (server.requests.some((r) => r.invariant)) problems.push("invariant: server answered a pairing violation");
    try {
      if (leftover(marker)) problems.push("leftover process matching marker");
    } catch (e) {
      problems.push((e as Error).message);
    }
    if (problems.length) throw new Error(problems.join("; "));
  };

  const cleanup = async (evidenceDir?: string) => {
    if (cleaned) return;
    cleaned = true;
    let failure: unknown;
    try {
      failure = await verify().catch((e) => e);
      if (evidenceDir) {
        mkdirSync(evidenceDir, { recursive: true });
        const save = (name: string, text: string) => text && writeFileSync(join(evidenceDir, name), text);
        runs.forEach((r, i) => {
          save(`run-${i + 1}.stdout`, r.stdout);
          save(`run-${i + 1}.stderr`, r.stderr);
        });
        save("runs.txt", runs.map((r, i) => `run-${i + 1} status=${r.status} signal=${r.signal} timedOut=${r.timedOut}`).join("\n"));
        save("requests.jsonl", server.requests.map((r) => JSON.stringify(r)).join("\n"));
      }
    } finally {
      for (const pid of groups)
        try {
          process.kill(-pid, "SIGKILL");
        } catch {}
      spawnSync("pkill", ["-f", marker]);
      await server.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    if (failure) throw failure;
  };

  return { root, home, work, canary, marker, server, run, verify, cleanup };
}
