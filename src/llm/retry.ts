import { ProviderError } from "./types";

export const MAX_TRIES = 5;
export const EMPTY_TRIES = 4;
export type RetryInfo = { kind: string; attempt: number; waitMs: number; status?: number };
const MAX_RETRY_AFTER_MS = 30000;

export async function withRetry<T>(
  run: () => Promise<T>,
  options: { signal: AbortSignal; onRetry?: (info: RetryInfo) => void },
): Promise<T> {
  const used = { empty: 0, retryable: 0 };
  for (;;) {
    options.signal.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      const empty = error instanceof ProviderError && error.kind === "empty";
      if (!(error instanceof ProviderError) || (error.kind !== "retryable" && !empty)) throw error;
      const attempt = ++used[empty ? "empty" : "retryable"];
      if (attempt >= (empty ? EMPTY_TRIES : MAX_TRIES)) throw error;
      options.signal.throwIfAborted();
      const retryAfterMs = error.retryAfterMs;
      const waitMs = empty
        ? 0
        : retryAfterMs !== undefined && retryAfterMs >= 0 && retryAfterMs <= MAX_RETRY_AFTER_MS
          ? retryAfterMs
          : 500 * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5);
      options.onRetry?.({ kind: error.kind, attempt, waitMs, status: empty ? undefined : error.status });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          options.signal.removeEventListener("abort", onAbort);
          resolve();
        }, waitMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(options.signal.reason);
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}
