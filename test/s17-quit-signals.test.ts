import { test } from "vitest";
import { runIdle, runQuit } from "./s17-quit-run";

const timeout = 200000;

test("SIGINT, request wait, first turn", () => runQuit("SIGINT", "request wait", "first"), timeout);
test("SIGINT, request wait, later turn", () => runQuit("SIGINT", "request wait", "later"), timeout);
test("SIGINT, streamed text, first turn", () => runQuit("SIGINT", "streamed text", "first"), timeout);
test("SIGINT, streamed text, later turn", () => runQuit("SIGINT", "streamed text", "later"), timeout);
test("SIGINT, idle", () => runIdle("SIGINT"), timeout);
test("SIGTERM, request wait, first turn", () => runQuit("SIGTERM", "request wait", "first"), timeout);
test("SIGTERM, request wait, later turn", () => runQuit("SIGTERM", "request wait", "later"), timeout);
test("SIGTERM, streamed text, first turn", () => runQuit("SIGTERM", "streamed text", "first"), timeout);
test("SIGTERM, streamed text, later turn", () => runQuit("SIGTERM", "streamed text", "later"), timeout);
test("SIGTERM, idle", () => runIdle("SIGTERM"), timeout);
