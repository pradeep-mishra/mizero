import pc from "picocolors";
import stringWidth from "string-width";

type Screen = { write(text: string): void; columns: number; rows: number };

export function wrap(line: string, cols: number) {
  const rows: string[] = [];
  let current = "";
  let width = 0;
  for (const [, esc, char] of line.matchAll(/(\x1b\[[\d;]*m)|(.)/gsu)) {
    if (esc) {
      current += esc;
      continue;
    }
    const charWidth = stringWidth(char!);
    if (width + charWidth > cols) {
      rows.push(current);
      current = "";
      width = 0;
    }
    current += char;
    width += charWidth;
  }
  return [...rows, current];
}

export const look = {
  assistant: "● ",
  prompt: "❯ ",
  hang: 2,
  bullet: "- ",
  nested: "◦ ",
  gutter: pc.dim("│ "),
  rule: (columns: number) => pc.dim("─".repeat(columns)),
  table: { border: pc.dim, tl: "┌", tm: "┬", tr: "┐", ml: "├", mm: "┼", mr: "┤", bl: "└", bm: "┴", br: "┘", bar: "│", line: "─" },
  bar: (text: string) => pc.bgBlackBright(pc.whiteBright(text)),
  bold: pc.bold,
  dim: pc.dim,
  italic: pc.italic,
  underline: pc.underline,
  red: pc.red,
  yellow: pc.yellow,
  blue: pc.blue,
  link: (text: string) => pc.blue(pc.underline(text)),
  code: pc.blue,
  heading: pc.bold,
  spinner: Array.from("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"),
  ellipsis: "…",
};

type Cursor = { row: number; col: number };

const slotOfOpen: Record<string, string> = { 1: "weight", 2: "weight", 3: "italic", 4: "underline", 31: "color", 33: "color", 34: "color", 97: "color", 100: "background" };
const slotOfClose: Record<string, string> = { 22: "weight", 23: "italic", 24: "underline", 39: "color", 49: "background" };
const closer: Record<string, number> = { weight: 22, italic: 23, underline: 24, color: 39, background: 49 };

function settle(rows: string[]) {
  const open = new Map<string, string[]>();
  return rows.map((row) => {
    const prefix = [...open.values()].flat().join("");
    for (const [, code] of row.matchAll(/\x1b\[(\d+)m/g)) {
      const opened = slotOfOpen[code!];
      const closed = slotOfClose[code!];
      if (opened) open.set(opened, [...(opened === "weight" ? (open.get(opened) ?? []) : []), `\x1b[${code}m`]);
      else if (closed) open.delete(closed);
    }
    return prefix + row + [...open.keys()].map((slot) => `\x1b[${closer[slot]}m`).join("");
  });
}

export function createRenderer(out: Screen) {
  let live: string[] = [];
  let cursor: Cursor | undefined;
  let rows: string[] = [];
  let pos = 0;
  let col = 0;
  let width = out.columns;
  let body = "";
  const flush = () => {
    if (body) out.write("\x1b[?2026h" + body + "\x1b[?2026l");
    body = "";
  };
  const go = (row: number) => {
    if (row > pos) body += `\x1b[${row - pos}B`;
    else if (row < pos) body += `\x1b[${pos - row}A`;
    pos = row;
  };
  const put = (row: number, text: string) => {
    go(row);
    body += "\r\x1b[2K" + text;
    col = -1;
  };
  const erase = () => {
    if (!rows.length) return;
    go(0);
    body += "\r\x1b[J";
    rows = [];
    col = -1;
  };
  const sum = (counts: number[]) => counts.reduce((a, b) => a + b, 0);
  const rewrap = () => {
    if (out.columns === width) return;
    const before = sum(rows.slice(0, pos).map((row) => wrap(row, out.columns).length));
    const inRow = Math.floor(Math.max(col, 0) / out.columns);
    width = out.columns;
    if (!rows.length) return;
    pos = before + inRow;
    erase();
  };
  const pieces = () => live.map((line) => wrap(line, width));
  const layout = (wrapped: string[][]) => settle(wrapped.flat()).slice(-out.rows);
  const cursorSpot = (wrapped: string[][], next: string[]): [number, number] => {
    const last = next.length - 1;
    if (!cursor) return [last, Math.min(width - 1, stringWidth(next[last]!))];
    const dropped = Math.max(0, sum(wrapped.map((p) => p.length)) - next.length);
    const lineRows = wrapped[cursor.row] ?? [""];
    let start = 0;
    let index = 0;
    while (index < lineRows.length - 1 && cursor.col >= start + stringWidth(lineRows[index]!)) start += stringWidth(lineRows[index++]!);
    const row = sum(wrapped.slice(0, cursor.row).map((p) => p.length)) + index - dropped;
    return [Math.min(last, Math.max(0, row)), Math.min(width - 1, cursor.col - start)];
  };
  const paint = (committed: string[]) => {
    const wrapped = pieces();
    const tail = layout(wrapped);
    const next = [...committed, ...tail];
    let head = 0;
    while (head < rows.length && head < next.length && rows[head] === next[head]) head++;
    let same = 0;
    while (same < rows.length - head && same < next.length - head && rows[rows.length - 1 - same] === next[next.length - 1 - same]) same++;
    const delta = next.length - rows.length;
    if (delta && same && next.length <= out.rows && rows.length <= out.rows) {
      if (delta > 0) {
        const at = rows.length - same;
        go(rows.length - 1);
        body += "\r\n".repeat(delta);
        pos += delta;
        go(at);
        body += `\x1b[${delta}L`;
        rows.splice(at, 0, ...Array<string>(delta).fill(""));
      } else {
        const at = next.length - same;
        go(at);
        body += `\x1b[${-delta}M`;
        rows.splice(at, -delta);
      }
      col = -1;
    }
    if (rows.length === next.length) next.forEach((row, k) => row !== rows[k] && put(k, row));
    else {
      if (head && head === rows.length) {
        go(head - 1);
        body += "\r\n" + next.slice(head).join("\r\n");
      } else {
        go(head);
        body += "\r\x1b[J" + next.slice(head).join("\r\n");
      }
      pos = Math.max(head, next.length - 1);
      col = -1;
    }
    rows = next;
    if (tail.length) {
      const [row, column] = cursorSpot(wrapped, tail);
      go(committed.length + row);
      if (column !== col) body += `\x1b[${column + 1}G`;
      col = column;
    } else if (committed.length) {
      go(committed.length - 1);
      body += "\r\n";
      pos = committed.length;
      col = 0;
    }
    rows = tail;
    pos -= committed.length;
  };
  return {
    setLive(lines: string[], at?: Cursor) {
      live = lines;
      cursor = at;
      rewrap();
      paint([]);
      flush();
    },
    commit(lines: string[], next = live, at = cursor) {
      live = next;
      cursor = at;
      rewrap();
      paint(settle(lines.flatMap((line) => wrap(line, width))));
      flush();
    },
    resize() {
      rewrap();
      paint([]);
      flush();
    },
    clear() {
      rewrap();
      erase();
      flush();
      live = [];
      cursor = undefined;
    },
  };
}
