import { homedir } from "node:os";
import { basename } from "node:path";
import pc from "picocolors";
import stringWidth from "string-width";
import { estimate } from "../agent/compact";
import type { AgentEvent } from "../agent/events";
import { compactNow, errorMessage, type Session, submit } from "../agent/loop";
import { formatTokens } from "../agent/status";
import { setup } from "../headless";
import { ProviderError } from "../llm/types";
import { journal } from "../session/journal";
import { createInput } from "./input";
import { createMarkdown, escapeControls } from "./markdown";
import { createRenderer, look, setBackground, wrap, wrapWords } from "./renderer";
import { type Key, startTerminal } from "./terminal";

const classes = { read: ["read", "file"], search: ["searched", "pattern"], shell: ["ran", "shell command"] } as const;
type Class = keyof typeof classes;
const classify = (command: string): Class => {
  const [first = "", second = ""] = command.split("|")[0]!.trim().split(/\s+/);
  if (/[\x00-\x1f\x7f]/.test(command)) return "shell";
  if (["cat", "head", "tail", "less", "bat"].includes(first) || (first === "sed" && second === "-n")) return "read";
  return ["grep", "rg", "find", "fd", "ls"].includes(first) ? "search" : "shell";
};

const tilde = (path: string, home = homedir()) => (path === home || path.startsWith(home + "/") ? "~" + path.slice(home.length) : path);

