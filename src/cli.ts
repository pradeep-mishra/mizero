import { readFileSync } from "node:fs";
import { headless } from "./headless";
import { app } from "./tui/app";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : (args[i + 1] ?? "");
};
const resume = flag("--resume")?.startsWith("-") ? "" : flag("--resume");
const model = flag("--model");
const prompt = args[args.indexOf("-p") + 1];
const unknown = args.find((a) => a.startsWith("-") && !["-p", "--resume", "--model", "--confirm", "--json", "--version"].includes(a));
const p = args.includes("-p");
let bad = "";
if (model === "" || model?.startsWith("-")) bad = "--model needs a model name";
else if (p && args.includes("--confirm")) bad = "--confirm needs the interactive terminal";
else if (p && (prompt ?? "-").startsWith("-")) bad = '-p needs a prompt, for example: mizero -p "count files here"';
else if (p && unknown) bad = `unknown flag: ${unknown}`;
else if (!p && (!process.stdin.isTTY || !process.stdout.isTTY)) bad = 'mizero needs an interactive terminal; for a one-shot run use mizero -p "your prompt"';

if (args.includes("--version")) console.log(pkg.version);
else if (bad) {
  console.error(`error: ${bad}`);
  process.exitCode = 1;
} else if (p) await headless(prompt, { json: args.includes("--json"), model, resume });
else await app({ confirm: args.includes("--confirm"), model, resume });
