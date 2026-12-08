import { join } from "node:path";
import { EMPTY_TRIES, MAX_TRIES, type RetryInfo, withRetry } from "../llm/retry";
import { type Message, type Provider, ProviderError, type StreamEvent, type ToolCall } from "../llm/types";
import { journal } from "../session/journal";
import { type Meta, saveMeta } from "../session/store";
import { lastGood, insertToolResult, reload, saveTranscript } from "../session/transcript";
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

export function errorMessage(error: Error) {
  if (!(error instanceof ProviderError)) return error.message;
  if (error.kind === "auth") return `the provider refused the API key (${error.message}); set MIZERO_API_KEY or apiKey in ~/.mizero/config.json`;
  if (error.kind === "retryable") return `${error.message} after ${MAX_TRIES} tries; try again later, or check baseURL in ~/.mizero/config.json or MIZERO_BASE_URL`;
  if (error.kind === "empty") return `the model returned an empty reply ${EMPTY_TRIES} times; try again, or check model in ~/.mizero/config.json`;
  if (error.kind === "overflow") return "the conversation is too long for the model; start a new run with a shorter prompt";
  return `the provider rejected the request (${error.message}); check model and baseURL in ~/.mizero/config.json`;
}

function repair(messages: Message[]) {
  const out: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "tool") continue;
    out.push(message);
    if (message.role !== "assistant" || !message.toolCalls) continue;
    const ids = new Set(message.toolCalls.map((call) => call.id));
    for (let toolResult = messages[i + 1]; toolResult?.role === "tool"; toolResult = messages[++i + 1]) if (ids.delete(toolResult.toolCallId)) out.push(toolResult);
    for (const id of ids) out.push({ role: "tool", toolCallId: id, content: "[interrupted]" });
  }
  const changed = out.length !== messages.length || out.some((entry, i) => entry !== messages[i]);
  messages.splice(0, messages.length, ...out);
  return changed;
}

function turnHelpers(session: Session, emit: (event: AgentEvent) => void, signal: AbortSignal) {
  let saved = session.messages.length;
  const notes: Message[] = [];
  const reloadEdits = async () => {
    const reloaded = await reload(session.dir, session.meta.transcriptHash, session.messages, saved);
    if (!reloaded) return false;
    session.messages = reloaded.messages;
    session.usage = undefined;
    notes.push({ role: "user", content: reloaded.note });
    return true;
  };
  const saveTranscriptAndMeta = async () => {
    session.meta.transcriptHash = await saveTranscript(join(session.dir, "transcript.json"), session.messages);
    saved = session.messages.length;
    await saveMeta(session.dir, session.meta);
  };
  const reloadAndSave = async () => {
    await reloadEdits();
    await saveTranscriptAndMeta();
  };
  const onRetry = (info: RetryInfo) => {
    journal(session.dir, "retry", info);
    emit({ type: "retry", ...info });
  };
  const shrink = async (reason: string) => {
    const compacted = await compact(session, signal, onRetry);
    if (!compacted) return false;
    session.messages = compacted.messages;
    session.usage = undefined;
    await saveTranscriptAndMeta();
    journal(session.dir, "compact", { reason, before: compacted.before, after: compacted.after });
    emit({ type: "notice", text: `compacted the conversation: ${compacted.before} messages to ${compacted.after}` });
    return true;
  };
  const repairAndSave = async () => {
    const edited = await reloadEdits();
    if (repair(session.messages) || edited) await saveTranscriptAndMeta();
  };
  return { notes, reloadEdits, saveTranscriptAndMeta, reloadAndSave, onRetry, shrink, repairAndSave };
}

export async function compactNow(session: Session, emit: (event: AgentEvent) => void, signal: AbortSignal) {
  const operations = turnHelpers(session, emit, signal);
  await operations.repairAndSave();
  session.messages.push(...operations.notes.splice(0));
  if (await operations.shrink("command")) return;
  await operations.saveTranscriptAndMeta();
  emit({ type: "notice", text: "nothing to compact yet" });
}

