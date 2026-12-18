import { test } from "vitest";
import { errorMessage } from "@ts/agent/loop";
import { ProviderError } from "@ts/llm/types";
import { writeGolden } from "./support.mjs";

test("capture error message", () => {
  const kinds = ["auth", "retryable", "empty", "overflow", "rejected_input", "fatal"];
  const messages = ["forbidden", "server error", "", "bad (nested) text", "naïve 😀"];
  const cases = [];
  for (const kind of kinds)
    for (const message of messages) cases.push({ kind, message, text: errorMessage(new ProviderError(kind, message)) });
  cases.push({ kind: "plain", message: "the model returned an empty summary; nothing was compacted", text: errorMessage(new Error("the model returned an empty summary; nothing was compacted")) });
  writeGolden("error-message", { cases });
});
