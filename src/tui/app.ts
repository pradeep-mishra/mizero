import { homedir } from "node:os";
import pc from "picocolors";
import type { AgentEvent } from "../agent/events";
import { compactNow, plain, type Session, submit } from "../agent/loop";
import { k } from "../agent/status";
import { setup } from "../headless";
import { journal } from "../session/journal";
import { createMarkdown, visible } from "./markdown";
import { createRenderer } from "./renderer";
import { type Key, startTerminal } from "./terminal";

const tilde = (p: string, h = homedir()) => (p === h || p.startsWith(h + "/") ? "~" + p.slice(h.length) : p);

const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export async function app() {
  let s: Session;
  try {
    s = await setup({});
  } catch (e) {
    process.stderr.write(`error: ${plain(e as Error)}\n`);
    return void (process.exitCode = 1);
  }
  const ac = new AbortController();
  const queue: string[] = [];
  let input = "";
  let busy = false;
  let partial = "";
  let spin = 0;
  let md = createMarkdown();
  const status = () => pc.dim(`${busy ? `${frames[spin % frames.length]} esc to stop · ` : ""}${s.model} · ${k(s.usage?.input ?? 0)}/${k(s.contextWindow)} · in ${k(s.meta.inputTokens)} out ${k(s.meta.outputTokens)} · ${tilde(s.cwd)}`);
  const draw = () => r.setLive([...(partial ? [visible(partial)] : []), status(), "> " + input]);
  const commit = (lines: string[]) => {
    r.commit(lines);
    draw();
  };
  const flush = () => {
    if (partial) commit([md(partial)]);
    partial = "";
  };
  const onEvent = (e: AgentEvent) => {
    if (e.type === "notice") commit([pc.dim(e.text)]);
    else if (e.type === "text") {
      const lines = (partial + e.delta).split("\n");
      partial = lines.pop()!;
      if (lines.length) commit(lines.map(md));
      else draw();
    } else if (e.type === "tool_start") {
      flush();
      commit([pc.bold("● " + visible(e.description)), pc.dim("  $ " + visible(e.command))]);
    } else if (e.type === "tool_end") {
      const lines = e.output.split("\n").filter((l) => l.trim());
      const last = lines.pop() ?? "";
      commit([...lines.slice(-6), last].map((l) => pc.dim("  " + visible(l))));
    }
  };
  const exit = (code: number) => {
    ac.abort();
    r.clear();
    t.stop();
    journal(s.dir, "end", { reason: "exit" });
    process.exit(code);
  };
  const run = async () => {
    busy = true;
    const timer = setInterval(() => (spin++, draw()), 80);
    for (let text; (text = queue.shift()) !== undefined; ) {
      commit([pc.bold("> " + text)]);
      md = createMarkdown();
      const err = await (text === "/compact" ? compactNow(s, onEvent, ac.signal) : submit(s, text, onEvent, ac.signal)).then(
        () => "",
        (e) => `${pc.bold(pc.red("error:"))} ${plain(e)}`,
      );
      flush();
      if (err) commit([err]);
    }
    clearInterval(timer);
    busy = false;
    draw();
  };
  const onKey = (key: Key) => {
    if (key.kind === "text") input += key.text;
    else if (key.kind === "backspace") input = Array.from(input).slice(0, -1).join("");
    else if (key.kind === "ctrl-c") {
      if (!input) return exit(0);
      input = "";
    } else if (input === "/exit") return exit(0);
    else if (input) {
      queue.push(input);
      input = "";
      if (!busy) void run();
    }
    draw();
  };
  const t = startTerminal(onKey);
  const r = createRenderer(t);
  process.on("SIGTERM", () => exit(143));
  process.on("SIGINT", () => exit(130));
  process.on("SIGHUP", () => exit(129));
  draw();
}