export async function submit(session: Session, text: string, emit: (event: AgentEvent) => void, signal: AbortSignal) {
  const start = Date.now();
  const { notes, reloadEdits, saveTranscriptAndMeta, reloadAndSave, onRetry, shrink, repairAndSave } = turnHelpers(session, emit, signal);
  session.messages.push({ role: "user", content: text });
  let reply = "";
  let canRevert = false;
  for (;;) {
    await repairAndSave();
    if ((session.usage?.input || estimate(session.system, session.messages)) > session.contextWindow - RESERVE && (await shrink("threshold"))) canRevert = false;
    session.turn++;
    const ask = () =>
      withRetry(
        async () => {
          let content = "";
          let reasoning = "";
          let finish = "other";
          let usage: Session["usage"];
          const toolCalls: ToolCall[] = [];
          journal(session.dir, "request", { turn: session.turn, messages: session.messages.length, tools: 1 });
          const stream = session.provider.stream({ model: session.model, system: session.system, messages: session.messages, tools: [bashSpec], maxOutputTokens: session.maxOutputTokens, signal });
          for await (const event of stream) {
            if (event.type === "text") content += event.delta;
            else if (event.type === "reasoning") reasoning += event.delta;
            else if (event.type === "tool_call") toolCalls.push(event.call);
            else if (event.type === "usage") {
              usage = event;
              journal(session.dir, "usage", { input: event.input, output: event.output, cachedInput: event.cachedInput });
            } else finish = event.finish;
            if (event.type === "text" || event.type === "reasoning") emit(event);
          }
          if (!content && !toolCalls.length) throw new ProviderError("empty", "the model returned an empty reply");
          return { content, reasoning, toolCalls, finish, usage };
        },
        { signal, onRetry },
      );
    const tried: string[] = [];
    let result: Awaited<ReturnType<typeof ask>> | undefined;
    while (!result)
      try {
        result = await ask();
      } catch (error) {
        if (!(error instanceof ProviderError) || tried.includes(error.kind)) throw error;
        tried.push(error.kind);
        const last = error.kind === "rejected_input" && error.status && canRevert ? await lastGood(session.dir) : undefined;
        if (!last && !(error.kind === "overflow" && (await shrink("overflow")))) throw error;
        journal(session.dir, "error", { kind: error.kind, status: error.status, message: error.message });
        if (last) {
          session.messages = [...last, { role: "user", content: `[harness] the provider rejected the request (HTTP ${error.status}); transcript.json was restored from transcript.last_good.json` }];
          session.usage = undefined;
          notes.length = 0;
          await saveTranscriptAndMeta();
          journal(session.dir, "revert", { reason: "rejected_input" });
          emit({ type: "notice", text: "the provider rejected the request; restored the last good transcript" });
        }
        canRevert = false;
      }
    canRevert = true;
    session.usage = result.usage;
    session.meta.turns = session.turn;
    session.meta.inputTokens += result.usage?.input ?? 0;
    session.meta.outputTokens += result.usage?.output ?? 0;
    await saveTranscript(join(session.dir, "transcript.last_good.json"), session.messages);
    session.messages.push({ role: "assistant", content: result.content, ...(result.reasoning && { reasoning: result.reasoning }), ...(result.toolCalls.length && { toolCalls: result.toolCalls }) });
    await reloadAndSave();
    let call = 0;
    for (const toolCall of result.toolCalls) {
      const parsedArgs = parseBashArgs(toolCall.arguments);
      const command = typeof parsedArgs === "string" ? "" : parsedArgs.command;
      const note = (content: string) => ({ content, cwd: session.cwd, exit: null, seconds: 0, killed: false, path: "" });
      emit({ type: "tool_start", id: toolCall.id, description: typeof parsedArgs === "string" ? "" : parsedArgs.description, command });
      const out =
        toolCall.name !== "bash"
          ? note(`error: unknown tool ${toolCall.name}`)
          : command && session.approve && !(await session.approve(command))
            ? note("[refused by user]")
            : await runBash(toolCall.arguments, { dir: session.dir, turn: session.turn, call: ++call, cwd: session.cwd, timeoutS: session.timeoutS, maxChars: session.maxChars, keyVar: session.keyVar, signal }, parsedArgs);
      session.meta.trackedCwd = session.cwd = out.cwd;
      journal(session.dir, "tool", { id: toolCall.id, command, exit: out.exit, seconds: out.seconds, killed: out.killed, output: out.path });
      await reloadEdits();
      insertToolResult(session.messages, { role: "tool", toolCallId: toolCall.id, content: out.content });
      await saveTranscriptAndMeta();
      emit({ type: "tool_end", id: toolCall.id, output: out.content, exit: out.exit, seconds: out.seconds, killed: out.killed });
    }
    signal.throwIfAborted();
    const joined = reply + result.content;
    const done = !result.toolCalls.length && result.finish !== "length";
    reply = result.toolCalls.length ? "" : joined;
    if (!result.toolCalls.length && !done) session.messages.push({ role: "user", content: "[harness] Your reply was cut off at the output limit. Continue exactly where it stopped." });
    const line = statusLine({ turn: session.turn, context: result.usage?.input ?? 0, window: session.contextWindow, input: session.meta.inputTokens, output: session.meta.outputTokens, ms: Date.now() - start });
    session.messages.push(...notes.splice(0), { role: "user", content: line });
    await reloadAndSave();
    emit({ type: "status", line });
    if (done) return joined;
  }
}
