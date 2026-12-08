import { ProviderError } from "./types";

export const MAX_TRIES = 5;
export const EMPTY_TRIES = 4;
export type RetryInfo = { kind: string; attempt: number; waitMs: number };
const MAX_RETRY_AFTER_MS = 30000;

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { signal: AbortSignal; onRetry?: (i: RetryInfo) => void },
): Promise<T> {
  const used = { empty: 0, retryable: 0 };
  for (;;) {
    opts.signal.throwIfAborted();
    try {
      return await fn();
    } catch (e) {
      const empty = e instanceof ProviderError && e.kind === "empty";
      if (!(e instanceof ProviderError) || (e.kind !== "retryable" && !empty)) throw e;
      const attempt = ++used[empty ? "empty" : "retryable"];
      if (attempt >= (empty ? EMPTY_TRIES : MAX_TRIES)) throw e;
      opts.signal.throwIfAborted();
      const ra = e.retryAfterMs;
      const waitMs = empty
        ? 0
        : ra !== undefined && ra >= 0 && ra <= MAX_RETRY_AFTER_MS
          ? ra
          : 500 * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5);
      opts.onRetry?.({ kind: e.kind, attempt, waitMs });
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          opts.signal.removeEventListener("abort", onAbort);
          resolve();
        }, waitMs);
        const onAbort = () => {
          clearTimeout(t);
          reject(opts.signal.reason);
        };
        opts.signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}
