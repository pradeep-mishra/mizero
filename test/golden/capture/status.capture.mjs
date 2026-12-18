import { expect, test } from "vitest";
import { formatTokens, statusLine } from "@ts/agent/status";
import { writeGolden } from "./support.mjs";

test("capture status", () => {
  const counts = new Set([0, 1, 9, 1250, 1500, 1750, 48200, 48250, 48750, 99, 998, 999, 1000, 1001, 1049, 1099, 1249, 1251, 1749, 48249, 48251, 48749, 99949, 99950, 100000, 399999, 400000, 999499, 999500, 999999, 1000000, 1234567, 2500000, 123456789]);
  for (let count = 0; count <= 6000; count += 50) counts.add(count);
  for (let count = 1250; count <= 400000; count += 7500) counts.add(count);
  const formatTokenCases = [...counts].sort((a, b) => a - b).map((count) => ({ count, text: formatTokens(count) }));
  expect(formatTokenCases.find((c) => c.count === 1250).text).toBe("1.3k");

  const lines = [
    [3, 48200, 400000, 310000, 9000, 252000],
    [1, 0, 400000, 0, 0, 7000],
    [1, 0, 400000, 0, 0, 0],
    [1, 0, 400000, 0, 0, 999],
    [2, 1250, 400000, 1250, 48250, 59999],
    [2, 1250, 400000, 1250, 48250, 60000],
    [5, 999, 1000, 1000, 1500, 61000],
    [12, 399999, 400000, 5000000, 123456, 3599000],
    [12, 48250, 200000, 48750, 750, 3600000],
    [99, 1000, 128000, 1000000, 999999, 7325000],
    [4, 1750, 32768, 12345, 2500, 1500],
    [7, 100000, 400000, 100050, 99950, 125999],
  ].map(([turn, context, window, input, output, ms]) => ({ turn, context, window, input, output, ms, text: statusLine({ turn, context, window, input, output, ms }) }));

  writeGolden("status", { formatTokens: formatTokenCases, statusLine: lines });
});