export async function app(options: { confirm: boolean; model?: string; resume?: string }) {
  let session: Session;
  let used = 0;
  const openSession = async (resume?: string, model = options.model) => {
    session = await setup({ model, resume, keyLater: true });
    used = resume !== undefined ? Math.round(estimate(session.system, session.messages)) : 0;
    if (options.confirm) session.approve = (command) => (abortController.signal.aborted ? Promise.resolve(true) : new Promise((resolve) => ((asking = { command, resolve, at: Date.now() }), draw())));
  };
  try {
    await openSession(options.resume);
  } catch (error) {
    process.stderr.write(`error: ${errorMessage(error as Error)}\n`);
    return void (process.exitCode = 1);
  }
  let abortController = new AbortController();
  const queue: string[] = [];
  const input = createInput();
  let busy = false;
  let asking: { command: string; resolve: (approved: boolean) => void; at: number } | undefined;
  let skipped = false;
  let reasoning = "";
  let thought = "";
  let spinTick = 0;
  let wrote = false;
  let replied = false;
  let retrying = "";
  let running = "";
  let run: Class[] = [];
  type Call = { command: string; output?: string; exit?: number | string | null; killed?: boolean };
  let calls: Call[] = [];
  let finished: Call[] = [];
  let markdown = createMarkdown();
  const cut = (text: string, width: number) => {
    if (stringWidth(text) <= width) return text;
    let kept = "";
    for (const char of text) {
      if (stringWidth(kept + char) >= width) break;
      kept += char;
    }
    return kept + look.ellipsis;
  };
  const status = (width: number) => {
    used = session.usage?.input ?? used;
    const fields = [
      `${formatTokens(used)}/${formatTokens(session.contextWindow)}`,
      session.model,
      `in ${formatTokens(session.meta.inputTokens)} out ${formatTokens(session.meta.outputTokens)}`,
      escapeControls(tilde(session.cwd)),
    ];
    let lead = busy ? "esc to stop · " : "";
    const text = () => lead + fields.join(" · ");
    while (fields.length > 1 && stringWidth(text()) > width) fields.pop();
    if (stringWidth(text()) > width) lead = "";
    return pc.dim(cut(text(), width));
  };
  const activity = (width: number) => {
    const label = running ? `running ${running}` : retrying ? retrying : reasoning ? `thinking… ${formatTokens(Math.round(reasoning.length / 4))} tokens` : wrote ? "writing…" : "waiting for the model…";
    return pc.dim(cut(`  ${look.spinner[spinTick % look.spinner.length]} ${label}`, width));
  };
  const question = "run this command? [y/N]";
  const prompt = (width: number) => {
    if (!asking) return { lead: [] as string[], hint: [] as string[] };
    const hint = "enter or n refuses, esc stops the turn";
    if (stringWidth(`  ${question} ${hint}`) <= width) return { lead: [`  ${pc.yellow("run this command?")} ${pc.bold("[y/N]")} ${pc.dim(hint)}`], hint: [] };
    return { lead: [stringWidth(`  ${question}`) <= width ? `  ${pc.yellow("run this command?")} ${pc.bold("[y/N]")}` : "  " + pc.yellow(cut(question, width - 2))], hint: [pc.dim(cut(`  ${hint}`, width))] };
  };
  const strip = (extra = 0) => {
    const width = terminal.columns;
    const confirm = prompt(width);
    const { rows, row, col } = input.view(width, Math.max(1, Math.min(8, terminal.rows - 3 - confirm.lead.length)));
    const room = terminal.rows - rows.length - 3 - confirm.lead.length;
    const activityRows = busy && !asking && room >= 2 ? ["", activity(width)] : [];
    const hintRows = room - activityRows.length >= 1 ? confirm.hint : [];
    const left = room - activityRows.length - hintRows.length;
    const command = asking ? ["", ...wrapWords(escapeControls(asking.command), Math.max(1, width - 4)).map((row, index) => (index ? "    " : "  " + pc.dim(look.shellMark)) + row)] : [];
    const commandShown = left > 0 ? command.slice(-left) : [];
    const live = markdown.push("", width).live;
    const content = live.length && gap ? ["", ...live] : live;
    const shown = left - commandShown.length > 0 ? content.slice(-(left - commandShown.length)) : [];
    const tailRows = [...commandShown, ...confirm.lead, ...hintRows, ...activityRows];
    const base = shown.length + tailRows.length + rows.length + 3;
    const pad = Array<string>(Math.max(0, terminal.rows - renderer.shown() - extra - base)).fill("");
    const above = [...shown, ...pad, ...tailRows];
    const lines = [...above, look.rule(width), ...rows, look.rule(width), status(width)];
    if (asking && lines.length > terminal.rows) return { lines: lines.slice(0, terminal.rows), cursor: { row: 0, col: Math.min(width - 1, stringWidth(confirm.lead[0]!)), hidden: true } };
    if (asking) return { lines, cursor: { row: above.length - hintRows.length - 1, col: Math.min(width - 1, 2 + stringWidth(question)), hidden: true } };
    return { lines, cursor: { row: above.length + 1 + row, col } };
  };
  const draw = () => {
    const { lines, cursor } = strip();
    renderer.setLive(lines, cursor);
  };
  let gap = false;
  let last: string | undefined;
  let started = false;
  const commit = (lines: string[], bar = false) => {
    const out = (gap || (bar && started)) && last !== "" ? ["", ...lines] : lines;
    last = lines.at(-1);
    const { lines: next, cursor } = strip(out.flatMap((line) => wrap(line, terminal.columns)).length);
    renderer.commit(out, next, cursor);
    gap = bar;
    started = true;
  };
  const flush = () => {
    const rows = markdown.end().commit;
    markdown = createMarkdown();
    if (rows.length) commit(rows);
  };
  const endRun = () => {
    running = "";
    const counts = new Map<Class, number>();
    for (const kind of run) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    run = [];
    if (calls.length) finished = calls;
    calls = [];
    if (!counts.size) return;
    const text = [...counts].map(([kind, n]) => `${classes[kind][0]} ${n} ${classes[kind][1]}${n === 1 ? "" : "s"}`).join(", ");
    const rows = wrapWords(text[0]!.toUpperCase() + text.slice(1), Math.max(8, terminal.columns - 2));
    gap = true;
    commit(rows.map((row) => "  " + pc.dim(row.replace(/\d+/g, (digits) => pc.bold(digits)))));
    gap = true;
  };
  const commitThought = () => {
    if (reasoning) commit([pc.dim(cut(`  thought for ${formatTokens(Math.round(reasoning.length / 4))} tokens (ctrl+o to expand)`, terminal.columns))]);
    if (reasoning) thought = reasoning;
    if (reasoning) gap = true;
    reasoning = "";
  };
  const fail = (line: string) => {
    const [first, ...more] = wrapWords(`error: ${escapeControls(line)}`, Math.max(8, terminal.columns - 2));
    commit([...(gap ? [] : [""]), look.bold(look.red(look.assistant)) + look.bold(look.red("error:")) + first!.slice(6), ...more.map((row) => "  " + row), ""]);
  };
  const onEvent = (event: AgentEvent) => {
    if (event.type !== "retry") retrying = "";
    if (event.type === "reasoning") return (reasoning += event.delta), draw();
    if (event.type === "retry") {
      reasoning = "";
      const shown = wrote;
      if (shown) flush();
      markdown = createMarkdown();
      wrote = false;
      if (shown) commit([pc.dim(`retrying (attempt ${event.attempt + 1})`)]);
      if (event.status) retrying = `the model server is busy (${event.status}), retry ${event.attempt} of 4 in ${Math.ceil(event.waitMs / 1000)}s`;
      return draw();
    }
    if ((event.type === "text" && event.delta.trim()) || event.type === "notice") endRun();
    commitThought();
    if (event.type === "notice") commit([pc.dim(event.text)]);
    else if (event.type === "text") {
      wrote = true;
      replied = true;
      const rows = markdown.push(event.delta, terminal.columns).commit;
      if (rows.length) commit(rows);
      else draw();
    } else if (event.type === "tool_start") {
      wrote = false;
      replied = true;
      flush();
      running = escapeControls(event.command.split("\n")[0]!);
      if (!abortController.signal.aborted) run.push(classify(event.command));
      calls.push({ command: event.command });
    } else if (event.type === "tool_end") {
      running = "";
      Object.assign(calls.at(-1)!, { output: event.output, exit: event.exit, killed: event.killed });
      if (event.output === "[refused by user]" || skipped) run.pop();
      skipped = false;
    }
  };
  const exit = (code: number, reason: string, error = "") => {
    abortController.abort();
    renderer.clear();
    terminal.stop();
    if (error) process.stderr.write(error);
    journal(session.dir, "end", { reason });
    process.exit(code);
  };
  const handleInput = async (text: string) => {
    const [name, arg] = [text.split(" ")[0], text.slice(text.indexOf(" ") + 1).trim()];
    if (name === "/compact") {
      await compactNow(session, onEvent, abortController.signal);
      used = Math.round(estimate(session.system, session.messages));
      return;
    }
    if (name === "/model" && (!text.includes(" ") || !arg)) return fail("/model needs a model name, for example: /model anthropic/claude-opus-5.5");
    if (name === "/model") return void (session.model = session.meta.model = arg);
    if (name === "/clear") {
      journal(session.dir, "end", { reason: "done" });
      return openSession(undefined, session.model);
    }
    return submit(session, text, onEvent, abortController.signal);
  };
  const drainQueue = async () => {
    busy = true;
    const timer = setInterval(() => asking || (spinTick++, draw()), 80);
    for (let text; (text = queue.shift()) !== undefined; ) {
      const width = terminal.columns;
      const rows = text.split("\n").flatMap((line, index) => wrap(escapeControls(line), Math.max(1, width - 2)).map((row, part) => (index || part ? "  " : look.prompt) + row));
      commit(rows.map((row) => look.bar(row + " ".repeat(Math.max(0, width - stringWidth(row))))), true);
      abortController = new AbortController();
      wrote = false;
      replied = false;
      markdown = createMarkdown();
      const failure = await handleInput(text).then(
        () => undefined,
        (error: Error) => error,
      );
      endRun();
      commitThought();
      if (failure && !abortController.signal.aborted) {
        flush();
        journal(session.dir, "error", { kind: failure instanceof ProviderError ? failure.kind : "fatal", status: (failure as ProviderError).status, message: failure.message });
        fail(errorMessage(failure));
      }
      flush();
      if (abortController.signal.aborted && replied) commit([pc.dim("  stopped by esc, the reply above is incomplete")]);
    }
    clearInterval(timer);
    busy = false;
    draw();
  };
  const answer = (key: Key) => {
    const ask = asking!;
    if (Date.now() - ask.at < 300) return;
    const refuse = key.kind === "enter" || (key.kind === "text" && key.text === "n");
    if (key.kind === "esc") (abortController.abort(), (skipped = true));
    else if (refuse) {
      const tail = " · refused";
      gap = true;
      commit([pc.dim("  " + look.shellMark + cut(escapeControls(ask.command), terminal.columns - 4 - tail.length) + tail)]);
      gap = true;
    } else if (!(key.kind === "text" && key.text === "y")) return;
    asking = undefined;
    ask.resolve(!refuse);
  };
  const expand = () => {
    const width = terminal.columns;
    const rows = (thought ? thought.split("\n") : []).flatMap((line) => wrapWords(escapeControls(line), width - 2).map((row) => pc.dim("  " + row)));
    if (rows.length && finished.length) rows.push("");
    for (const call of finished) {
      const lines = call.output?.split("\n") ?? [];
      const tail = call.output === undefined ? undefined : lines.pop();
      while (lines.at(-1) === "") lines.pop();
      wrapWords(escapeControls(call.command), width - 4).forEach((row, index) => rows.push("  " + (index ? "  " : pc.dim(look.shellMark)) + row));
      for (const line of lines) wrapWords(escapeControls(line), width - 4, true).forEach((row, index) => rows.push("  " + (index ? look.wrapped : look.gutter) + pc.dim(row)));
      if (tail) rows.push("  " + pc.dim(look.corner) + (!call.killed && call.exit !== 0 && call.exit !== null ? look.red(tail) : pc.dim(tail)));
    }
    thought = "";
    finished = [];
    if (!rows.length) return;
    gap = true;
    commit(rows);
  };
  const onKey = (key: Key) => {
    if (key.kind === "ctrl-c") {
      if (!input.text) return exit(0, busy ? "aborted" : "done");
      input.clear();
    } else if (key.kind === "osc") {
      const channels = /rgb:(\w+)\/(\w+)\/(\w+)/.exec(key.text)?.slice(1).map((hex) => parseInt(hex, 16) / (16 ** hex.length - 1));
      if (channels) setBackground(0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!);
    } else if (asking) answer(key);
    else if (key.kind === "text" || key.kind === "paste") input.insert(key.text);
    else if (key.kind === "alt-enter" || key.kind === "shift-enter") input.insert("\n");
    else if (key.kind === "backspace") input.backspace();
    else if (key.kind === "delete") input.delete();
    else if (key.kind === "left") input.left();
    else if (key.kind === "right") input.right();
    else if (key.kind === "up") input.up(terminal.columns) || input.previous();
    else if (key.kind === "down") input.down(terminal.columns) || input.next();
    else if (key.kind === "shift-left") input.selectLeft();
    else if (key.kind === "shift-right") input.selectRight();
    else if (key.kind === "shift-up") input.up(terminal.columns, true);
    else if (key.kind === "shift-down") input.down(terminal.columns, true);
    else if (key.kind === "esc") busy && abortController.abort();
    else if (key.kind === "ctrl-o") {
      if (!busy) expand();
    } else if (input.text === "/exit") return exit(0, busy ? "aborted" : "done");
    else if (input.text) {
      queue.push(input.take());
      if (!busy) void drainQueue();
    }
    draw();
  };
  const terminal = startTerminal(onKey, draw);
  const renderer = createRenderer(terminal);
  process.on("SIGTERM", () => exit(143, "aborted"));
  process.on("SIGINT", () => exit(130, "aborted"));
  process.on("SIGHUP", () => exit(129, "aborted"));
  process.on("uncaughtException", (error) => {
    journal(session.dir, "error", { kind: "fatal", message: error.message });
    exit(1, "error", `error: ${errorMessage(error)}\n`);
  });
  if (options.resume !== undefined) commit([pc.dim(cut(`resumed session ${basename(session!.dir)} · ${session!.meta.turns} turns · ${escapeControls(tilde(session!.cwd))}`, terminal.columns))]);
  draw();
}
