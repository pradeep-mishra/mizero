import { test } from "vitest";
import { runIdle, runQuit } from "./s17-quit-run";

const timeout = 200000;

test("SIGHUP, request wait, first turn", () => runQuit("SIGHUP", "request wait", "first"), timeout);
test("SIGHUP, request wait, later turn", () => runQuit("SIGHUP", "request wait", "later"), timeout);
test("SIGHUP, streamed text, first turn", () => runQuit("SIGHUP", "streamed text", "first"), timeout);
test("SIGHUP, streamed text, later turn", () => runQuit("SIGHUP", "streamed text", "later"), timeout);
test("SIGHUP, idle", () => runIdle("SIGHUP"), timeout);
test("stdin end, request wait, first turn", () => runQuit("stdin end", "request wait", "first"), timeout);
test("stdin end, request wait, later turn", () => runQuit("stdin end", "request wait", "later"), timeout);
test("stdin end, streamed text, first turn", () => runQuit("stdin end", "streamed text", "first"), timeout);
test("stdin end, streamed text, later turn", () => runQuit("stdin end", "streamed text", "later"), timeout);
test("stdin end, idle", () => runIdle("stdin end"), timeout);
