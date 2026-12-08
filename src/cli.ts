import { readFileSync } from "node:fs";
import { headless } from "./headless";
import { app } from "./tui/app";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : (args[i + 1] ?? "");
};
const resume = flag("--resume");

if (args.includes("--version")) console.log(pkg.version);
else if (args.includes("-p")) {
  const prompt = args[args.indexOf("-p") + 1];
  const model = flag("--model");
  const unknown = args.find((a) => a.startsWith("-") && !["-p", "--resume", "--model", "--confirm", "--json", "--version"].includes(a));
  const bad = args.includes("--confirm") ? "--confirm needs the interactive terminal" : (prompt ?? "-").startsWith("-") ? '-p needs a prompt, for example: mizero -p "count files here"' : model?.startsWith("-") || model === "" ? "--model needs a model name" : unknown ? `unknown flag: ${unknown}` : "";
  if (bad) {
    console.error(`error: ${bad}`);
    process.exitCode = 1;
  } else await headless(prompt, { json: args.includes("--json"), model, resume: resume?.startsWith("-") ? "" : resume });
} else if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('error: mizero needs an interactive terminal; for a one-shot run use mizero -p "your prompt"');
  process.exitCode = 1;
} else await app({ confirm: args.includes("--confirm"), model: flag("--model"), resume: resume?.startsWith("-") ? "" : resume });
