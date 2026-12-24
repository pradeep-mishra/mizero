import { test } from "vitest";
import { runMoment } from "./s17-esc-run";

const timeout = 300000;

test("before the first token, first turn", () => runMoment("before the first token", "first"), timeout);
test("before the first token, later turn", () => runMoment("before the first token", "later"), timeout);
test("streamed text, first turn", () => runMoment("streamed text", "first"), timeout);
test("streamed text, later turn", () => runMoment("streamed text", "later"), timeout);
test("reasoning only, first turn", () => runMoment("reasoning only", "first"), timeout);
test("reasoning only, later turn", () => runMoment("reasoning only", "later"), timeout);
