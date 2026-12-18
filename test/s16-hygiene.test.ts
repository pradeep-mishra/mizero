import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Step } from "./fake-server";
import { createHarness } from "./harness";

const harnesses: { cleanup(): Promise<void> }[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const bash = (command: string): Step => ({ toolCalls: [{ id: "call_h", name: "bash", arguments: JSON.stringify({ command, description: "Run a shell command" }) }] });

async function toolResult(command: string, wrap?: (bin: string) => string) {
  const h = await createHarness([bash(command), { text: "done" }]);
  harnesses.push(h);
  let bin = process.env.MIZERO_BIN!;
  if (wrap) {
    const script = join(h.root, "wrapper.sh");
    writeFileSync(script, wrap(bin));
    chmodSync(script, 0o755);
    bin = script;
  }
  const r = await h.run(["-p", "go"], { bin, timeoutMs: 20000 });
  expect(r.status).toBe(0);
  const messages = JSON.parse(h.server.requests[1].body).messages;
  const tool = messages.find((m: { role: string }) => m.role === "tool");
  return String(tool.content).replace(/(\[exit [^,\]\s]+, )[\d.]+(s\])/, "$1<s>$2").replace(/line 1: +\d+ /, "line 1: <pid> ");
}

test("a bash child sees only descriptors 0, 1 and 2 besides the ones its own listing opens", async () => {
  const content = await toolResult("ls /dev/fd");
  expect(content).toBe("0\n1\n2\n3\n4\n[exit 0, <s>s]");
});

test("under nohup a child that sends itself SIGHUP is stopped by it", async () => {
  const content = await toolResult("sh -c 'kill -HUP $$; echo survived-hup'", (bin) => `#!/bin/sh\nexec nohup '${bin}' "$@"\n`);
  expect(content).toBe("bash: line 1: <pid> Hangup: 1               sh -c 'kill -HUP $$; echo survived-hup'\n[exit 129, <s>s]");
});

test("as a background job a child that sends itself SIGQUIT is stopped by it", async () => {
  const content = await toolResult("sh -c 'kill -QUIT $$; echo survived-quit'", (bin) => `#!/bin/sh\n'${bin}' "$@" &\nwait $!\nexit $?\n`);
  expect(content).toBe("bash: line 1: <pid> Quit: 3                 sh -c 'kill -QUIT $$; echo survived-quit'\n[exit 131, <s>s]");
});
