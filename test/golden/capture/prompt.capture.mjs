import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { writeGolden } from "./support.mjs";

const state = vi.hoisted(() => ({ files: {}, platform: "darwin", release: "27.2.0", passwdHome: "<ROOT>/passwd-home" }));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal()),
  readFile: async (path) => {
    if (path in state.files) return state.files[path];
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  },
}));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal()),
  platform: () => state.platform,
  release: () => state.release,
  homedir: () => state.passwdHome,
}));

const { systemPrompt } = await import("@ts/agent/prompt");

const saved = { ...process.env };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 18, 12, 0, 0));
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, saved);
});

const ROOT = "<ROOT>";
const CWD = `${ROOT}/work/project`;
const HOME = `${ROOT}/home`;
const TRANSCRIPT = `${HOME}/.mizero/sessions/20261218-120000-ab12/transcript.json`;
const MODEL = "anthropic/claude-opus-5.5";

const definitions = [
  { name: "plain", home: HOME },
  { name: "agents-in-cwd", home: HOME, files: { [`${CWD}/AGENTS.md`]: "Use tabs.\n" } },
  { name: "agents-in-home", home: HOME, files: { [`${HOME}/.mizero/AGENTS.md`]: "Be brief.\n" } },
  { name: "agents-both", home: HOME, files: { [`${CWD}/AGENTS.md`]: "Project rule.", [`${HOME}/.mizero/AGENTS.md`]: "Global rule." } },
  { name: "agents-same-file-once", home: HOME, cwd: `${HOME}/.mizero`, files: { [`${HOME}/.mizero/AGENTS.md`]: "Only once." } },
  { name: "agents-blank-ignored", home: HOME, files: { [`${CWD}/AGENTS.md`]: " \n\t\n  ", [`${HOME}/.mizero/AGENTS.md`]: "" } },
  { name: "agents-trimmed", home: HOME, files: { [`${CWD}/AGENTS.md`]: "\n\n  first line\n\nsecond paragraph\n  \n" } },
  { name: "agents-multibyte", home: HOME, files: { [`${CWD}/AGENTS.md`]: "é€😀 done\n" } },
  { name: "home-unset-uses-passwd", home: undefined, files: { [`${state.passwdHome}/.mizero/AGENTS.md`]: "From the passwd home.", [`${HOME}/.mizero/AGENTS.md`]: "From HOME." } },
  { name: "home-empty-uses-passwd", home: "", files: { [`${state.passwdHome}/.mizero/AGENTS.md`]: "From the passwd home.", [`${HOME}/.mizero/AGENTS.md`]: "From HOME." } },
  { name: "home-set-wins-over-passwd", home: HOME, files: { [`${state.passwdHome}/.mizero/AGENTS.md`]: "From the passwd home.", [`${HOME}/.mizero/AGENTS.md`]: "From HOME." } },
  { name: "linux-os-line", home: HOME, platform: "linux", release: "6.8.0-45-generic" },
  { name: "other-model-and-transcript", home: HOME, model: "openai/gpt-x", transcriptPath: "<ROOT>/elsewhere/transcript.json" },
];

test("capture prompt", async () => {
  const cases = [];
  for (const definition of definitions) {
    state.files = definition.files ?? {};
    state.platform = definition.platform ?? "darwin";
    state.release = definition.release ?? "27.2.0";
    for (const key of ["HOME"]) delete process.env[key];
    if (definition.home !== undefined) process.env.HOME = definition.home;
    const inputs = {
      cwd: definition.cwd ?? CWD,
      model: definition.model ?? MODEL,
      transcriptPath: definition.transcriptPath ?? TRANSCRIPT,
      platform: state.platform,
      release: state.release,
      date: "2026-12-18",
      HOME: definition.home ?? null,
      passwdHome: state.passwdHome,
      files: state.files,
    };
    const output = await systemPrompt({ cwd: inputs.cwd, model: inputs.model, transcriptPath: inputs.transcriptPath });
    cases.push({ name: definition.name, inputs, output });
  }
  expect(cases[0].output).toContain("- OS: darwin 27.2.0\n");
  expect(cases[0].output).toContain("- Date: 2026-12-18\n");
  writeGolden("prompt", { cases });
});
