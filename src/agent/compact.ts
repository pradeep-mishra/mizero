import { type RetryInfo, withRetry } from "../llm/retry";
import type { Message } from "../llm/types";
import type { Session } from "./loop";

export const RESERVE = 16000;
const SUMMARY_PROMPT =
  "Summarize the conversation above for a continuation. Use these headings: Goal, Constraints, Done, In progress, Decisions, Next steps, Critical context. Keep file paths, error messages and names verbatim.";

export const tokenEstimate = (message: Message) => (message.content.length + (message.role === "assistant" ? (message.toolCalls ?? []).reduce((total, call) => total + call.arguments.length, 0) : 0)) / 4;

export const estimate = (system: string, messages: Message[]) => system.length / 4 + messages.reduce((total, message) => total + tokenEstimate(message), 0);

export function tailStart(messages: Message[], budget: number) {
  let index = messages.length;
  for (let kept = 0; index > 0 && kept + tokenEstimate(messages[index - 1]!) <= budget; index--) kept += tokenEstimate(messages[index - 1]!);
  while (index > 0 && messages[index]?.role === "tool") index--;
  return index;
}

export async function compact(session: Session, signal: AbortSignal, onRetry: (info: RetryInfo) => void) {
  const tailIndex = tailStart(session.messages, Math.min(20000, (session.contextWindow - RESERVE) / 2));
  if (!tailIndex) return;
  const older = session.messages.slice(0, tailIndex);
  const reply = await withRetry(
    async () => {
      let text = "";
      for await (const event of session.provider.stream({ model: session.model, system: session.system, messages: [...older, { role: "user", content: SUMMARY_PROMPT }], tools: [], maxOutputTokens: session.maxOutputTokens, signal }))
        if (event.type === "text") text += event.delta;
      return text;
    },
    { signal, onRetry },
  );
  if (!reply.trim()) throw new Error("the model returned an empty summary; nothing was compacted");
  const messages: Message[] = [{ role: "user", content: `<summary>\n${reply.trim()}\n</summary>` }, ...session.messages.slice(tailIndex)];
  return { messages, before: session.messages.length, after: messages.length };
}
