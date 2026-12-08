import stringWidth from "string-width";

type Out = { write(s: string): void; columns: number; rows: number };

export function wrap(line: string, cols: number, keep = true) {
  const indent = keep ? /^ */.exec(line.replace(/\x1b\[[\d;]*m/g, ""))![0].slice(0, cols >> 1) : "";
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
      cur = indent;
      w = indent.length;
    }
    cur += ch;
    w += cw;
  }
  return [...rows, cur];
}

export function createRenderer(out: Out) {
  let live: string[] = [];
  let rows: string[] = [];
  let w = out.columns;
  const layout = (lines: string[]) => lines.flatMap((l) => wrap(l, w)).slice(-out.rows);
  const up = (n: number) => (n > 0 ? `\x1b[${n}A` : "") + "\r\x1b[J";
  const top = () => {
    const s = rows.length ? up(rows.length - 1) : "";
    rows = [];
    return s;
  };
  const fit = () => {
    const c = out.columns;
    const s = c === w ? "" : ((rows = rows.flatMap((l) => wrap(l, c, false))), top());
    w = c;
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
      out.write(fit() + paint());
    },
    commit(lines: string[], next = live) {
      live = next;
      out.write(fit() + top() + lines.flatMap((l) => wrap(l, w)).join("\r\n") + "\r\n" + paint());
    },
    resize() {
      out.write(fit() + paint());
    },
    clear() {
      out.write(fit() + top());
      live = [];
    },
  };
}
