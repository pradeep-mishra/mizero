import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Message } from "../llm/types";

export type Meta = {
  id: string;
  cwd: string;
  model: string;
  createdAt: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  transcriptHash: string;
  trackedCwd: string;
};

export async function createSession(o: { cwd: string; model: string }) {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const id = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${randomBytes(2).toString("hex")}`;
  const dir = join(root(), id);
  await mkdir(join(dir, "outputs"), { recursive: true });
  const meta: Meta = { id, cwd: o.cwd, model: o.model, createdAt: d.toISOString(), turns: 0, inputTokens: 0, outputTokens: 0, transcriptHash: "", trackedCwd: o.cwd };
  await saveMeta(dir, meta);
  return { id, dir, meta };
}

const root = () => join(process.env.HOME || homedir(), ".mizero", "sessions");

const valid = (v: any): v is Message[] =>
  Array.isArray(v) &&
  v.every(
    (m, i) =>
      m?.constructor === Object &&
      ["user", "assistant", "tool"].includes(m.role) &&
      typeof m.content === "string" &&
      (m.toolCalls === undefined || (Array.isArray(m.toolCalls) && m.toolCalls.every((c: any) => [c?.id, c?.name, c?.arguments].every((s) => typeof s === "string")))) &&
      (m.role !== "tool" || (typeof m.toolCallId === "string" && v.slice(0, i).some((p) => p.role === "assistant" && p.toolCalls?.some((c: any) => c.id === m.toolCallId)))),
  );

export async function loadSession(id?: string) {
  const ids = (await readdir(root()).catch(() => [])).sort();
  const name = id ?? ids.at(-1);
  if (!name) throw new Error(`no session to resume in ${root()}`);
  if (!ids.includes(name)) throw new Error(`no session named ${name} in ${root()}`);
  const dir = join(root(), name);
  const read = (f: string) => readFile(join(dir, f), "utf8").then(JSON.parse).catch(() => undefined);
  const meta: Meta = await read("meta.json");
  if (!meta) throw new Error(`session ${name} has no readable meta.json`);
  let messages = await read("transcript.json");
  let notice = "";
  if (!valid(messages)) {
    messages = await read("transcript.last_good.json");
    notice = "transcript.json is invalid; resuming from transcript.last_good.json";
  }
  if (!valid(messages)) throw new Error(`session ${name} has no valid transcript.json or transcript.last_good.json`);
  return { dir, meta, messages, notice };
}

export function saveMeta(dir: string, meta: Meta) {
  return writeAtomic(join(dir, "meta.json"), JSON.stringify(meta, null, 2));
}

export async function writeAtomic(path: string, data: string) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}
