import { test } from "vitest";
import { runMoment } from "./s17-esc-run";

const timeout = 300000;

test("tool run, first turn", () => runMoment("tool run", "first"), timeout);
test("tool run, later turn", () => runMoment("tool run", "later"), timeout);
test("--confirm prompt, first turn", () => runMoment("--confirm prompt", "first"), timeout);
test("--confirm prompt, later turn", () => runMoment("--confirm prompt", "later"), timeout);
