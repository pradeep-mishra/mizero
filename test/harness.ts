import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeServer, type Step } from "./fake-server";

type Run = { stdout: string; stderr: string; status: number | null; signal: string | null };

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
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
  let cleaned = false;

  const run = (args: string[], opts: { bin?: string; timeoutMs?: number } = {}) =>
    new Promise<Run>((resolve) => {
      const child = spawn(opts.bin ?? process.env.MIZERO_BIN!, args, {
        cwd: work,
        env: { ...process.env, HOME: home, MIZERO_API_KEY: canary },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 30000);
      const done = (status: number | null, signal: string | null) => {
        clearTimeout(timer);
        const r = { stdout, stderr, status, signal };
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
      files(home).some((f) => readFileSync(f).includes(canary));
    if (leaked) problems.push("canary key found in output or under home");
    if (server.requests.some((r) => r.invariant)) problems.push("invariant: server answered a pairing violation");
    if (spawnSync("pgrep", ["-f", marker]).status === 0) problems.push("leftover process matching marker");
    if (problems.length) throw new Error(problems.join("; "));
  };

  const cleanup = async (evidenceDir?: string) => {
    if (cleaned) return;
    cleaned = true;
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true });
      const save = (name: string, text: string) => text && writeFileSync(join(evidenceDir, name), text);
      runs.forEach((r, i) => {
        save(`run-${i + 1}.stdout`, r.stdout);
        save(`run-${i + 1}.stderr`, r.stderr);
      });
      save("requests.jsonl", server.requests.map((r) => JSON.stringify(r)).join("\n"));
    }
    spawnSync("pkill", ["-f", marker]);
    await server.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { root, home, work, canary, marker, server, run, verify, cleanup };
}
