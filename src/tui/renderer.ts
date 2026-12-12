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
  const rewrap = () => {
    if (out.columns === width) return;
    width = out.columns;
    if (!rows.length) return;
    const counts = rows.map((row) => wrap(row, width).length);
    pos = counts.slice(0, pos + 1).reduce((a, b) => a + b, 0) - 1;
    erase();
  };
  const layout = () => live.flatMap((line) => wrap(line, width)).slice(-out.rows);
  const paint = (next: string[]) => {
    let i = 0;
    while (i < rows.length && i < next.length && rows[i] === next[i]) i++;
    let j = 0;
    while (j < rows.length - i && j < next.length - i && rows[rows.length - 1 - j] === next[next.length - 1 - j]) j++;
    const d = next.length - rows.length;
    const fits = next.length <= out.rows && rows.length <= out.rows;
    if (d && j && fits) {
      const p = d > 0 ? rows.length - j : next.length - j;
      if (d > 0) {
        go(rows.length - 1);
        body += "\r\n".repeat(d);
        pos += d;
        go(p);
        body += `\x1b[${d}L`;
        rows.splice(p, 0, ...Array<string>(d).fill(""));
      } else {
        go(p);
        body += `\x1b[${-d}M`;
        rows.splice(p, -d);
      }
      col = -1;
    }
    if (rows.length === next.length) next.forEach((row, k) => row !== rows[k] && put(k, row));
    else {
      go(i);
      body += "\r\x1b[J" + next.slice(i).join("\r\n");
      pos = Math.max(i, next.length - 1);
      col = -1;
    }
    rows = next;
    if (!next.length) return;
    let r = next.length - 1;
    let c = stringWidth(next[r]!);
    if (cursor) {
      const dropped = Math.max(0, live.reduce((n, line) => n + wrap(line, width).length, 0) - next.length);
      const before = live.slice(0, cursor.row).reduce((n, line) => n + wrap(line, width).length, 0);
      r = Math.min(next.length - 1, Math.max(0, before + Math.floor(cursor.col / width) - dropped));
      c = cursor.col % width;
    }
    go(r);
    if (c !== col) body += `\x1b[${c + 1}G`;
    col = c;
  };
  const draw = () => {
    paint(layout());
    flush();
  };
  return {
    setLive(lines: string[], at?: Cursor) {
      live = lines;
      cursor = at;
      rewrap();
      draw();
    },
    commit(lines: string[], next = live, at = cursor) {
      live = next;
      cursor = at;
      rewrap();
      erase();
      if (lines.length) {
        body += lines.flatMap((line) => wrap(line, width)).join("\r\n") + "\r\n";
        pos = 0;
        col = 0;
      }
      draw();
    },
    resize() {
      rewrap();
      draw();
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
