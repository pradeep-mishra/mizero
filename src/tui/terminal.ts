import pc from "picocolors";

export type Key = { kind: "text" | "paste" | "osc"; text: string } | { kind: "enter" | "backspace" | "ctrl-c" | "ctrl-o" | "alt-enter" | "up" | "down" | "left" | "right" | "delete" | "shift-left" | "shift-right" | "shift-up" | "shift-down" | "shift-enter" | "esc" };

const named: Record<string, Key> = {
  "\r": { kind: "enter" },
  "\x7f": { kind: "backspace" },
  "\x03": { kind: "ctrl-c" },
  "\x0f": { kind: "ctrl-o" },
  "\x1b\r": { kind: "alt-enter" },
  "\n": { kind: "alt-enter" },
  "\x1b[A": { kind: "up" },
  "\x1bOA": { kind: "up" },
  "\x1b[B": { kind: "down" },
  "\x1bOB": { kind: "down" },
  "\x1b[C": { kind: "right" },
  "\x1bOC": { kind: "right" },
  "\x1b[D": { kind: "left" },
  "\x1bOD": { kind: "left" },
  "\x1b[3~": { kind: "delete" },
  "\x1b[1;2A": { kind: "shift-up" },
  "\x1b[1;2B": { kind: "shift-down" },
  "\x1b[1;2C": { kind: "shift-right" },
  "\x1b[1;2D": { kind: "shift-left" },
  "\x1b[13;2u": { kind: "shift-enter" },
  "\x1b[27;2;13~": { kind: "shift-enter" },
  "\x1b[13;3u": { kind: "alt-enter" },
  "\x1b[27;3;13~": { kind: "alt-enter" },
  "\x1b[106;5u": { kind: "alt-enter" },
  "\x1b[27;5;106~": { kind: "alt-enter" },
  "\x1b[99;5u": { kind: "ctrl-c" },
  "\x1b[27;5;99~": { kind: "ctrl-c" },
  "\x1b[111;5u": { kind: "ctrl-o" },
  "\x1b[27;5;111~": { kind: "ctrl-o" },
};

export function decode(input: string) {
  const keys: Key[] = [];
  const pattern = /\x1b\[200~([\s\S]*?)\x1b\[201~|(\x1b\[200~[\s\S]*|\x1b(?:\[[0-?]*[ -/]*|O|\](?:1(?:1(?:;(?:r(?:g(?:b(?::[0-9a-fA-F/]*\x1b?)?)?)?)?)?)?)?)?)$|(\x1b\]11;rgb:[0-9a-fA-F/]*(?:\x07|\x1b\\))|\x1b\r|\x1b[bf]|\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)?|[\x00-\x1f\x7f]|[^\x00-\x1f\x7f\x1b]+/g;
  for (const match of input.matchAll(pattern)) {
    const [part, paste, open, osc] = match;
    if (paste !== undefined) keys.push({ kind: "paste", text: paste.replace(/\r\n?/g, "\n") });
    else if (open !== undefined) return { keys, rest: open };
    else if (osc !== undefined) keys.push({ kind: "osc", text: osc });
    else if (named[part]) keys.push(named[part]);
    else if (!/^[\x00-\x1f\x7f]/.test(part)) keys.push({ kind: "text", text: part });
  }
  return { keys, rest: "" };
}

export function startTerminal(onKey: (key: Key) => void, onResize: () => void) {
  const out = process.stdout;
  let rest = "";
  let timer: NodeJS.Timeout | undefined;
  const read = (data: string) => {
    clearTimeout(timer);
    const decoded = decode(rest + data);
    rest = decoded.rest;
    decoded.keys.forEach(onKey);
    if (rest) timer = setTimeout(() => ((rest = ""), onKey({ kind: "esc" })), rest === "\x1b" ? 50 : 300);
  };
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", read);
  process.stdin.on("end", () => process.emit("SIGHUP"));
  process.stdin.resume();
  out.on("resize", onResize);
  out.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EIO" && error.code !== "EPIPE") throw error;
    process.emit("SIGHUP");
  });
  out.write("\x1b[?2004h" + (out.isTTY ? "\x1b[>4;1m" : "") + (pc.isColorSupported ? "\x1b]11;?\x07" : ""));
  const size = () => {
    const dimensions = [out.columns, out.rows];
    (out as unknown as { _handle: { getWindowSize(dimensions: number[]): number } })._handle.getWindowSize(dimensions);
    return dimensions;
  };
  return {
    write: (text: string) => out.write(text),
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
      try {
        process.stdin.setRawMode(false);
      } catch {}
      process.stdin.pause();
      out.write((out.isTTY ? "\x1b[>4;0m" : "") + "\x1b[?2004l\x1b[?25h");
    },
  };
}
