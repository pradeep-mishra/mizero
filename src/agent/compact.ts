import { type RetryInfo, withRetry } from "../llm/retry";
import type { Message } from "../llm/types";
import type { Session } from "./loop";

export const RESERVE = 16000;
const ASK =
  "Summarize the conversation above for a continuation. Use these headings: Goal, Constraints, Done, In progress, Decisions, Next steps, Critical context. Keep file paths, error messages and names verbatim.";

export const size = (m: Message) => (m.content.length + (m.role === "assistant" ? (m.toolCalls ?? []).reduce((n, c) => n + c.arguments.length, 0) : 0)) / 4;

export const estimate = (system: string, messages: Message[]) => system.length / 4 + messages.reduce((n, m) => n + size(m), 0);

export function cut(messages: Message[], budget: number) {
  let i = messages.length;
  for (let kept = 0; i > 0 && kept + size(messages[i - 1]!) <= budget; i--) kept += size(messages[i - 1]!);
  while (i > 0 && messages[i]?.role === "tool") i--;
  return i;
}

export async function compact(s: Session, signal: AbortSignal, onRetry: (i: RetryInfo) => void) {
  const at = cut(s.messages, Math.min(20000, (s.contextWindow - RESERVE) / 2));
  if (!at) return;
  const head = s.messages.slice(0, at);
  const reply = await withRetry(
    async () => {
      let text = "";
      for await (const e of s.provider.stream({ model: s.model, system: s.system, messages: [...head, { role: "user", content: ASK }], tools: [], maxOutputTokens: s.maxOutputTokens, signal }))
        if (e.type === "text") text += e.delta;
      return text;
    },
    { signal, onRetry },
  );
  if (!reply.trim()) throw new Error("the model returned an empty summary; nothing was compacted");
  const messages: Message[] = [{ role: "user", content: `<summary>\n${reply.trim()}\n</summary>` }, ...s.messages.slice(at)];
  return { messages, before: s.messages.length, after: messages.length };
}
