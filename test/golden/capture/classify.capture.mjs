import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { writeGolden } from "./support.mjs";

const commands = [
  "cat f", "cat a b", "head -n 3 f", "tail f", "tail -f log", "sed -n 1,5p f", "less f", "bat f",
  "grep x f", "rg x .", "find . -name x", "fd x", "ls", "ls -la",
  "sed -i s/a/b/ f", "sed s/a/b/ f", "sed", "sed -n", "sed  -n 1p f", "sed -nE p f", "sed -n1p f", "sed\t-n 1p f",
  "echo hi", "true", "printf x", "npm test", "make", "rm -rf x", "git status",
  "  cat f", "   ls", "\tcat f", "\t ls -l", "  sed -n 1p f", "  sed -i s/a/b/ f",
  "cat a | grep b", "cat f | wc -l", "head f | sed s/a/b/", "grep -r x . | head", "echo cat | cat", "echo a | cat",
  "ls | wc -l", "ls|wc -l", "cat|grep x", "cat f|grep x", "|cat f", " | cat f", "wc -l f | cat", "find . | xargs rm",
  "cd sub && cat f", "FOO=1 cat f", "cat f && ls", "cat f; ls", "ls; rm x", "cat f || true", "(cat f)", "{ cat f; }",
  "catx f", "grepx x", "lsx", "cats", "bats", "heads f", "CAT f", "Cat f", "LS", "Grep x",
  "cat", "head", "tail", "less", "bat", "grep", "rg", "find", "fd",
  "", " ", "   ", "\t", "\n", " \n ",
  "cat a\necho b", "cat\nf", "\x1b[31mcat a", "cat\x00f", "cat f\x7f", "ls\x07", "echo a\r", "cat f\r\n",
  "/bin/cat f", "./ls", "~/bin/cat f", "'cat' f", "\"cat\" f", "$(cat f)", "`cat f`", "cat> f", "cat>f", "cat<f", "ls>out",
  "cat\u00a0f", "cat\u3000f", "\u00a0cat f", "ls\u00a0-l", "\u3000ls",
  "cat\u0085f", "\u0085cat f", "cat f\u0085", "\ufeffcat f", "cat\ufefff", "cat f\ufeff", "cat\u2028f", "\u2029ls", "\u180ecat f", "cat\u200bf",
  "env cat f", "time cat f", "sudo ls", "xargs cat", "nl f", "wc f", "tac f", "more f", "view f", "zcat f", "head -c 5 f | tail -c 2",
  "find . -name '*.rs' | head", "grep -rn 'a|b' src", "grep 'a|b' f", "echo 'a|b' | cat",
  "ls -la | grep x | wc -l", "cat f | sed -i s/a/b/", "sed -n 1p f | sed -i s/a/b/ g",
];

test("capture classify", () => {
  const source = readFileSync(join(process.env.GOLDEN_TREE, "src", "tui", "app.ts"), "utf8");
  const start = source.indexOf("const classify = ");
  const end = source.indexOf("\n};\n", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const body = source
    .slice(start, end + 3)
    .replace("(command: string): Class =>", "(command) =>")
    .replace("[0]!", "[0]");
  expect(body).not.toMatch(/: (string|Class)|!/);
  const classify = new Function(`${body}\nreturn classify;`)();
  expect(new Set(commands).size).toBe(commands.length);
  writeGolden("classify", { cases: commands.map((command) => ({ command, class: classify(command) })) });
});
