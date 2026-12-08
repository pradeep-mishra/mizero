import { readFileSync } from "node:fs";
import { headless } from "./headless";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : (args[i + 1] ?? "");
};

if (args.includes("--version")) console.log(pkg.version);
else if (args.includes("-p")) {
  if (args.includes("--confirm")) {
    console.error("error: --confirm needs the interactive terminal");
    process.exitCode = 1;
  } else await headless(flag("-p")!, { json: args.includes("--json"), model: flag("--model") });
}
