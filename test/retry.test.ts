import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ProviderError } from "../src/llm/types";

type Info = { kind: string; attempt: number; waitMs: number };

async function load() {
  return (await import("../src/llm/retry.js")).withRetry;
}

const retryable = (extra: { retryAfterMs?: number } = {}) => new ProviderError("retryable", "again", { status: 503, ...extra });

function setup() {
  const waits: Info[] = [];
  const ac = new AbortController();
  return { waits, ac, opts: { signal: ac.signal, onRetry: (i: Info) => void waits.push(i) } };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("what is retried", () => {
  test("success on the first try calls once and returns the value", async () => {
    const withRetry = await load();
    const { opts, waits } = setup();
    const fn = vi.fn(async () => "ok");
    await expect(withRetry(fn, opts)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(waits).toHaveLength(0);
  });

  test("a retryable error is retried until it succeeds", async () => {
    const withRetry = await load();
    const { opts, waits } = setup();
    const fn = vi.fn().mockRejectedValueOnce(retryable()).mockRejectedValueOnce(retryable()).mockResolvedValue("ok");
    const p = withRetry(fn, opts);
    await vi.runAllTimersAsync();
    await expect(p).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
    expect(waits.map((w) => w.kind)).toEqual(["retryable", "retryable"]);
    expect(waits.map((w) => w.attempt)).toEqual([1, 2]);
  });

  test.each(["overflow", "rejected_input", "auth", "fatal"] as const)("%s is thrown at once, never retried", async (kind) => {
    const withRetry = await load();
    const { opts } = setup();
    const err = new ProviderError(kind, "stop");
    const fn = vi.fn().mockRejectedValue(err);
    await expect(withRetry(fn, opts)).rejects.toBe(err);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test("a plain Error is thrown at once, never retried", async () => {
    const withRetry = await load();
    const { opts } = setup();
    const err = new Error("boom");
    const fn = vi.fn().mockRejectedValue(err);
    await expect(withRetry(fn, opts)).rejects.toBe(err);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test("at most 5 tries, then the last error is thrown", async () => {
    const withRetry = await load();
    const { opts, waits } = setup();
    const last = retryable();
    const fn = vi.fn().mockRejectedValueOnce(retryable()).mockRejectedValueOnce(retryable()).mockRejectedValueOnce(retryable()).mockRejectedValueOnce(retryable()).mockRejectedValue(last);
    const p = withRetry(fn, opts);
    const assertion = expect(p).rejects.toBe(last);
    await vi.runAllTimersAsync();
    await assertion;
    expect(fn).toHaveBeenCalledTimes(5);
    expect(waits).toHaveLength(4);
  });
});

describe("backoff", () => {
  async function waitsFor(random: number) {
    vi.spyOn(Math, "random").mockReturnValue(random);
    const withRetry = await load();
    const { opts, waits } = setup();
    const fn = vi.fn().mockRejectedValue(retryable());
    const p = withRetry(fn, opts);
    const assertion = expect(p).rejects.toBeInstanceOf(ProviderError);
    await vi.runAllTimersAsync();
    await assertion;
    return waits.map((w) => w.waitMs);
  }

  test("waits stay within 500ms*2^n plus or minus 25 percent", async () => {
    for (const r of [0, 0.5, 0.999999]) {
      const w = await waitsFor(r);
      expect(w).toHaveLength(4);
      w.forEach((ms, n) => {
        const base = 500 * 2 ** n;
        expect(ms).toBeGreaterThanOrEqual(base * 0.75);
        expect(ms).toBeLessThanOrEqual(base * 1.25);
      });
    }
  });

  test("jitter really spreads the wait", async () => {
    const low = await waitsFor(0);
    const high = await waitsFor(0.999999);
    expect(high[0]).toBeGreaterThan(low[0]);
    expect(high[3]).toBeGreaterThan(low[3]);
  });

  test("the real wait matches the reported wait", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const withRetry = await load();
    const { opts, waits } = setup();
    const fn = vi.fn().mockRejectedValueOnce(retryable()).mockResolvedValue("ok");
    let done = false;
    const p = withRetry(fn, opts).then((v) => ((done = true), v));
    await vi.advanceTimersByTimeAsync(0);
    const ms = waits[0].waitMs;
    await vi.advanceTimersByTimeAsync(ms - 10);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    await expect(p).resolves.toBe("ok");
  });
});

describe("retryAfterMs", () => {
  async function firstWait(retryAfterMs: number | undefined) {
    const withRetry = await load();
    const { opts, waits } = setup();
    const fn = vi.fn().mockRejectedValueOnce(retryable({ retryAfterMs })).mockResolvedValue("ok");
    const p = withRetry(fn, opts);
    await vi.runAllTimersAsync();
    await p;
    return waits[0].waitMs;
  }

  test("retryAfterMs wins over backoff", async () => {
    expect(await firstWait(20000)).toBe(20000);
  });

  test("retryAfterMs of exactly 30 s is honoured", async () => {
    expect(await firstWait(30000)).toBe(30000);
  });

  test.each([3_600_000, 31_000])("retryAfterMs %i is ignored and normal backoff applies", async (ms) => {
    const w = await firstWait(ms);
    expect(w).toBeGreaterThanOrEqual(375);
    expect(w).toBeLessThanOrEqual(625);
  });

  test("a huge retryAfterMs cannot hang the call", async () => {
    const withRetry = await load();
    const { opts } = setup();
    const fn = vi.fn().mockRejectedValueOnce(retryable({ retryAfterMs: 3_600_000 })).mockResolvedValue("ok");
    const p = withRetry(fn, opts);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(p).resolves.toBe("ok");
  });
});

describe("abort", () => {
  test("abort during the wait ends it at once", async () => {
    const withRetry = await load();
    const { opts, ac } = setup();
    const fn = vi.fn().mockRejectedValue(retryable({ retryAfterMs: 20000 }));
    const p = withRetry(fn, opts);
    const assertion = expect(p).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(100);
    ac.abort();
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("abort while fn runs, then a retryable error, rejects at once with no second call", async () => {
    const withRetry = await load();
    const { opts, ac } = setup();
    const fn = vi.fn(async () => {
      ac.abort();
      throw retryable({ retryAfterMs: 5000 });
    });
    const p = withRetry(fn, opts);
    let settled = false;
    const assertion = expect(p).rejects.toBeDefined().finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(true);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test("an already aborted signal makes no call", async () => {
    const withRetry = await load();
    const { opts, ac } = setup();
    ac.abort();
    const fn = vi.fn(async () => "ok");
    await expect(withRetry(fn, opts)).rejects.toBeDefined();
    expect(fn).not.toHaveBeenCalled();
  });
});
