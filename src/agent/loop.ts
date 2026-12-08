import { withRetry } from "../llm/retry";
import type { Message, Provider, StreamEvent, ToolCall } from "../llm/types";
import { bashSpec, parseBashArgs, runBash } from "../tools/bash";
import type { AgentEvent } from "./events";

export type Session = {
  provider: Provider;
  model: string;
  system: string;
  maxOutputTokens: number;
  messages: Message[];
  dir: string;
  cwd: string;
  turn: number;
  timeoutS: number;
  maxChars: number;
  keyVar?: string;
  usage?: StreamEvent & { type: "usage" };
};

export async function submit(s: Session, text: string, emit: (e: AgentEvent) => void, signal: AbortSignal) {
  s.messages.push({ role: "user", content: text });
  let reply = "";
  for (;;) {
    s.turn++;
    const r = await withRetry(
      async () => {
        let content = "";
        let reasoning = "";
        let finish = "other";
        const toolCalls: ToolCall[] = [];
        const stream = s.provider.stream({ model: s.model, system: s.system, messages: s.messages, tools: [bashSpec], maxOutputTokens: s.maxOutputTokens, signal });
        for await (const e of stream) {
          if (e.type === "text") content += e.delta;
          else if (e.type === "reasoning") reasoning += e.delta;
          else if (e.type === "tool_call") toolCalls.push(e.call);
          else if (e.type === "usage") s.usage = e;
          else finish = e.finish;
          if (e.type === "text" || e.type === "reasoning") emit(e);
        }
        return { content, reasoning, toolCalls, finish };
      },
      { signal, onRetry: (i) => emit({ type: "retry", ...i }) },
    );
    s.messages.push({ role: "assistant", content: r.content, ...(r.reasoning && { reasoning: r.reasoning }), ...(r.toolCalls.length && { toolCalls: r.toolCalls }) });
    let call = 0;
    for (const c of r.toolCalls) {
      const a = parseBashArgs(c.arguments);
      emit({ type: "tool_start", id: c.id, description: typeof a === "string" ? "" : a.description, command: typeof a === "string" ? "" : a.command });
      const out =
        c.name === "bash"
          ? await runBash(c.arguments, { dir: s.dir, turn: s.turn, call: ++call, cwd: s.cwd, timeoutS: s.timeoutS, maxChars: s.maxChars, keyVar: s.keyVar, signal })
          : { content: `error: unknown tool ${c.name}`, cwd: s.cwd, exit: null, seconds: 0, killed: false };
      s.cwd = out.cwd;
      s.messages.push({ role: "tool", toolCallId: c.id, content: out.content });
      emit({ type: "tool_end", id: c.id, output: out.content, exit: out.exit, seconds: out.seconds, killed: out.killed });
    }
    signal.throwIfAborted();
    const joined = reply + r.content;
    if (!r.toolCalls.length && r.finish !== "length") return joined;
    reply = r.toolCalls.length ? "" : joined;
    if (!r.toolCalls.length) s.messages.push({ role: "user", content: "[harness] Your reply was cut off at the output limit. Continue exactly where it stopped." });
  }
}
