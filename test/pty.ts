import { fileURLToPath } from "node:url";
import stringWidth from "string-width";
import type { createHarness } from "./harness";

type Step = { until?: string; after?: number; send?: string; sendHex?: string; cols?: number; rows?: number; hangup?: boolean; termios?: boolean; signal?: number; closeExtra?: boolean; echo?: number };
type Spec = { bin: string; args: string[]; cols: number; rows: number; steps: Step[]; timeoutMs: number; extra?: "stdin" | "stdout" | "pipe" };
type Termios = { opost: boolean; onlcr: boolean; icrnl: boolean; ixon: boolean; isig: boolean; icanon: boolean; echo: boolean; cs8: boolean; vmin: number; vtime: number };
type Result = { exit: number; chunks: number[][]; marks: number[]; markTimes: number[]; icanon: boolean; echo: boolean; exited: boolean; exitMs: number | null; elapsedMs: number; termios: Termios[] };

const driverSlackMs = 30000;
const loadFactor = 3;
const driver = fileURLToPath(new URL("./pty_drive.py", import.meta.url));

export async function drive(h: Awaited<ReturnType<typeof createHarness>>, spec: Spec) {
  const timeoutMs = spec.timeoutMs * loadFactor;
  const r = await h.run([driver, JSON.stringify({ ...spec, timeoutMs, tailMs: spec.timeoutMs })], { bin: "python3", timeoutMs: timeoutMs + driverSlackMs });
  const last = r.stderr.trim().split("\n").pop() ?? "";
  let result: Result;
  try {
    result = JSON.parse(last) as Result;
  } catch {
    const how = r.timedOut ? `timed out after ${timeoutMs + driverSlackMs} ms` : `ended with status ${r.status} and signal ${r.signal}`;
    throw new Error(`pty driver gave no result: it ${how}; last stderr line: ${JSON.stringify(last.slice(-300))}`);
  }
  return { ...r, ...result };
}

function emulate(bytes: string, cols: number, rows: number) {
  const buf: string[][] = [[]];
  const flags: boolean[][] = [[]];
  let reverse = false;
  let top = 0;
  let y = 0;
  let x = 0;
  let cursorVisible = true;
  const down = () => {
    y++;
    buf[y] ??= [];
    flags[y] ??= [];
    if (y - top >= rows) top++;
  };
  for (const [t, params = "", cmd] of bytes.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])|[\s\S]/gu)) {
    const n = Number(params) || 1;
    const xe = Math.min(x, cols - 1);
    if (cmd === "A") y = Math.max(top, y - n);
    else if (cmd === "B") for (let i = 0; i < n && y < top + rows - 1; i++) down();
    else if (cmd === "C") x = Math.min(cols - 1, x + n);
    else if (cmd === "D") x = Math.max(0, xe - n);
    else if (cmd === "G") x = Math.min(cols - 1, n - 1);
    else if (cmd === "K") {
      buf[y].length = params === "2" ? 0 : Math.min(xe, buf[y].length);
      if (flags[y]) flags[y].length = Math.min(flags[y].length, buf[y].length);
    }
    else if (cmd === "L") {
      buf.splice(y, 0, ...Array.from({ length: n }, () => []));
      buf.length = Math.min(buf.length, top + rows);
      flags.splice(y, 0, ...Array.from({ length: n }, () => []));
      flags.length = buf.length;
    } else if (cmd === "M") {
      buf.splice(y, n);
      flags.splice(y, n);
    }
    else if (cmd === "J") {
      buf[y].length = Math.min(xe, buf[y].length);
      buf.length = y + 1;
      flags.length = y + 1;
      if (flags[y]) flags[y].length = Math.min(flags[y].length, buf[y].length);
    } else if (cmd === "m") {
      if (!params.startsWith(">")) for (const code of params === "" ? ["0"] : params.split(";")) {
        if (code === "7") reverse = true;
        else if (code === "27" || code === "0") reverse = false;
      }
    } else if (params === "?25") cursorVisible = cmd === "h";
    else if (cmd) continue;
    else if (t === "\r") x = 0;
    else if (t === "\n") down();
    else if (t === "\b") x = Math.max(0, x - 1);
    else {
      const w = stringWidth(t);
      if (!w) continue;
      if (x + w > cols) {
        x = 0;
        down();
      }
      buf[y][x] = t;
      flags[y] ??= [];
      flags[y]![x] = reverse;
      if (w === 2) {
        buf[y][x + 1] = "";
        flags[y]![x + 1] = reverse;
      }
      x += w;
    }
  }
  const lines = buf.map((r) => Array.from(r, (c) => c ?? " ").join("").trimEnd());
  return { lines, cursor: { row: y - top, col: Math.min(x, cols - 1) }, cursorVisible, scrollback: top, flags };
}

export function screen(bytes: string, cols: number, rows: number) {
  const { flags: _, ...rest } = emulate(bytes, cols, rows);
  return rest;
}

export function reverseCells(bytes: string, cols: number, rows: number) {
  const { flags, lines } = emulate(bytes, cols, rows);
  return lines.map((_, i) => Array.from({ length: cols }, (__, c) => flags[i]?.[c] === true));
}

export function frames(bytes: string) {
  return bytes.split(/\x1b\[\?2026[hl]/).filter(Boolean);
}
