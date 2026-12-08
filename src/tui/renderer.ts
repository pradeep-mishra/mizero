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

export function createRenderer(out: Screen) {
  let live: string[] = [];
  let rows: string[] = [];
  let width = out.columns;
  const layout = (lines: string[]) => lines.flatMap((line) => wrap(line, width)).slice(-out.rows);
  const upAndErase = (count: number) => (count > 0 ? `\x1b[${count}A` : "") + "\r\x1b[J";
  const eraseLive = () => {
    const sequence = rows.length ? upAndErase(rows.length - 1) : "";
    rows = [];
    return sequence;
  };
  const rewrapOnResize = () => {
    const columns = out.columns;
    const sequence = columns === width ? "" : ((rows = rows.flatMap((line) => wrap(line, columns))), eraseLive());
    width = columns;
    return sequence;
  };
  const repaintLive = () => {
    const next = layout(live);
    let i = 0;
    while (i < rows.length && rows[i] === next[i]) i++;
    if (i === rows.length && i === next.length) return "";
    i = Math.max(0, Math.min(i, next.length - 1, rows.length - 1));
    const sequence = (rows.length ? upAndErase(rows.length - 1 - i) : "") + next.slice(i).join("\r\n");
    rows = next;
    return sequence;
  };
  return {
    setLive(lines: string[]) {
      live = lines;
      out.write(rewrapOnResize() + repaintLive());
    },
    commit(lines: string[], next = live) {
      live = next;
      out.write(rewrapOnResize() + eraseLive() + lines.flatMap((line) => wrap(line, width)).join("\r\n") + "\r\n" + repaintLive());
    },
    resize() {
      out.write(rewrapOnResize() + repaintLive());
    },
    clear() {
      out.write(rewrapOnResize() + eraseLive());
      live = [];
    },
  };
}
