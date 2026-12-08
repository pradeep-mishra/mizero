import { readFileSync } from "node:fs";
import { headless } from "./headless";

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
  const bad = args.includes("--confirm") ? "--confirm needs the interactive terminal" : (prompt ?? "-").startsWith("-") ? '-p needs a prompt, for example: mizero -p "count files here"' : "";
  if (bad) {
    console.error(`error: ${bad}`);
    process.exitCode = 1;
  } else await headless(prompt, { json: args.includes("--json"), model: flag("--model"), resume: resume?.startsWith("-") ? "" : resume });
}
