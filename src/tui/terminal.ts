export type Key = { kind: "text"; text: string } | { kind: "enter" } | { kind: "backspace" } | { kind: "ctrl-c" };

const named: Record<string, Key> = { "\r": { kind: "enter" }, "\x7f": { kind: "backspace" }, "\x03": { kind: "ctrl-c" } };

export function decode(input: string) {
  const keys: Key[] = [];
  for (const [part] of input.matchAll(/\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)?|[\x00-\x1f\x7f]|[^\x00-\x1f\x7f\x1b]+/g)) {
    if (named[part]) keys.push(named[part]);
    else if (!/^[\x00-\x1f\x7f]/.test(part)) keys.push({ kind: "text", text: part });
  }
  return keys;
}

export function startTerminal(onKey: (k: Key) => void) {
  const out = process.stdout;
  const read = (s: string) => decode(s).forEach(onKey);
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", read);
  process.stdin.resume();
  return {
    write: (s: string) => out.write(s),
    get columns() {
      return out.columns || 80;
    },
    get rows() {
      return out.rows || 24;
    },
    stop() {
      process.stdin.off("data", read);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      out.write("\x1b[?25h");
    },
  };
}
