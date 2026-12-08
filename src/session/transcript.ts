import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Message } from "../llm/types";
import { journal } from "./journal";
import { writeAtomic } from "./store";

const sha = (data: string) => createHash("sha256").update(data).digest("hex");

export const isMessageList = (value: any): value is Message[] =>
  Array.isArray(value) &&
  value.every(
    (message, i) =>
      message?.constructor === Object &&
      ["user", "assistant", "tool"].includes(message.role) &&
      typeof message.content === "string" &&
      (message.toolCalls === undefined || (Array.isArray(message.toolCalls) && message.toolCalls.every((call: any) => [call?.id, call?.name, call?.arguments].every((field) => typeof field === "string")))) &&
      (message.role !== "tool" || (typeof message.toolCallId === "string" && value.slice(0, i).some((earlier) => earlier.role === "assistant" && earlier.toolCalls?.some((call: any) => call.id === message.toolCallId)))),
  );

export async function saveTranscript(path: string, messages: Message[]) {
  const data = JSON.stringify(messages, null, 2);
  await writeAtomic(path, data);
  return sha(data);
}

export async function lastGood(dir: string) {
  const messages = JSON.parse(await readFile(join(dir, "transcript.last_good.json"), "utf8").catch(() => "null"));
  return isMessageList(messages) ? messages : undefined;
}

export function insertToolResult(messages: Message[], message: Message & { role: "tool" }) {
  let i = messages.findLastIndex((earlier) => earlier.role === "assistant" && earlier.toolCalls?.some((call) => call.id === message.toolCallId));
  if (i < 0) return;
  while (messages[i + 1]?.role === "tool") i++;
  messages.splice(i + 1, 0, message);
}

export async function reload(dir: string, hash: string, messages: Message[], saved: number) {
  if (!hash) return;
  try {
    const data = await readFile(join(dir, "transcript.json"), "utf8");
    if (sha(data) === hash) return;
    const file = JSON.parse(data);
    if (!isMessageList(file)) throw new Error("not a valid message list");
    const out = [...file, ...messages.slice(saved)];
    journal(dir, "transcript_edit", { before: saved, after: file.length });
    return { messages: out, note: `[harness] transcript.json was edited: ${saved} messages before, ${file.length} after` };
  } catch (caught) {
    const error = (caught as Error).message;
    journal(dir, "transcript_edit", { error });
    return { messages, note: `[harness] transcript.json could not be loaded (${error})` };
  }
}
