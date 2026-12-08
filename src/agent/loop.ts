import { join } from "node:path";
import { EMPTY_TRIES, MAX_TRIES, type RetryInfo, withRetry } from "../llm/retry";
import { type Message, type Provider, ProviderError, type StreamEvent, type ToolCall } from "../llm/types";
import { journal } from "../session/journal";
import { type Meta, saveMeta } from "../session/store";
import { lastGood, place, reload, saveTranscript } from "../session/transcript";
import { bashSpec, parseBashArgs, runBash } from "../tools/bash";
import { compact, estimate, RESERVE } from "./compact";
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
  approve?: (command: string) => Promise<boolean>;
};

export function plain(e: Error) {
  if (!(e instanceof ProviderError)) return e.message;
  if (e.kind === "auth") return `the provider refused the API key (${e.message}); set MIZERO_API_KEY or apiKey in ~/.mizero/config.json`;
  if (e.kind === "retryable") return `${e.message} after ${MAX_TRIES} tries; try again later, or check baseURL in ~/.mizero/config.json or MIZERO_BASE_URL`;
  if (e.kind === "empty") return `the model returned an empty reply ${EMPTY_TRIES} times; try again, or check model in ~/.mizero/config.json`;
  if (e.kind === "overflow") return "the conversation is too long for the model; start a new run with a shorter prompt";
  return `the provider rejected the request (${e.message}); check model and baseURL in ~/.mizero/config.json`;
}

function repair(m: Message[]) {
  const out: Message[] = [];
  for (let i = 0; i < m.length; i++) {
    const a = m[i]!;
    if (a.role === "tool") continue;
    out.push(a);
    if (a.role !== "assistant" || !a.toolCalls) continue;
    const ids = new Set(a.toolCalls.map((c) => c.id));
    for (let t = m[i + 1]; t?.role === "tool"; t = m[++i + 1]) if (ids.delete(t.toolCallId)) out.push(t);
    for (const id of ids) out.push({ role: "tool", toolCallId: id, content: "[interrupted]" });
  }
  const changed = out.length !== m.length || out.some((x, i) => x !== m[i]);
  m.splice(0, m.length, ...out);
  return changed;
}

function ops(s: Session, emit: (e: AgentEvent) => void, signal: AbortSignal) {
  let saved = s.messages.length;
  const notes: Message[] = [];
  const sync = async () => {
    const r = await reload(s.dir, s.meta.transcriptHash, s.messages, saved);
    if (!r) return false;
    s.messages = r.messages;
    s.usage = undefined;
    notes.push({ role: "user", content: r.note });
    return true;
  };
  const write = async () => {
    s.meta.transcriptHash = await saveTranscript(join(s.dir, "transcript.json"), s.messages);
    saved = s.messages.length;
    await saveMeta(s.dir, s.meta);
  };
  const save = async () => {
    await sync();
    await write();
  };
  const onRetry = (i: RetryInfo) => {
    journal(s.dir, "retry", i);
    emit({ type: "retry", ...i });
  };
  const shrink = async (reason: string) => {
    const c = await compact(s, signal, onRetry);
    if (!c) return false;
    s.messages = c.messages;
    s.usage = undefined;
    await write();
    journal(s.dir, "compact", { reason, before: c.before, after: c.after });
    emit({ type: "notice", text: `compacted the conversation: ${c.before} messages to ${c.after}` });
    return true;
  };
  const fix = async () => {
    const edited = await sync();
    if (repair(s.messages) || edited) await write();
  };
  return { notes, sync, write, save, onRetry, shrink, fix };
}

export async function compactNow(s: Session, emit: (e: AgentEvent) => void, signal: AbortSignal) {
  const o = ops(s, emit, signal);
  await o.fix();
  s.messages.push(...o.notes.splice(0));
  if (await o.shrink("command")) return;
  await o.write();
  emit({ type: "notice", text: "nothing to compact yet" });
}

