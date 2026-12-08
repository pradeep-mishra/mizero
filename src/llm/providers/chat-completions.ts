import { parseSse } from "../sse";
import { ProviderError } from "../types";
import type { Message, Provider, StreamEvent, ToolCall } from "../types";

const FINISH = { stop: "stop", tool_calls: "tool_calls", length: "length" } as const;

function wireMessage(m: Message) {
  if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
  if (m.role === "assistant" && m.toolCalls?.length)
    return {
      role: "assistant",
      content: m.content,
      tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })),
    };
  return { role: m.role, content: m.content };
}

function mark<T extends { content: unknown }>(m: T) {
  if (typeof m.content !== "string" || !m.content) return m;
  return { ...m, content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }] };
}

function retryAfter(h: string | null): number | undefined {
  if (!h || !/^\d+$/.test(h.trim())) return undefined;
  const ms = Number(h) * 1000;
  return ms <= 30000 ? ms : undefined;
}

function httpError(status: number, body: string, header: string | null): ProviderError {
  let kind: ProviderError["kind"] = "fatal";
  if (status === 429 || status >= 500) kind = "retryable";
  else if (status === 401 || status === 403) kind = "auth";
  else if (status === 400 || status === 422)
    kind = status === 400 && /context.length|maximum context|too long/i.test(body) ? "overflow" : "rejected_input";
  return new ProviderError(kind, `HTTP ${status}`, { status, body, retryAfterMs: retryAfter(header) });
}

export function createChatCompletions(cfg: { baseURL: string; auth: () => Promise<Record<string, string>>; cacheControl?: boolean }): Provider {
  return {
    id: "chat-completions",
    async *stream(req) {
      const headers = await cfg.auth();
      const wire = [{ role: "system", content: req.system }, ...req.messages.map(wireMessage)];
      const body = JSON.stringify({
        model: req.model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: req.maxOutputTokens,
        messages: cfg.cacheControl ? wire.map((m, i) => (i === 0 || i === wire.length - 1 ? mark(m) : m)) : wire,
        ...(req.tools.length && { tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })) }),
      });
      let res: Response;
      try {
        res = await fetch(`${cfg.baseURL}/chat/completions`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body,
          signal: req.signal,
        });
      } catch (e) {
        if (req.signal.aborted) throw e;
        throw new ProviderError("retryable", "network error");
      }
      if (!res.ok) throw httpError(res.status, await res.text(), res.headers.get("retry-after"));

      const calls = new Map<number | string, ToolCall>();
      let finish: StreamEvent & { type: "done" } = { type: "done", finish: "other" };
      try {
        for await (const data of parseSse(res.body as unknown as AsyncIterable<Uint8Array>)) {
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
          const d = choice.delta ?? {};
          if (d.content) yield { type: "text", delta: d.content };
          const reasoning = d.reasoning_content ?? d.reasoning;
          if (reasoning) yield { type: "reasoning", delta: reasoning };
          for (const t of d.tool_calls ?? []) {
            const c = calls.get(t.index ?? t.id) ?? { id: "", name: "", arguments: "" };
            if (t.id) c.id = t.id;
            if (t.function?.name) c.name += t.function.name;
            if (t.function?.arguments) c.arguments += t.function.arguments;
            calls.set(t.index ?? t.id, c);
          }
          if (choice.finish_reason === "error")
            throw new ProviderError("retryable", "stream error", { body: "finish_reason error" });
          if (choice.finish_reason)
            finish = { type: "done", finish: FINISH[choice.finish_reason as keyof typeof FINISH] ?? "other" };
        }
      } catch (e) {
        if (req.signal.aborted || e instanceof ProviderError) throw e;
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
