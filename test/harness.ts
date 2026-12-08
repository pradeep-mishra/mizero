import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeServer, type Step } from "./fake-server";

type Run = { stdout: string; stderr: string; status: number | null; signal: string | null; timedOut: boolean };

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p) : e.isFile() ? [p] : [];
  });

export async function createHarness(script: Step[] = []) {
  const root = mkdtempSync(join(tmpdir(), "mizero-kit-"));
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(join(home, ".mizero"), { recursive: true });
  mkdirSync(work);
  const canary = `sk-or-v1-canary-${randomBytes(8).toString("hex")}`;
  const marker = `sleep 60.${Math.floor(Math.random() * 1e9)}`;
  const server = await startFakeServer(script);
  writeFileSync(join(home, ".mizero", "config.json"), JSON.stringify({ baseURL: server.url }));
  const runs: Run[] = [];
  const groups: number[] = [];
  let cleaned = false;

  const run = (args: string[], opts: { bin?: string; timeoutMs?: number } = {}) =>
    new Promise<Run>((resolve) => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("MIZERO_") && k !== "NO_COLOR" && k !== "FORCE_COLOR"),
      );
      const child = spawn(opts.bin ?? process.env.MIZERO_BIN!, args, {
        cwd: work,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...env, HOME: home, MIZERO_API_KEY: canary },
      });
      if (child.pid) groups.push(child.pid);
      let timedOut = false;
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, opts.timeoutMs ?? 4000);
      const done = (status: number | null, signal: string | null) => {
        clearTimeout(timer);
        const r = { stdout, stderr, status, signal, timedOut };
        runs.push(r);
        resolve(r);
      };
      child.on("error", (e) => {
        stderr += String(e);
        done(null, null);
      });
      child.on("close", done);
    });

  const verify = async () => {
    const problems: string[] = [];
    const leaked =
      runs.some((r) => r.stdout.includes(canary) || r.stderr.includes(canary)) ||
      [...files(home), ...files(work)].some((f) => readFileSync(f).includes(canary));
    if (leaked) problems.push("canary key found in output or under home or work");
    if (server.requests.some((r) => r.body.includes(canary))) problems.push("canary key found in a request body");
    if (runs.some((r) => r.timedOut)) problems.push("a run hung past its timeout");
    if (server.requests.some((r) => r.extra)) problems.push("a request arrived after the script ran out");
    if (server.requests.some((r) => r.invariant)) problems.push("invariant: server answered a pairing violation");
    const p = spawnSync("pgrep", ["-f", marker]).status;
    if (p === 0) problems.push("leftover process matching marker");
    else if (p !== 1) problems.push("leftover check failed: pgrep did not report none");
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
      rmSync(root, { recursive: true, force: true });
    }
    if (failure) throw failure;
  };

  return { root, home, work, canary, marker, server, run, verify, cleanup };
}
