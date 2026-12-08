import { homedir } from "node:os";
import pc from "picocolors";
import type { AgentEvent } from "../agent/events";
import { compactNow, plain, type Session, submit } from "../agent/loop";
import { k } from "../agent/status";
import { setup } from "../headless";
import { journal } from "../session/journal";
import { createRenderer } from "./renderer";
import { type Key, startTerminal } from "./terminal";

const tilde = (p: string, h = homedir()) => (p === h || p.startsWith(h + "/") ? "~" + p.slice(h.length) : p);

const clean = (text: string) => text.replace(/\t/g, "  ").replace(/\x1b\[[\d;?]*[ -/]*[@-~]|[\x00-\x09\x0b-\x1f\x7f]/g, "");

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
  const status = () => pc.dim(`${s.model} · ${k(s.usage?.input ?? 0)}/${k(s.contextWindow)} · in ${k(s.meta.inputTokens)} out ${k(s.meta.outputTokens)} · ${tilde(s.cwd)}`);
  const draw = () => r.setLive([status(), "> " + input]);
  const exit = (code: number) => {
    ac.abort();
    r.clear();
    t.stop();
    journal(s.dir, "end", { reason: "exit" });
    process.exit(code);
  };
  const run = async () => {
    busy = true;
    for (let text; (text = queue.shift()) !== undefined; ) {
      r.commit([pc.bold("> " + text)]);
      const emit = (e: AgentEvent) => e.type === "notice" && r.commit([pc.dim(e.text)]);
      const out = await (text === "/compact" ? compactNow(s, emit, ac.signal).then(() => "") : submit(s, text, emit, ac.signal)).then(
        (reply) => (reply ? clean(reply).replace(/\n+$/, "").split("\n") : []),
        (e) => [`${pc.bold(pc.red("error:"))} ${plain(e)}`],
      );
      draw();
      if (out.length) r.commit(out);
    }
    busy = false;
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
