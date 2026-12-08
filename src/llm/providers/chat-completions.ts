import { parseSse } from "../sse";
import { ProviderError } from "../types";
import type { Message, Provider, StreamEvent, ToolCall } from "../types";

const FINISH = { stop: "stop", tool_calls: "tool_calls", length: "length" } as const;

function wireMessage(message: Message) {
  if (message.role === "tool") return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  if (message.role === "assistant" && message.toolCalls?.length)
    return {
      role: "assistant",
      content: message.content,
      tool_calls: message.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })),
    };
  return { role: message.role, content: message.content };
}

function withCacheControl<T extends { content: unknown }>(message: T) {
  if (typeof message.content !== "string" || !message.content) return message;
  return { ...message, content: [{ type: "text", text: message.content, cache_control: { type: "ephemeral" } }] };
}

function retryAfter(header: string | null): number | undefined {
  if (!header || !/^\d+$/.test(header.trim())) return undefined;
  const milliseconds = Number(header) * 1000;
  return milliseconds <= 30000 ? milliseconds : undefined;
}

function httpError(status: number, body: string, header: string | null): ProviderError {
  let kind: ProviderError["kind"] = "fatal";
  if (status === 429 || status >= 500) kind = "retryable";
  else if (status === 401 || status === 403) kind = "auth";
  else if (status === 400 || status === 422)
    kind = status === 400 && /context.length|maximum context|too long/i.test(body) ? "overflow" : "rejected_input";
  return new ProviderError(kind, `HTTP ${status}`, { status, body, retryAfterMs: retryAfter(header) });
}

export function createChatCompletions(config: { baseURL: string; auth: () => Promise<Record<string, string>>; cacheControl?: boolean }): Provider {
  return {
    id: "chat-completions",
    async *stream(req) {
      const headers = await config.auth();
      const wire = [{ role: "system", content: req.system }, ...req.messages.map(wireMessage)];
      const body = JSON.stringify({
        model: req.model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: req.maxOutputTokens,
        messages: config.cacheControl ? wire.map((message, i) => (i === 0 || i === wire.length - 1 ? withCacheControl(message) : message)) : wire,
        ...(req.tools.length && { tools: req.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) }),
      });
      let response: Response;
      try {
        response = await fetch(`${config.baseURL}/chat/completions`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body,
          signal: req.signal,
        });
      } catch (error) {
        if (req.signal.aborted) throw error;
        throw new ProviderError("retryable", "network error");
      }
      if (!response.ok) throw httpError(response.status, await response.text(), response.headers.get("retry-after"));

      const calls = new Map<number | string, ToolCall>();
      let finish: StreamEvent & { type: "done" } = { type: "done", finish: "other" };
      try {
        for await (const data of parseSse(response.body as unknown as AsyncIterable<Uint8Array>)) {
          const json = JSON.parse(data);
          if (json.error) {
            const text = String(json.error.message ?? "stream error");
            throw new ProviderError("retryable", "stream error", { body: text });
          }
          if (json.usage)
            yield {
              type: "usage",
              input: json.usage.prompt_tokens ?? 0,
              output: json.usage.completion_tokens ?? 0,
              ...(json.usage.prompt_tokens_details?.cached_tokens !== undefined && {
                cachedInput: json.usage.prompt_tokens_details.cached_tokens,
              }),
            };
          const choice = json.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta ?? {};
          if (delta.content) yield { type: "text", delta: delta.content };
          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (reasoning) yield { type: "reasoning", delta: reasoning };
          for (const toolDelta of delta.tool_calls ?? []) {
            const call = calls.get(toolDelta.index ?? toolDelta.id) ?? { id: "", name: "", arguments: "" };
            if (toolDelta.id) call.id = toolDelta.id;
            if (toolDelta.function?.name) call.name += toolDelta.function.name;
            if (toolDelta.function?.arguments) call.arguments += toolDelta.function.arguments;
            calls.set(toolDelta.index ?? toolDelta.id, call);
          }
          if (choice.finish_reason === "error")
            throw new ProviderError("retryable", "stream error", { body: "finish_reason error" });
          if (choice.finish_reason)
            finish = { type: "done", finish: FINISH[choice.finish_reason as keyof typeof FINISH] ?? "other" };
        }
      } catch (error) {
        if (req.signal.aborted || error instanceof ProviderError) throw error;
        throw new ProviderError("retryable", "stream interrupted");
      }
      for (const [, call] of calls) {
        if (!call.id || !call.name) throw new ProviderError("rejected_input", "tool call without id or name");
        yield { type: "tool_call", call };
      }
      yield finish;
    },
  };
}
