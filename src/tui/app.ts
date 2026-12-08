import { homedir } from "node:os";
import { basename } from "node:path";
import pc from "picocolors";
import type { AgentEvent } from "../agent/events";
import { compactNow, plain, type Session, submit } from "../agent/loop";
import { k } from "../agent/status";
import { setup } from "../headless";
import { ProviderError } from "../llm/types";
import { journal } from "../session/journal";
import { createInput } from "./input";
import { createMarkdown, visible } from "./markdown";
import { createRenderer, wrap } from "./renderer";
import { type Key, startTerminal } from "./terminal";

const tilde = (p: string, h = homedir()) => (p === h || p.startsWith(h + "/") ? "~" + p.slice(h.length) : p);

const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export async function app(o: { confirm: boolean; model?: string; resume?: string }) {
  let s: Session;
  const open = async (resume?: string, model = o.model) => {
    s = await setup({ model, resume, keyLater: true });
    if (o.confirm) s.approve = (command) => (ac.signal.aborted ? Promise.resolve(true) : new Promise((resolve) => ((asking = { command, resolve }), draw())));
  };
  try {
    await open(o.resume);
  } catch (e) {
    process.stderr.write(`error: ${plain(e as Error)}\n`);
    return void (process.exitCode = 1);
  }
  let ac = new AbortController();
  const queue: string[] = [];
  const input = createInput();
  let busy = false;
  let asking: { command: string; resolve: (ok: boolean) => void } | undefined;
  let partial = "";
  let reasoning = "";
  let thought = "";
  let spin = 0;
  let md = createMarkdown();
  const status = () => {
    const frame = frames[spin % frames.length];
    const lead = !busy ? "" : reasoning ? `${frame} thinking… ${k(Math.round(reasoning.length / 4))} tokens · esc to stop · ` : `${frame} esc to stop · `;
    return pc.dim(`${lead}${s.model} · ${k(s.usage?.input ?? 0)}/${k(s.contextWindow)} · in ${k(s.meta.inputTokens)} out ${k(s.meta.outputTokens)} · ${visible(tilde(s.cwd))}`);
  };
  const prompt = () => (asking ? [`${pc.yellow("run this command?")} ${pc.bold("[y/N]")} ${pc.dim("enter or n refuses, esc aborts the turn")}`] : []);
  const frame = () => [...(partial ? [visible(partial)] : []), ...prompt(), status(), ...input.lines()];
  const draw = () => r.setLive(frame());
  const commit = (lines: string[]) => r.commit(lines, frame());
  const flush = () => {
    const p = partial;
    partial = "";
    if (p) commit([md(p)]);
  };
  const think = () => {
    if (reasoning) commit([pc.dim(`thought for ${k(Math.round(reasoning.length / 4))} tokens (ctrl+o to expand)`)]);
    if (reasoning) thought = reasoning;
    reasoning = "";
  };
  const fail = (line: string) => commit([`${pc.bold(pc.red("error:"))} ${line}`]);
  const onEvent = (e: AgentEvent) => {
    if (e.type === "reasoning") return (reasoning += e.delta), draw();
    if (e.type === "retry") {
      partial = reasoning = "";
      md = createMarkdown();
      return commit([pc.dim(`retrying (attempt ${e.attempt + 1})`)]);
    }
    think();
    if (e.type === "notice") commit([pc.dim(e.text)]);
    else if (e.type === "text") {
      const lines = (partial + e.delta).split("\n");
      partial = lines.pop()!;
      if (lines.length) commit(lines.map(md));
      else draw();
    } else if (e.type === "tool_start") {
      flush();
      commit([pc.bold("● " + visible(e.description)), pc.dim("  $ " + visible(e.command))]);
    } else if (e.type === "tool_end" && e.output !== "[refused by user]") {
      const lines = e.output.split("\n").filter((l) => l.trim());
      const last = lines.pop() ?? "";
      commit([...lines.slice(-6), last].map((l) => pc.dim("  " + visible(l))));
    }
  };
  const exit = (code: number, reason: string, error = "") => {
    ac.abort();
    r.clear();
    t.stop();
    process.stderr.write(error);
    journal(s.dir, "end", { reason });
    process.exit(code);
  };
  const command = async (text: string) => {
    const [name, arg] = [text.split(" ")[0], text.slice(text.indexOf(" ") + 1).trim()];
    if (name === "/compact") return compactNow(s, onEvent, ac.signal);
    if (name === "/model" && (!text.includes(" ") || !arg)) return fail("/model needs a model name, for example: /model anthropic/claude-opus-5.5");
    if (name === "/model") return void (s.model = s.meta.model = arg);
    if (name === "/clear") {
      journal(s.dir, "end", { reason: "done" });
      return open(undefined, s.model);
    }
    return submit(s, text, onEvent, ac.signal);
  };
  const run = async () => {
    busy = true;
    const timer = setInterval(() => asking || (spin++, draw()), 80);
    for (let text; (text = queue.shift()) !== undefined; ) {
      commit([pc.bold("> " + visible(text))]);
      ac = new AbortController();
      md = createMarkdown();
      const err = await command(text).then(
        () => undefined,
        (e: Error) => e,
      );
      think();
      if (err && !ac.signal.aborted) {
        partial = "";
        journal(s.dir, "error", { kind: err instanceof ProviderError ? err.kind : "fatal", status: (err as ProviderError).status, message: err.message });
        fail(plain(err));
      }
      flush();
    }
    clearInterval(timer);
    busy = false;
    draw();
  };
  const answer = (key: Key) => {
    const a = asking!;
    if (key.kind === "esc") ac.abort();
    else if (key.kind === "enter" || (key.kind === "text" && key.text === "n")) commit([pc.dim("  refused")]);
    else if (!(key.kind === "text" && key.text === "y")) return;
    asking = undefined;
    a.resolve(key.kind !== "enter" && !(key.kind === "text" && key.text === "n"));
  };
  const onKey = (key: Key) => {
    if (key.kind === "ctrl-c") {
      if (!input.text) return exit(0, busy ? "aborted" : "done");
      input.clear();
    } else if (asking) answer(key);
    else if (key.kind === "text" || key.kind === "paste") input.insert(key.text);
    else if (key.kind === "alt-enter") input.insert("\n");
    else if (key.kind === "backspace") input.backspace();
    else if (key.kind === "up") input.up();
    else if (key.kind === "down") input.down();
    else if (key.kind === "esc") busy && ac.abort();
    else if (key.kind === "ctrl-o") {
      if (thought) commit(thought.split("\n").flatMap((l) => wrap(visible(l), t.columns - 2).map((w) => pc.dim("  " + w))));
      thought = "";
    } else if (input.text === "/exit") return exit(0, busy ? "aborted" : "done");
    else if (input.text) {
      queue.push(input.take());
      if (!busy) void run();
    }
    draw();
  };
  const t = startTerminal(onKey, () => r.resize());
  const r = createRenderer(t);
  process.on("SIGTERM", () => exit(143, "aborted"));
  process.on("SIGINT", () => exit(130, "aborted"));
  process.on("SIGHUP", () => exit(129, "aborted"));
  process.on("uncaughtException", (e) => {
    journal(s.dir, "error", { kind: "fatal", message: e.message });
    exit(1, "error", `error: ${plain(e)}\n`);
  });
  if (o.resume !== undefined) commit([pc.dim(`resumed session ${basename(s!.dir)} · ${s!.meta.turns} turns · ${visible(tilde(s!.cwd))}`)]);
  draw();
}
