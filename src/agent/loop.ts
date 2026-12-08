import { join } from "node:path";
import { MAX_TRIES, withRetry } from "../llm/retry";
import { type Message, type Provider, ProviderError, type StreamEvent, type ToolCall } from "../llm/types";
import { journal } from "../session/journal";
import { type Meta, saveMeta } from "../session/store";
import { saveTranscript } from "../session/transcript";
import { bashSpec, parseBashArgs, runBash } from "../tools/bash";
import type { AgentEvent } from "./events";
import { statusLine } from "./status";

export type Session = {
  provider: Provider;
  model: string;
  system: string;
  maxOutputTokens: number;
  contextWindow: number;
  messages: Message[];
  dir: string;
  cwd: string;
  turn: number;
  timeoutS: number;
  maxChars: number;
  keyVar?: string;
  usage?: StreamEvent & { type: "usage" };
  meta: Meta;
};

export function plain(e: Error) {
  if (!(e instanceof ProviderError)) return e.message;
  if (e.kind === "auth") return `the provider refused the API key (${e.message}); set MIZERO_API_KEY or apiKey in ~/.mizero/config.json`;
  if (e.kind === "retryable") return `${e.message} after ${MAX_TRIES} tries; try again later, or check baseURL in ~/.mizero/config.json or MIZERO_BASE_URL`;
  if (e.kind === "overflow") return "the conversation is too long for the model; start a new run with a shorter prompt";
  return `the provider rejected the request (${e.message}); check model and baseURL in ~/.mizero/config.json`;
}

function repair(m: Message[]) {
  let added = false;
  for (let i = 0; i < m.length; i++) {
    const a = m[i]!;
    if (a.role !== "assistant" || !a.toolCalls) continue;
    let j = i + 1;
    const done = new Set<string>();
    for (let t = m[j]; t?.role === "tool"; t = m[++j]) done.add(t.toolCallId);
    const missing = a.toolCalls.filter((c) => !done.has(c.id)).map((c): Message => ({ role: "tool", toolCallId: c.id, content: "[interrupted]" }));
    m.splice(j, 0, ...missing);
    added ||= missing.length > 0;
  }
  return added;
}

export async function submit(s: Session, text: string, emit: (e: AgentEvent) => void, signal: AbortSignal) {
  const start = Date.now();
  s.messages.push({ role: "user", content: text });
  let reply = "";
  for (;;) {
    if (repair(s.messages)) {
      s.meta.transcriptHash = await saveTranscript(join(s.dir, "transcript.json"), s.messages);
      await saveMeta(s.dir, s.meta);
    }
    s.turn++;
    const r = await withRetry(
      async () => {
        let content = "";
        let reasoning = "";
        let finish = "other";
        let usage: Session["usage"];
        const toolCalls: ToolCall[] = [];
        journal(s.dir, "request", { turn: s.turn, messages: s.messages.length, tools: 1 });
        const stream = s.provider.stream({ model: s.model, system: s.system, messages: s.messages, tools: [bashSpec], maxOutputTokens: s.maxOutputTokens, signal });
        for await (const e of stream) {
          if (e.type === "text") content += e.delta;
          else if (e.type === "reasoning") reasoning += e.delta;
          else if (e.type === "tool_call") toolCalls.push(e.call);
          else if (e.type === "usage") {
            s.usage = usage = e;
            journal(s.dir, "usage", { input: e.input, output: e.output, cachedInput: e.cachedInput });
          } else finish = e.finish;
          if (e.type === "text" || e.type === "reasoning") emit(e);
        }
        return { content, reasoning, toolCalls, finish, usage };
      },
      {
        signal,
        onRetry: (i) => {
          journal(s.dir, "retry", i);
          emit({ type: "retry", ...i });
        },
      },
    );
    s.meta.turns = s.turn;
    s.meta.inputTokens += r.usage?.input ?? 0;
    s.meta.outputTokens += r.usage?.output ?? 0;
    await saveTranscript(join(s.dir, "transcript.last_good.json"), s.messages);
    s.messages.push({ role: "assistant", content: r.content, ...(r.reasoning && { reasoning: r.reasoning }), ...(r.toolCalls.length && { toolCalls: r.toolCalls }) });
    s.meta.transcriptHash = await saveTranscript(join(s.dir, "transcript.json"), s.messages);
    await saveMeta(s.dir, s.meta);
    let call = 0;
    for (const c of r.toolCalls) {
      const a = parseBashArgs(c.arguments);
      emit({ type: "tool_start", id: c.id, description: typeof a === "string" ? "" : a.description, command: typeof a === "string" ? "" : a.command });
      const out =
        c.name === "bash"
          ? await runBash(c.arguments, { dir: s.dir, turn: s.turn, call: ++call, cwd: s.cwd, timeoutS: s.timeoutS, maxChars: s.maxChars, keyVar: s.keyVar, signal }, a)
          : { content: `error: unknown tool ${c.name}`, cwd: s.cwd, exit: null, seconds: 0, killed: false, path: "" };
      s.meta.trackedCwd = s.cwd = out.cwd;
      journal(s.dir, "tool", { id: c.id, command: typeof a === "string" ? "" : a.command, exit: out.exit, seconds: out.seconds, killed: out.killed, output: out.path });
      s.messages.push({ role: "tool", toolCallId: c.id, content: out.content });
      s.meta.transcriptHash = await saveTranscript(join(s.dir, "transcript.json"), s.messages);
      await saveMeta(s.dir, s.meta);
      emit({ type: "tool_end", id: c.id, output: out.content, exit: out.exit, seconds: out.seconds, killed: out.killed });
    }
    signal.throwIfAborted();
    const joined = reply + r.content;
    const done = !r.toolCalls.length && r.finish !== "length";
    reply = r.toolCalls.length ? "" : joined;
    if (!r.toolCalls.length && !done) s.messages.push({ role: "user", content: "[harness] Your reply was cut off at the output limit. Continue exactly where it stopped." });
    const line = statusLine({ turn: s.turn, context: r.usage?.input ?? 0, window: s.contextWindow, input: s.meta.inputTokens, output: s.meta.outputTokens, ms: Date.now() - start });
    s.messages.push({ role: "user", content: line });
    s.meta.transcriptHash = await saveTranscript(join(s.dir, "transcript.json"), s.messages);
    await saveMeta(s.dir, s.meta);
    emit({ type: "status", line });
    if (done) return joined;
  }
}
