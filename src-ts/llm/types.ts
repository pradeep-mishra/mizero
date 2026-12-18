export type ToolCall = { id: string; name: string; arguments: string };

export type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; reasoning?: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export type ToolSpec = { name: string; description: string; parameters: object };

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "usage"; input: number; output: number; cachedInput?: number }
  | { type: "done"; finish: "stop" | "tool_calls" | "length" | "other" };

export interface Provider {
  id: string;
  stream(req: {
    model: string;
    system: string;
    messages: Message[];
    tools: ToolSpec[];
    maxOutputTokens: number;
    signal: AbortSignal;
  }): AsyncIterable<StreamEvent>;
}

export class ProviderError extends Error {
  kind: "retryable" | "empty" | "overflow" | "rejected_input" | "auth" | "fatal";
  status?: number;
  retryAfterMs?: number;
  body?: string;
  constructor(
    kind: ProviderError["kind"],
    message: string,
    extra: { status?: number; retryAfterMs?: number; body?: string } = {},
  ) {
    super(message);
    this.kind = kind;
    Object.assign(this, extra);
  }
}
