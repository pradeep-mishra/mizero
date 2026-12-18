import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { writeGolden } from "./support.mjs";

const { reload, saveTranscript } = await import("@ts/session/transcript");
const { statusLine } = await import("@ts/agent/status");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.UTC(2026, 11, 18, 12, 3, 4, 567)));
});

afterEach(() => {
  vi.useRealTimers();
});

const call = (id) => ({ id, name: "bash", arguments: JSON.stringify({ command: "ls", description: "list" }) });

test("capture reload", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "mizero-reload-"));
  const base = [
    { role: "user", content: "list files" },
    { role: "assistant", content: "", toolCalls: [call("c1")] },
    { role: "tool", toolCallId: "c1", content: "a.txt\n[exit 0, 0s]" },
    { role: "assistant", content: "One file." },
  ];
  const inMemory = [...base, { role: "user", content: "next" }];
  const pretty = (value) => JSON.stringify(value, null, 2);
  const cases = [
    { name: "equal hash", fileText: null },
    { name: "valid change", fileText: pretty([base[0], { role: "assistant", content: "One file.", extra: { kept: true } }]) },
    { name: "invalid JSON", fileText: '[\n  {\n    "role": "user",\n    "content": "list files"\n  },\n  {' },
    { name: "a list failing isMessageList", fileText: pretty([{ role: "robot", content: "x" }]) },
    { name: "a tool item with no matching earlier call", fileText: pretty([base[0], { role: "tool", toolCallId: "c9", content: "orphan" }]) },
  ];
  const results = [];
  for (const [i, entry] of cases.entries()) {
    const dir = join(scratch, `case-${i}`);
    mkdirSync(dir);
    const path = join(dir, "transcript.json");
    const hash = await saveTranscript(path, base);
    const savedText = readFileSync(path, "utf8");
    if (entry.fileText !== null) writeFileSync(path, entry.fileText);
    const messages = JSON.parse(JSON.stringify(inMemory));
    const outcome = await reload(dir, hash, messages, base.length);
    const journalText = (() => {
      try {
        return readFileSync(join(dir, "journal.jsonl"), "utf8");
      } catch {
        return "";
      }
    })();
    results.push({
      name: entry.name,
      savedText,
      hash,
      fileText: entry.fileText ?? savedText,
      saved: base.length,
      messages: inMemory,
      outcome: outcome === undefined ? null : JSON.parse(JSON.stringify(outcome)),
      journal: journalText,
    });
  }
  expect(results[0].outcome).toBe(null);
  expect(results.slice(1).every((r) => r.outcome !== null)).toBe(true);
  rmSync(scratch, { recursive: true, force: true });

  const statusNote = [
    [4, 1250, 400000, 48250, 48750, 252000],
    [12, 48250, 200000, 1750, 250, 252000],
  ].map(([turn, context, window, input, output, ms]) => ({ turn, context, window, input, output, ms, text: statusLine({ turn, context, window, input, output, ms }) }));

  writeGolden("reload", { reload: results, statusNote });
});
