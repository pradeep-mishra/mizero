import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Task } from "./repos";

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    const s = lstatSync(p);
    return s.isDirectory() ? files(p) : s.isFile() ? [p] : [];
  });

export async function runReal(task: Task, o: { config: string }) {
  const deadline = Date.now() + 600_000;
  const root = mkdtempSync(join(tmpdir(), "mizero-real-"));
  const home = join(root, "home");
  const work = join(root, "work");
  let child: ChildProcess | undefined;
  const kill = () => {
    try {
      process.kill(-child!.pid!, "SIGKILL");
    } catch {}
  };
  try {
    mkdirSync(join(home, ".mizero"), { recursive: true });
    mkdirSync(work);
    symlinkSync(resolve(o.config), join(home, ".mizero", "config.json"));
    task.write(work);
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("MIZERO_")));
    env.HOME = home;
    const c = spawn(process.env.MIZERO_BIN!, ["-p", task.prompt], { cwd: work, detached: true, stdio: "ignore", env });
    child = c;
    const timer = setTimeout(kill, deadline - Date.now());
    const exit = await new Promise<number | null>((r) => {
      c.on("error", () => r(null));
      c.on("close", r);
    });
    clearTimeout(timer);
    const sessions = join(home, ".mizero", "sessions");
    const journal = (existsSync(sessions) ? readdirSync(sessions) : [])
      .sort()
      .map((s) => join(sessions, s, "journal.jsonl"))
      .filter(existsSync)
      .map((f) => readFileSync(f, "utf8"))
      .join("");
    const until = Math.min(deadline, Date.now() + (task.settleSeconds ?? 0) * 1000);
    let judge = await task.judge(work);
    while (!judge && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 1000));
      judge = await task.judge(work);
    }
    const hits = files(root).reduce((n, f) => n + readFileSync(f, "latin1").split("sk-or-v1-").length - 1, 0);
    return { exit, journal, judge, hits, root };
  } finally {
    kill();
    const pid = join(work, "job.pid");
    if (existsSync(pid))
      try {
        process.kill(Number(readFileSync(pid, "utf8")), "SIGKILL");
      } catch {}
    rmSync(root, { recursive: true, force: true });
  }
}
