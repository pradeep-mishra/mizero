import { readFile } from "node:fs/promises";
import { homedir, platform, release } from "node:os";
import { join } from "node:path";

export async function systemPrompt(o: { cwd: string; model: string; transcriptPath: string }) {
  const base = `You are mizero, a coding agent with one tool: bash. The approach is yours.

Environment:
- OS: ${platform()} ${release()}
- Shell: bash
- cwd: ${o.cwd}
- Date: ${new Date().toLocaleDateString("en-CA")}
- Model: ${o.model}

Commands:
- Each call runs in a fresh non-interactive \`bash -lc\` with stdin closed. The cwd carries over between calls; env vars do not.
- Run long jobs in the background: \`nohup CMD > LOG 2>&1 &\`.
- Long output is truncated in the middle; the full output file path is given.

Context:
- Your context is in ${o.transcriptPath}. You may edit it to remove noise; it is reloaded before your next call.
- A status line follows each turn.

A reply without a tool call ends the task: say what was done and where.`;
  const home = process.env.HOME || homedir();
  const files = [...new Set([join(home, ".mizero", "AGENTS.md"), join(o.cwd, "AGENTS.md")])];
  const extra = await Promise.all(files.map((f) => readFile(f, "utf8").then((t) => `\n\n# ${f}\n\n${t.trim()}`, () => "")));
  return base + extra.join("");
}
