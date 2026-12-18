import { readFileSync } from "node:fs";
import { headless } from "./headless";
import { app } from "./tui/app";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
const flag = (name: string) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : (args[index + 1] ?? "");
};
const resume = flag("--resume")?.startsWith("-") ? "" : flag("--resume");
const model = flag("--model");
const prompt = args[args.indexOf("-p") + 1];
const unknown = args.find((arg) => arg.startsWith("-") && !["-p", "--resume", "--model", "--confirm", "--json", "--version"].includes(arg));
const oneShot = args.includes("-p");
let usageError = "";
if (model === "" || model?.startsWith("-")) usageError = "--model needs a model name";
else if (oneShot && args.includes("--confirm")) usageError = "--confirm needs the interactive terminal";
else if (oneShot && (prompt ?? "-").startsWith("-")) usageError = '-p needs a prompt, for example: mizero -p "count files here"';
else if (oneShot && unknown) usageError = `unknown flag: ${unknown}`;
else if (!oneShot && (!process.stdin.isTTY || !process.stdout.isTTY)) usageError = 'mizero needs an interactive terminal; for a one-shot run use mizero -p "your prompt"';

if (args.includes("--version")) console.log(pkg.version);
else if (usageError) {
  console.error(`error: ${usageError}`);
  process.exitCode = 1;
} else if (oneShot) await headless(prompt, { json: args.includes("--json"), model, resume });
else await app({ confirm: args.includes("--confirm"), model, resume });
