import { test } from "vitest";
import { runGiveUp, runIdle, runQuit } from "./s17-quit-run";

const timeout = 200000;

test("ctrl-c, request wait, first turn", () => runQuit("ctrl-c", "request wait", "first"), timeout);
test("ctrl-c, request wait, later turn", () => runQuit("ctrl-c", "request wait", "later"), timeout);
test("ctrl-c, streamed text, first turn", () => runQuit("ctrl-c", "streamed text", "first"), timeout);
test("ctrl-c, streamed text, later turn", () => runQuit("ctrl-c", "streamed text", "later"), timeout);
test("ctrl-c, idle", () => runIdle("ctrl-c"), timeout);
test("/exit, request wait, first turn", () => runQuit("/exit", "request wait", "first"), timeout);
test("/exit, request wait, later turn", () => runQuit("/exit", "request wait", "later"), timeout);
test("/exit, streamed text, first turn", () => runQuit("/exit", "streamed text", "first"), timeout);
test("/exit, streamed text, later turn", () => runQuit("/exit", "streamed text", "later"), timeout);
test("/exit, idle", () => runIdle("/exit"), timeout);
test("save held, exits anyway", () => runGiveUp(), timeout);
