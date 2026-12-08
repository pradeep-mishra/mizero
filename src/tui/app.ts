import { homedir } from "node:os";
import { basename } from "node:path";
import pc from "picocolors";
import type { AgentEvent } from "../agent/events";
import { compactNow, plain, type Session, submit } from "../agent/loop";
import { k as formatTokens } from "../agent/status";
import { setup } from "../headless";
import { ProviderError } from "../llm/types";
import { journal } from "../session/journal";
import { createInput } from "./input";
import { createMarkdown, visible } from "./markdown";
import { createRenderer, wrap } from "./renderer";
import { type Key, startTerminal } from "./terminal";

const tilde = (path: string, home = homedir()) => (path === home || path.startsWith(home + "/") ? "~" + path.slice(home.length) : path);

const spinnerFrames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export async function app(options: { confirm: boolean; model?: string; resume?: string }) {
  let session: Session;
  const open = async (resume?: string, model = options.model) => {
    session = await setup({ model, resume, keyLater: true });
    if (options.confirm) session.approve = (command) => (abortController.signal.aborted ? Promise.resolve(true) : new Promise((resolve) => ((asking = { command, resolve }), draw())));
  };
  try {
    await open(options.resume);
  } catch (error) {
    process.stderr.write(`error: ${plain(error as Error)}\n`);
    return void (process.exitCode = 1);
  }
  let abortController = new AbortController();
  const queue: string[] = [];
  const input = createInput();
  let busy = false;
  let asking: { command: string; resolve: (approved: boolean) => void } | undefined;
  let partial = "";
  let reasoning = "";
  let thought = "";
  let spin = 0;
  let renderMarkdown = createMarkdown();
  const status = () => {
    const frame = spinnerFrames[spin % spinnerFrames.length];
    const lead = !busy ? "" : reasoning ? `${frame} thinking… ${formatTokens(Math.round(reasoning.length / 4))} tokens · esc to stop · ` : `${frame} esc to stop · `;
    return pc.dim(`${lead}${session.model} · ${formatTokens(session.usage?.input ?? 0)}/${formatTokens(session.contextWindow)} · in ${formatTokens(session.meta.inputTokens)} out ${formatTokens(session.meta.outputTokens)} · ${visible(tilde(session.cwd))}`);
  };
  const prompt = () => (asking ? [`${pc.yellow("run this command?")} ${pc.bold("[y/N]")} ${pc.dim("enter or n refuses, esc aborts the turn")}`] : []);
  const frame = () => [...(partial ? [visible(partial)] : []), ...prompt(), status(), ...input.lines()];
  const draw = () => renderer.setLive(frame());
  const commit = (lines: string[]) => renderer.commit(lines, frame());
  const flush = () => {
    const pending = partial;
    partial = "";
    if (pending) commit([renderMarkdown(pending)]);
  };
  const think = () => {
    if (reasoning) commit([pc.dim(`thought for ${formatTokens(Math.round(reasoning.length / 4))} tokens (ctrl+o to expand)`)]);
    if (reasoning) thought = reasoning;
    reasoning = "";
  };
  const fail = (line: string) => commit([`${pc.bold(pc.red("error:"))} ${line}`]);
  const onEvent = (event: AgentEvent) => {
    if (event.type === "reasoning") return (reasoning += event.delta), draw();
    if (event.type === "retry") {
      partial = reasoning = "";
      renderMarkdown = createMarkdown();
      return commit([pc.dim(`retrying (attempt ${event.attempt + 1})`)]);
    }
    think();
    if (event.type === "notice") commit([pc.dim(event.text)]);
    else if (event.type === "text") {
      const lines = (partial + event.delta).split("\n");
      partial = lines.pop()!;
      if (lines.length) commit(lines.map(renderMarkdown));
      else draw();
    } else if (event.type === "tool_start") {
      flush();
      commit([pc.bold("● " + visible(event.description)), pc.dim("  $ " + visible(event.command))]);
    } else if (event.type === "tool_end" && event.output !== "[refused by user]") {
      const lines = event.output.split("\n").filter((line) => line.trim());
      const last = lines.pop() ?? "";
      commit([...lines.slice(-6), last].map((line) => pc.dim("  " + visible(line))));
    }
  };
  const exit = (code: number, reason: string, error = "") => {
    abortController.abort();
    renderer.clear();
    terminal.stop();
    process.stderr.write(error);
    journal(session.dir, "end", { reason });
    process.exit(code);
  };
  const command = async (text: string) => {
    const [name, arg] = [text.split(" ")[0], text.slice(text.indexOf(" ") + 1).trim()];
    if (name === "/compact") return compactNow(session, onEvent, abortController.signal);
    if (name === "/model" && (!text.includes(" ") || !arg)) return fail("/model needs a model name, for example: /model anthropic/claude-opus-5.5");
    if (name === "/model") return void (session.model = session.meta.model = arg);
    if (name === "/clear") {
      journal(session.dir, "end", { reason: "done" });
      return open(undefined, session.model);
    }
    return submit(session, text, onEvent, abortController.signal);
  };
  const run = async () => {
    busy = true;
    const timer = setInterval(() => asking || (spin++, draw()), 80);
    for (let text; (text = queue.shift()) !== undefined; ) {
      commit([pc.bold("> " + visible(text))]);
      abortController = new AbortController();
      renderMarkdown = createMarkdown();
      const err = await command(text).then(
        () => undefined,
        (error: Error) => error,
      );
      think();
      if (err && !abortController.signal.aborted) {
        partial = "";
        journal(session.dir, "error", { kind: err instanceof ProviderError ? err.kind : "fatal", status: (err as ProviderError).status, message: err.message });
        fail(plain(err));
      }
      flush();
    }
    clearInterval(timer);
    busy = false;
    draw();
  };
  const answer = (key: Key) => {
    const pendingAsk = asking!;
    if (key.kind === "esc") abortController.abort();
    else if (key.kind === "enter" || (key.kind === "text" && key.text === "n")) commit([pc.dim("  refused")]);
    else if (!(key.kind === "text" && key.text === "y")) return;
    asking = undefined;
    pendingAsk.resolve(key.kind !== "enter" && !(key.kind === "text" && key.text === "n"));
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
    else if (key.kind === "esc") busy && abortController.abort();
    else if (key.kind === "ctrl-o") {
      if (thought) commit(thought.split("\n").flatMap((line) => wrap(visible(line), terminal.columns - 2).map((row) => pc.dim("  " + row))));
      thought = "";
    } else if (input.text === "/exit") return exit(0, busy ? "aborted" : "done");
    else if (input.text) {
      queue.push(input.take());
      if (!busy) void run();
    }
    draw();
  };
  const terminal = startTerminal(onKey, () => renderer.resize());
  const renderer = createRenderer(terminal);
  process.on("SIGTERM", () => exit(143, "aborted"));
  process.on("SIGINT", () => exit(130, "aborted"));
  process.on("SIGHUP", () => exit(129, "aborted"));
  process.on("uncaughtException", (error) => {
    journal(session.dir, "error", { kind: "fatal", message: error.message });
    exit(1, "error", `error: ${plain(error)}\n`);
  });
  if (options.resume !== undefined) commit([pc.dim(`resumed session ${basename(session!.dir)} · ${session!.meta.turns} turns · ${visible(tilde(session!.cwd))}`)]);
  draw();
}
