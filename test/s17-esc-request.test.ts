import { test } from "vitest";
import { runMoment } from "./s17-esc-run";

const timeout = 300000;

test("request wait, first turn", () => runMoment("request wait", "first"), timeout);
test("request wait, later turn", () => runMoment("request wait", "later"), timeout);
test("retry wait, first turn", () => runMoment("retry wait", "first"), timeout);
test("retry wait, later turn", () => runMoment("retry wait", "later"), timeout);
test("shrink, later turn", () => runMoment("shrink", "later"), timeout);
test("outside edit kept", () => runMoment("request wait", "later", true), timeout);
