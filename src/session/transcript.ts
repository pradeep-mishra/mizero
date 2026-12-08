import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Message } from "../llm/types";
import { journal } from "./journal";
import { writeAtomic } from "./store";

const sha = (data: string) => createHash("sha256").update(data).digest("hex");

export const valid = (v: any): v is Message[] =>
  Array.isArray(v) &&
  v.every(
    (m, i) =>
      m?.constructor === Object &&
      ["user", "assistant", "tool"].includes(m.role) &&
      typeof m.content === "string" &&
      (m.toolCalls === undefined || (Array.isArray(m.toolCalls) && m.toolCalls.every((c: any) => [c?.id, c?.name, c?.arguments].every((s) => typeof s === "string")))) &&
      (m.role !== "tool" || (typeof m.toolCallId === "string" && v.slice(0, i).some((p) => p.role === "assistant" && p.toolCalls?.some((c: any) => c.id === m.toolCallId)))),
  );

export async function saveTranscript(path: string, messages: Message[]) {
  const data = JSON.stringify(messages, null, 2);
  await writeAtomic(path, data);
  return sha(data);
}

export async function lastGood(dir: string) {
  const m = JSON.parse(await readFile(join(dir, "transcript.last_good.json"), "utf8").catch(() => "null"));
  return valid(m) ? m : undefined;
}

export function place(out: Message[], m: Message & { role: "tool" }) {
  let i = out.findLastIndex((p) => p.role === "assistant" && p.toolCalls?.some((c) => c.id === m.toolCallId));
  if (i < 0) return;
  while (out[i + 1]?.role === "tool") i++;
  out.splice(i + 1, 0, m);
}

export async function reload(dir: string, hash: string, messages: Message[], saved: number) {
  if (!hash) return;
  try {
    const data = await readFile(join(dir, "transcript.json"), "utf8");
    if (sha(data) === hash) return;
    const file = JSON.parse(data);
    if (!valid(file)) throw new Error("not a valid message list");
    const out = [...file, ...messages.slice(saved)];
    journal(dir, "transcript_edit", { before: saved, after: file.length });
    return { messages: out, note: `[harness] transcript.json was edited: ${saved} messages before, ${file.length} after` };
  } catch (e) {
    const error = (e as Error).message;
    journal(dir, "transcript_edit", { error });
    return { messages, note: `[harness] transcript.json could not be loaded (${error})` };
  }
}
