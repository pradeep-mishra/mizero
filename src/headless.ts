import { join } from "node:path";
import { errorMessage, type Session, submit } from "./agent/loop";
import type { AgentEvent } from "./agent/events";
import { systemPrompt } from "./agent/prompt";
import { loadConfig } from "./config";
import { createChatCompletions } from "./llm/providers/chat-completions";
import { ProviderError } from "./llm/types";
import { journal } from "./session/journal";
import { createSession, loadSession, saveMeta } from "./session/store";
import { saveTranscript } from "./session/transcript";

export async function setup(options: { model?: string; resume?: string; keyLater?: boolean }, onDir?: (dir: string) => void): Promise<Session> {
  const { config, auth, keyVar } = await loadConfig({ model: options.model });
  if (!options.keyLater) await auth();
  const session = options.resume === undefined ? { ...(await createSession({ cwd: process.cwd(), model: config.model })), messages: [], notice: "" } : await loadSession(options.resume || undefined);
  if (session.notice) process.stderr.write(`${session.notice}\n`);
  const cwd = session.meta.trackedCwd;
  const dir = session.dir;
  onDir?.(dir);
  if (options.resume !== undefined) {
    session.meta.model = config.model;
    session.meta.transcriptHash = await saveTranscript(join(dir, "transcript.json"), session.messages);
    await saveMeta(dir, session.meta);
  }
  journal(dir, "start", { model: config.model, cwd, resumed: options.resume !== undefined });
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

export async function headless(prompt: string, options: { json: boolean; model?: string; resume?: string }) {
  const abortController = new AbortController();
  let code = 130;
  const stop = (exitCode: number) => () => {
    code = exitCode;
    abortController.abort();
  };
  process.on("SIGINT", stop(130));
  process.on("SIGTERM", stop(143));
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
    stop(141)();
  });
  const emit = (event: AgentEvent) => {
    if (options.json) process.stdout.write(JSON.stringify(event) + "\n");
    else if (event.type === "tool_start") process.stderr.write(`$ ${event.command}\n`);
    else if (event.type === "notice") process.stderr.write(`${event.text}\n`);
    else if (event.type === "retry") process.stderr.write(`retry ${event.attempt} in ${event.waitMs < 1000 ? "<1" : Math.round(event.waitMs / 1000)}s\n`);
  };
  let dir = "";
  try {
    const session = await setup(options, (sessionDir) => (dir = sessionDir));
    const reply = await submit(session, prompt, emit, abortController.signal);
    journal(dir, "end", { reason: "done" });
    if (options.json) emit({ type: "done", reply });
    else process.stdout.write(reply + "\n");
  } catch (error) {
    if (abortController.signal.aborted) {
      if (dir) journal(dir, "end", { reason: "aborted" });
      if (options.json) emit({ type: "error", kind: "aborted", message: "aborted" });
      return void (process.exitCode = code);
    }
    if (dir) {
      journal(dir, "error", { kind: error instanceof ProviderError ? error.kind : "fatal", status: (error as ProviderError).status, message: (error as Error).message });
      journal(dir, "end", { reason: "error" });
    }
    const message = errorMessage(error as Error);
    if (options.json) emit({ type: "error", kind: error instanceof ProviderError ? error.kind : "fatal", message });
    else process.stderr.write(`error: ${message}\n`);
    process.exitCode = 1;
  }
}
