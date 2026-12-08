import { join } from "node:path";
import { submit } from "./agent/loop";
import type { AgentEvent } from "./agent/events";
import { systemPrompt } from "./agent/prompt";
import { loadConfig } from "./config";
import { createChatCompletions } from "./llm/providers/chat-completions";
import { ProviderError } from "./llm/types";
import { createSession } from "./session/store";

export async function headless(prompt: string, o: { json: boolean; model?: string }) {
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
    else if (e.type === "retry") process.stderr.write(`retry ${e.attempt} in ${Math.round(e.waitMs / 1000)}s\n`);
  };
  try {
    const { config, auth, keyVar } = await loadConfig({ model: o.model });
    const cwd = process.cwd();
    const { dir } = await createSession({ cwd, model: config.model });
    const system = await systemPrompt({ cwd, model: config.model, transcriptPath: join(dir, "transcript.json") });
    const reply = await submit(
      {
        provider: createChatCompletions({ baseURL: config.baseURL, auth }),
        model: config.model,
        system,
        maxOutputTokens: config.maxOutputTokens,
        messages: [],
        dir,
        cwd,
        turn: 0,
        timeoutS: config.bashTimeoutS,
        maxChars: config.toolOutputMaxChars,
        keyVar,
      },
      prompt,
      emit,
      ac.signal,
    );
    if (o.json) emit({ type: "done", reply });
    else process.stdout.write(reply + "\n");
  } catch (e) {
    if (ac.signal.aborted) {
      if (o.json) emit({ type: "error", kind: "aborted", message: "aborted" });
      return void (process.exitCode = code);
    }
    const message = plain(e as Error);
    if (o.json) emit({ type: "error", kind: e instanceof ProviderError ? e.kind : "fatal", message });
    else process.stderr.write(`error: ${message}\n`);
    process.exitCode = 1;
  }
}

function plain(e: Error) {
  if (!(e instanceof ProviderError)) return e.message;
  if (e.kind === "auth") return `the provider refused the API key (${e.message}); set MIZERO_API_KEY or apiKey in ~/.mizero/config.json`;
  if (e.kind === "retryable") return `${e.message} after 5 tries; check baseURL in ~/.mizero/config.json and try again`;
  if (e.kind === "overflow") return "the conversation is too long for the model; start a new run with a shorter prompt";
  return `the provider rejected the request (${e.message}); check model and baseURL in ~/.mizero/config.json`;
}
