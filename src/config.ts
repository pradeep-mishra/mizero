import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULTS = {
  provider: "chat-completions",
  baseURL: "https://openrouter.ai/api/v1",
  model: "anthropic/claude-opus-5.5",
  contextWindow: 400000,
  maxOutputTokens: 32000,
  bashTimeoutS: 120,
  toolOutputMaxChars: 30000,
  cacheControl: true,
};

export type Config = typeof DEFAULTS;

async function readFileConfig(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`cannot read ${path}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {}
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`invalid JSON in ${path}`);
  return data as Record<string, unknown>;
}

export async function loadConfig(flags: Partial<Config> = {}) {
  const env = process.env;
  const { apiKey, ...file } = await readFileConfig(join(env.HOME || homedir(), ".mizero", "config.json"));
  const fromEnv = {
    ...(env.MIZERO_PROVIDER && { provider: env.MIZERO_PROVIDER }),
    ...(env.MIZERO_BASE_URL && { baseURL: env.MIZERO_BASE_URL }),
    ...(env.MIZERO_MODEL && { model: env.MIZERO_MODEL }),
  };
  const config: Config = { ...DEFAULTS, ...(file as Partial<Config>), ...fromEnv, ...Object.fromEntries(Object.entries(flags).filter(([, value]) => value !== undefined)) };
  if (config.provider !== "chat-completions") throw new Error(`unknown provider: ${config.provider}`);
  if (typeof config.cacheControl !== "boolean") throw new Error("cacheControl must be true or false");
  const ref = typeof apiKey === "string" && apiKey.startsWith("$");
  const keyVar = ref ? (apiKey as string).slice(1) || undefined : undefined;
  const key = env.MIZERO_API_KEY || (ref ? keyVar && env[keyVar] : typeof apiKey === "string" ? apiKey : undefined);
  const missing = `no API key: set ${keyVar ? `$${keyVar}, ` : ""}apiKey in ~/.mizero/config.json or MIZERO_API_KEY`;
  const auth = async () => {
    if (!key) throw new Error(missing);
    return { authorization: `Bearer ${key}` };
  };
  return { config, auth, keyVar };
}
