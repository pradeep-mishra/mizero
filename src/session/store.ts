import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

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

export async function loadSession(id?: string) {
  const dir = join(root(), id ?? (await readdir(root())).sort().at(-1) ?? "");
  const meta: Meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
  const messages = JSON.parse(await readFile(join(dir, "transcript.json"), "utf8"));
  return { dir, meta, messages };
}

export function saveMeta(dir: string, meta: Meta) {
  return writeAtomic(join(dir, "meta.json"), JSON.stringify(meta, null, 2));
}

export async function writeAtomic(path: string, data: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, data);
  await rename(`${path}.tmp`, path);
}
