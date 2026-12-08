import { createHash } from "node:crypto";
import type { Message } from "../llm/types";
import { writeAtomic } from "./store";

export async function saveTranscript(path: string, messages: Message[]) {
  const data = JSON.stringify(messages, null, 2);
  await writeAtomic(path, data);
  return createHash("sha256").update(data).digest("hex");
}
