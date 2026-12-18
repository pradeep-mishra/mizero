import { afterEach, expect, test, vi } from "vitest";
import { writeGolden } from "./support.mjs";

afterEach(() => {
  vi.useRealTimers();
});

test("capture date", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const dates = [
    [2026, 12, 18, 12, 0, 0],
    [2026, 1, 5, 6, 7, 8],
    [2027, 9, 9, 0, 0, 0],
    [2030, 10, 1, 23, 59, 59],
    [2026, 12, 31, 23, 59, 59],
    [2028, 2, 29, 9, 30, 0],
  ].map(([year, month, day, hour, minute, second]) => {
    vi.setSystemTime(new Date(year, month - 1, day, hour, minute, second));
    return { localTime: { year, month, day, hour, minute, second }, text: new Date().toLocaleDateString("en-CA") };
  });
  expect(dates[0].text).toBe("2026-12-18");
  writeGolden("date", { enCA: dates });
});
