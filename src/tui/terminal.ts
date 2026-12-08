export type Key = { kind: "text" | "paste"; text: string } | { kind: "enter" | "backspace" | "ctrl-c" | "ctrl-o" | "alt-enter" | "up" | "down" | "esc" };

const named: Record<string, Key> = {
  "\r": { kind: "enter" },
  "\x7f": { kind: "backspace" },
  "\x03": { kind: "ctrl-c" },
  "\x0f": { kind: "ctrl-o" },
  "\x1b\r": { kind: "alt-enter" },
  "\x1b[A": { kind: "up" },
  "\x1bOA": { kind: "up" },
  "\x1b[B": { kind: "down" },
  "\x1bOB": { kind: "down" },
};

export function decode(input: string) {
  const keys: Key[] = [];
  const re = /\x1b\[200~([\s\S]*?)\x1b\[201~|(\x1b\[200~[\s\S]*|\x1b(?:\[[0-?]*[ -/]*|O)?)$|\x1b\r|\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)?|[\x00-\x1f\x7f]|[^\x00-\x1f\x7f\x1b]+/g;
  for (const m of input.matchAll(re)) {
    const [part, paste, open] = m;
    if (paste !== undefined) keys.push({ kind: "paste", text: paste.replace(/\r\n?/g, "\n") });
    else if (open !== undefined) return { keys, rest: open };
    else if (named[part]) keys.push(named[part]);
    else if (!/^[\x00-\x1f\x7f]/.test(part)) keys.push({ kind: "text", text: part });
  }
  return { keys, rest: "" };
}

export function startTerminal(onKey: (k: Key) => void, onResize: () => void) {
  const out = process.stdout;
  let rest = "";
  let timer: NodeJS.Timeout | undefined;
  const read = (s: string) => {
    clearTimeout(timer);
    const d = decode(rest + s);
    rest = d.rest;
    d.keys.forEach(onKey);
    if (rest === "\x1b") timer = setTimeout(() => ((rest = ""), onKey({ kind: "esc" })), 50);
  };
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", read);
  process.stdin.resume();
  out.on("resize", onResize);
  out.write("\x1b[?2004h");
  const size = () => {
    const s = [out.columns, out.rows];
    (out as unknown as { _handle: { getWindowSize(s: number[]): number } })._handle.getWindowSize(s);
    return s;
  };
  return {
    write: (s: string) => out.write(s),
    get columns() {
      return size()[0] || 80;
    },
    get rows() {
      return size()[1] || 24;
    },
    stop() {
      clearTimeout(timer);
      process.stdin.off("data", read);
      out.off("resize", onResize);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      out.write("\x1b[?2004l\x1b[?25h");
    },
  };
}
