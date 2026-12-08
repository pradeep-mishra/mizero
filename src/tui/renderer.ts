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
  let height = 0;
  let live: string[] = [];
  const top = () => (height > 1 ? `\x1b[${height - 1}A` : "") + "\r\x1b[J";
  const draw = () => {
    const rows = live.flatMap((l) => wrap(l, out.columns)).slice(-out.rows);
    height = rows.length;
    return rows.join("\r\n");
  };
  return {
    setLive(lines: string[]) {
      live = lines;
      out.write(top() + draw());
    },
    commit(lines: string[]) {
      out.write(top() + lines.flatMap((l) => wrap(l, out.columns)).join("\r\n") + "\r\n" + draw());
    },
    clear() {
      out.write(top());
      height = 0;
      live = [];
    },
  };
}
