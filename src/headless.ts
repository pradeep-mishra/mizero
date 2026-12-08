import { join } from "node:path";
import { plain, type Session, submit } from "./agent/loop";
import type { AgentEvent } from "./agent/events";
import { systemPrompt } from "./agent/prompt";
import { loadConfig } from "./config";
import { createChatCompletions } from "./llm/providers/chat-completions";
import { ProviderError } from "./llm/types";
import { journal } from "./session/journal";
import { createSession, loadSession, saveMeta } from "./session/store";
import { saveTranscript } from "./session/transcript";

export async function setup(o: { model?: string; resume?: string; keyLater?: boolean }, onDir?: (dir: string) => void): Promise<Session> {
  const { config, auth, keyVar } = await loadConfig({ model: o.model });
  if (!o.keyLater) await auth();
  const session = o.resume === undefined ? { ...(await createSession({ cwd: process.cwd(), model: config.model })), messages: [], notice: "" } : await loadSession(o.resume || undefined);
  if (session.notice) process.stderr.write(`${session.notice}\n`);
  const cwd = session.meta.trackedCwd;
  const dir = session.dir;
  onDir?.(dir);
  if (o.resume !== undefined) {
    session.meta.model = config.model;
    session.meta.transcriptHash = await saveTranscript(join(dir, "transcript.json"), session.messages);
    await saveMeta(dir, session.meta);
  }
  journal(dir, "start", { model: config.model, cwd, resumed: o.resume !== undefined });
  const system = await systemPrompt({ cwd, model: config.model, transcriptPath: join(dir, "transcript.json") });
  return {
    provider: createChatCompletions({ baseURL: config.baseURL, auth, cacheControl: config.cacheControl }),
    model: config.model,
    system,
    maxOutputTokens: config.maxOutputTokens,
    contextWindow: config.contextWindow,
    messages: session.messages,
    dir,
    cwd,
    turn: session.meta.turns,
    timeoutS: config.bashTimeoutS,
    maxChars: config.toolOutputMaxChars,
    keyVar,
    meta: session.meta,
  };
}

export async function headless(prompt: string, o: { json: boolean; model?: string; resume?: string }) {
  const ac = new AbortController();
  let code = 130;
  const stop = (c: number) => () => {
    code = c;
    ac.abort();
  };
  process.on("SIGINT", stop(130));
  process.on("SIGTERM", stop(143));
  const emit = (e: AgentEvent) => {
    if (o.json) process.stdout.write(JSON.stringify(e) + "\n");
    else if (e.type === "tool_start") process.stderr.write(`$ ${e.command}\n`);
    else if (e.type === "notice") process.stderr.write(`${e.text}\n`);
    else if (e.type === "retry") process.stderr.write(`retry ${e.attempt} in ${e.waitMs < 1000 ? "<1" : Math.round(e.waitMs / 1000)}s\n`);
  };
  let dir = "";
  try {
    const s = await setup(o, (d) => (dir = d));
    const reply = await submit(s, prompt, emit, ac.signal);
    journal(dir, "end", { reason: "done" });
    if (o.json) emit({ type: "done", reply });
    else process.stdout.write(reply + "\n");
  } catch (e) {
    if (ac.signal.aborted) {
      if (dir) journal(dir, "end", { reason: "aborted" });
      if (o.json) emit({ type: "error", kind: "aborted", message: "aborted" });
      return void (process.exitCode = code);
    }
    if (dir) {
      journal(dir, "error", { kind: e instanceof ProviderError ? e.kind : "fatal", status: (e as ProviderError).status, message: (e as Error).message });
      journal(dir, "end", { reason: "error" });
    }
    const message = plain(e as Error);
    if (o.json) emit({ type: "error", kind: e instanceof ProviderError ? e.kind : "fatal", message });
    else process.stderr.write(`error: ${message}\n`);
    process.exitCode = 1;
  }
}
