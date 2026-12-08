import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULTS = {
  provider: "chat-completions",
  baseURL: "https://openrouter.ai/api/v1",
  model: "anthropic/claude-opus-5.5",
  contextWindow: 200000,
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
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`cannot read ${path}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`invalid JSON in ${path}`);
  }
}

export async function loadConfig(flags: Partial<Config> = {}) {
  const env = process.env;
  const { apiKey, ...file } = await readFileConfig(join(env.HOME ?? homedir(), ".mizero", "config.json"));
  const fromEnv = {
    ...(env.MIZERO_PROVIDER && { provider: env.MIZERO_PROVIDER }),
    ...(env.MIZERO_BASE_URL && { baseURL: env.MIZERO_BASE_URL }),
    ...(env.MIZERO_MODEL && { model: env.MIZERO_MODEL }),
  };
  const config: Config = { ...DEFAULTS, ...(file as Partial<Config>), ...fromEnv, ...flags };
  if (config.provider !== "chat-completions") throw new Error(`unknown provider: ${config.provider}`);
  const keyVar = typeof apiKey === "string" && apiKey.startsWith("$") ? apiKey.slice(1) : undefined;
  const auth = async () => {
    const key = env.MIZERO_API_KEY || (keyVar ? env[keyVar] : typeof apiKey === "string" ? apiKey : undefined);
    if (!key) throw new Error("no API key: set apiKey in ~/.mizero/config.json or MIZERO_API_KEY");
    return { authorization: `Bearer ${key}` };
  };
  return { config, auth, keyVar };
}
