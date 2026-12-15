import stringWidth from "string-width";
import { escapeControls } from "./markdown";
import { look, wrap } from "./renderer";

const segmenter = new Intl.Segmenter();
const split = (text: string) => Array.from(segmenter.segment(text), (part) => part.segment);

export function createInput() {
  let text = "";
  let cursor = 0;
  let draft = "";
  let historyIndex = -1;
  const history: string[] = [];
  let wanted: number | undefined;
  type Row = { text: string; from: number; to: number; last: boolean; graphemes: string[] };
  const layout = (width: number) => {
    const rows: Row[] = [];
    let base = 0;
    text.split("\n").forEach((line, index) => {
      const graphemes = split(line);
      let from = 0;
      const wrapped = wrap(escapeControls(line), Math.max(1, width - 2));
      wrapped.forEach((row, part) => {
        let to = from;
        for (let used = 0; to < graphemes.length && used < row.length; ) used += escapeControls(graphemes[to++]!).length;
        rows.push({ text: (index || part ? "  " : look.prompt) + row, from: base + from, to: base + to, last: part === wrapped.length - 1, graphemes: graphemes.slice(from, to) });
        from = to;
      });
      base += graphemes.length + 1;
    });
    const end = rows.at(-1)!;
    if (stringWidth(end.text) >= width) {
      end.last = false;
      rows.push({ text: "  ", from: end.to, to: end.to, last: true, graphemes: [] });
    }
    return rows;
  };
  const width = (graphemes: string[]) => stringWidth(escapeControls(graphemes.join("")));
  const locate = (rows: Row[]) => {
    const row = Math.max(0, rows.findIndex((entry) => cursor < entry.to || (cursor === entry.to && entry.last)));
    return { row, col: 2 + width(rows[row]!.graphemes.slice(0, cursor - rows[row]!.from)) };
  };
  const vertical = (columns: number, step: number) => {
    const rows = layout(columns);
    const here = locate(rows);
    const target = rows[here.row + step];
    if (!target) return false;
    wanted ??= here.col;
    let count = 0;
    while (count < target.graphemes.length - (target.last ? 0 : 1) && 2 + width(target.graphemes.slice(0, count + 1)) <= wanted) count++;
    cursor = target.from + count;
    return true;
  };
  const recall = (value: string) => {
    wanted = undefined;
    text = value;
    cursor = split(value).length;
  };
  const remove = (from: number) => {
    wanted = undefined;
    const graphemes = split(text);
    graphemes.splice(from, 1);
    text = graphemes.join("");
  };
  return {
    get text() {
      return text;
    },
    insert(value: string) {
      wanted = undefined;
      const graphemes = split(text);
      const before = graphemes.slice(0, cursor).join("") + value;
      text = before + graphemes.slice(cursor).join("");
      cursor = split(before).length;
    },
    backspace() {
      if (cursor) remove(--cursor);
    },
    delete() {
      remove(cursor);
    },
    left() {
      wanted = undefined;
      cursor = Math.max(0, cursor - 1);
    },
    right() {
      wanted = undefined;
      cursor = Math.min(split(text).length, cursor + 1);
    },
    clear() {
      wanted = undefined;
      text = "";
      cursor = 0;
      historyIndex = -1;
    },
    take() {
      wanted = undefined;
      const taken = text;
      history.unshift(taken);
      text = "";
      cursor = 0;
      historyIndex = -1;
      return taken;
    },
    previous() {
      if (historyIndex + 1 >= history.length) return;
      if (historyIndex < 0) draft = text;
      recall(history[++historyIndex]!);
    },
    next() {
      if (historyIndex < 0) return;
      recall(--historyIndex < 0 ? draft : history[historyIndex]!);
    },
    up(width: number) {
      return vertical(width, -1);
    },
    down(width: number) {
      return vertical(width, 1);
    },
    view(width: number, max: number) {
      const rows = layout(width);
      const { row, col } = locate(rows);
      const start = Math.max(0, Math.min(rows.length - max, row));
      return { rows: rows.slice(start, start + max).map((entry) => entry.text), row: row - start, col };
    },
  };
}