export async function submit(s: Session, text: string, emit: (e: AgentEvent) => void, signal: AbortSignal) {
  const start = Date.now();
  const { notes, sync, write, save, onRetry, shrink, fix } = ops(s, emit, signal);
  s.messages.push({ role: "user", content: text });
  let reply = "";
  let good = false;
  for (;;) {
    await fix();
    if ((s.usage?.input || estimate(s.system, s.messages)) > s.contextWindow - RESERVE && (await shrink("threshold"))) good = false;
    s.turn++;
    const ask = () =>
      withRetry(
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
              usage = e;
              journal(s.dir, "usage", { input: e.input, output: e.output, cachedInput: e.cachedInput });
            } else finish = e.finish;
            if (e.type === "text" || e.type === "reasoning") emit(e);
          }
          if (!content && !toolCalls.length) throw new ProviderError("empty", "the model returned an empty reply");
          return { content, reasoning, toolCalls, finish, usage };
        },
        { signal, onRetry },
      );
    const recover = async (e: unknown, done: string[]): Promise<Awaited<ReturnType<typeof ask>>> => {
      if (!(e instanceof ProviderError) || done.includes(e.kind)) throw e;
      const last = e.kind === "rejected_input" && e.status && good ? await lastGood(s.dir) : undefined;
      if (!last && !(e.kind === "overflow" && (await shrink("overflow")))) throw e;
      journal(s.dir, "error", { kind: e.kind, status: e.status, message: e.message });
      if (last) {
        s.messages = [...last, { role: "user", content: `[harness] the provider rejected the request (HTTP ${e.status}); transcript.json was restored from transcript.last_good.json` }];
        s.usage = undefined;
        notes.length = 0;
        await write();
        journal(s.dir, "revert", { reason: "rejected_input" });
        emit({ type: "notice", text: "the provider rejected the request; restored the last good transcript" });
      }
      good = false;
      return ask().catch((x) => recover(x, [...done, e.kind]));
    };
    const r = await ask().catch((e) => recover(e, []));
    good = true;
    s.usage = r.usage;
    s.meta.turns = s.turn;
    s.meta.inputTokens += r.usage?.input ?? 0;
    s.meta.outputTokens += r.usage?.output ?? 0;
    await saveTranscript(join(s.dir, "transcript.last_good.json"), s.messages);
    s.messages.push({ role: "assistant", content: r.content, ...(r.reasoning && { reasoning: r.reasoning }), ...(r.toolCalls.length && { toolCalls: r.toolCalls }) });
    await save();
    let call = 0;
    for (const c of r.toolCalls) {
      const a = parseBashArgs(c.arguments);
      emit({ type: "tool_start", id: c.id, description: typeof a === "string" ? "" : a.description, command: typeof a === "string" ? "" : a.command });
      const ok = c.name !== "bash" || typeof a === "string" || !s.approve || (await s.approve(a.command));
      const out = !ok
        ? { content: "[refused by user]", cwd: s.cwd, exit: null, seconds: 0, killed: false, path: "" }
        : c.name === "bash"
          ? await runBash(c.arguments, { dir: s.dir, turn: s.turn, call: ++call, cwd: s.cwd, timeoutS: s.timeoutS, maxChars: s.maxChars, keyVar: s.keyVar, signal }, a)
          : { content: `error: unknown tool ${c.name}`, cwd: s.cwd, exit: null, seconds: 0, killed: false, path: "" };
      s.meta.trackedCwd = s.cwd = out.cwd;
      journal(s.dir, "tool", { id: c.id, command: typeof a === "string" ? "" : a.command, exit: out.exit, seconds: out.seconds, killed: out.killed, output: out.path });
      await sync();
      place(s.messages, { role: "tool", toolCallId: c.id, content: out.content });
      await write();
      emit({ type: "tool_end", id: c.id, output: out.content, exit: out.exit, seconds: out.seconds, killed: out.killed });
    }
    signal.throwIfAborted();
    const joined = reply + r.content;
    const done = !r.toolCalls.length && r.finish !== "length";
    reply = r.toolCalls.length ? "" : joined;
    if (!r.toolCalls.length && !done) s.messages.push({ role: "user", content: "[harness] Your reply was cut off at the output limit. Continue exactly where it stopped." });
    const line = statusLine({ turn: s.turn, context: r.usage?.input ?? 0, window: s.contextWindow, input: s.meta.inputTokens, output: s.meta.outputTokens, ms: Date.now() - start });
    s.messages.push(...notes.splice(0), { role: "user", content: line });
    await save();
    emit({ type: "status", line });
    if (done) return joined;
  }
}
