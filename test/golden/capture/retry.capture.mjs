import { afterEach, beforeEach, test, vi } from "vitest";
import { EMPTY_TRIES, MAX_TRIES, withRetry } from "@ts/llm/retry";
import { ProviderError } from "@ts/llm/types";
import { writeGolden } from "./support.mjs";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const failure = (kind, extra = {}) => ({ error: new ProviderError(kind, `${kind} failure`, extra) });

async function scenario(name, steps, { random = 0.5, abortAfterMs, abortFirst } = {}) {
  vi.spyOn(Math, "random").mockReturnValue(random);
  const controller = new AbortController();
  if (abortFirst) controller.abort();
  const infos = [];
  let calls = 0;
  const pending = withRetry(
    async () => {
      const step = steps[calls++];
      if (step === "ok") return "ok";
      throw step.error;
    },
    { signal: controller.signal, onRetry: (info) => infos.push(info) },
  );
  const watcher = pending.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  if (abortAfterMs !== undefined) {
    await vi.advanceTimersByTimeAsync(abortAfterMs);
    controller.abort();
  }
  await vi.advanceTimersByTimeAsync(200000);
  const result = await watcher;
  const outcome = "value" in result ? result.value : `error:${result.error instanceof ProviderError ? result.error.kind : result.error.name}`;
  vi.restoreAllMocks();
  const described = steps.map((step) => (step === "ok" ? "ok" : step.error instanceof ProviderError ? { kind: step.error.kind, status: step.error.status, retryAfterMs: step.error.retryAfterMs } : { plain: step.error.name }));
  const abort = abortFirst ? "before" : abortAfterMs !== undefined ? "during" : null;
  return { name, random, abort, steps: JSON.parse(JSON.stringify(described)), calls, infos: JSON.parse(JSON.stringify(infos)), outcome };
}

const times = (count, step) => Array.from({ length: count }, () => step);

test("capture retry", async () => {
  const runs = [];
  runs.push(await scenario("success-first-try", ["ok"]));
  runs.push(await scenario("retry-then-ok", [failure("retryable", { status: 500 }), "ok"]));
  runs.push(await scenario("always-retryable", times(5, failure("retryable", { status: 503 }))));
  runs.push(await scenario("always-retryable-no-status", times(5, failure("retryable"))));
  runs.push(await scenario("always-empty", times(4, failure("empty"))));
  runs.push(await scenario("empty-then-ok", [failure("empty"), failure("empty"), "ok"]));
  runs.push(
    await scenario("empty-and-retryable-counted-separately", [...times(3, failure("empty")), ...times(4, failure("retryable", { status: 429 })), "ok"]),
  );
  runs.push(await scenario("retry-after-0", [failure("retryable", { status: 429, retryAfterMs: 0 }), "ok"]));
  runs.push(await scenario("retry-after-5000", [failure("retryable", { status: 429, retryAfterMs: 5000 }), "ok"]));
  runs.push(await scenario("retry-after-30000", [failure("retryable", { status: 429, retryAfterMs: 30000 }), "ok"]));
  runs.push(await scenario("retry-after-30001-falls-back", [failure("retryable", { status: 429, retryAfterMs: 30001 }), "ok"]));
  runs.push(await scenario("retry-after-negative-falls-back", [failure("retryable", { status: 429, retryAfterMs: -1 }), "ok"]));
  runs.push(await scenario("retry-after-ignored-for-empty", [failure("empty", { retryAfterMs: 5000 }), "ok"]));
  runs.push(await scenario("retry-after-on-every-try", times(5, failure("retryable", { status: 429, retryAfterMs: 2000 }))));
  runs.push(await scenario("jitter-0", times(5, failure("retryable", { status: 500 })), { random: 0 }));
  runs.push(await scenario("jitter-1", times(5, failure("retryable", { status: 500 })), { random: 1 }));
  runs.push(await scenario("fatal-not-retried", [failure("fatal"), "ok"]));
  runs.push(await scenario("auth-not-retried", [failure("auth", { status: 401 }), "ok"]));
  runs.push(await scenario("overflow-not-retried", [failure("overflow", { status: 400 }), "ok"]));
  runs.push(await scenario("rejected-input-not-retried", [failure("rejected_input", { status: 422 }), "ok"]));
  runs.push(await scenario("plain-error-not-retried", [{ error: new Error("boom") }, "ok"]));
  runs.push(await scenario("aborted-before-start", ["ok"], { abortFirst: true }));
  runs.push(await scenario("aborted-during-wait", [failure("retryable", { status: 500 }), "ok"], { abortAfterMs: 100 }));

  const backoff = [];
  for (const random of [0, 0.5, 1, 0.123456789, 0.3333, 0.987654321]) {
    const run = await scenario("backoff", times(5, failure("retryable", { status: 500 })), { random });
    for (const info of run.infos) backoff.push({ attempt: info.attempt, random, waitMs: info.waitMs });
  }

  writeGolden("retry", { maxTries: MAX_TRIES, emptyTries: EMPTY_TRIES, maxRetryAfterMs: 30000, backoff, runs });
});
