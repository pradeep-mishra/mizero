import stringWidth from "string-width";

type Out = { write(s: string): void; columns: number; rows: number };

export function wrap(line: string, cols: number) {
  const rows: string[] = [];
  let cur = "";
  let w = 0;
  for (const [, esc, ch] of line.matchAll(/(\x1b\[[\d;]*m)|(.)/gsu)) {
    if (esc) {
      cur += esc;
      continue;
    }
    const cw = stringWidth(ch!);
    if (w + cw > cols) {
      rows.push(cur);
      cur = "";
      w = 0;
    }
    cur += ch;
    w += cw;
  }
  return [...rows, cur];
}

export function createRenderer(out: Out) {
  let live: string[] = [];
  let rows: string[] = [];
  const layout = (lines: string[]) => lines.flatMap((l) => wrap(l, out.columns)).slice(-out.rows);
  const up = (n: number) => (n > 0 ? `\x1b[${n}A` : "") + "\r\x1b[J";
  const top = () => {
    const s = rows.length ? up(rows.length - 1) : "";
    rows = [];
    return s;
  };
  const paint = () => {
    const next = layout(live);
    let i = 0;
    while (i < rows.length && rows[i] === next[i]) i++;
    if (i === rows.length && i === next.length) return "";
    i = Math.max(0, Math.min(i, next.length - 1, rows.length - 1));
    const s = (rows.length ? up(rows.length - 1 - i) : "") + next.slice(i).join("\r\n");
    rows = next;
    return s;
  };
  return {
    setLive(lines: string[]) {
      live = lines;
      out.write(paint());
    },
    commit(lines: string[]) {
      out.write(top() + lines.flatMap((l) => wrap(l, out.columns)).join("\r\n") + "\r\n" + paint());
    },
    resize() {
      rows = rows.flatMap((l) => wrap(l, out.columns));
      out.write(top() + paint());
    },
    clear() {
      out.write(top());
      live = [];
    },
  };
}
