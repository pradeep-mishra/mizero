import stringWidth from "string-width";
import { escapeControls } from "./markdown";
import { look } from "./renderer";

const segmenter = new Intl.Segmenter();
const split = (text: string) => Array.from(segmenter.segment(text), (part) => part.segment);

export function createInput() {
  let text = "";
  let cursor = 0;
  let draft = "";
  let historyIndex = -1;
  const history: string[] = [];
  let wantedColumn: number | undefined;
  let anchor: number | undefined;
  const range = () => (anchor === undefined || anchor === cursor ? undefined : ([Math.min(anchor, cursor), Math.max(anchor, cursor)] as const));
  const removeSelection = () => {
    const selected = range();
    anchor = undefined;
    if (!selected) return false;
    wantedColumn = undefined;
    const graphemes = split(text);
    graphemes.splice(selected[0], selected[1] - selected[0]);
    text = graphemes.join("");
    cursor = selected[0];
    return true;
  };
  type Row = { text: string; from: number; to: number; last: boolean; graphemes: string[] };
  const layout = (width: number) => {
    const rows: Row[] = [];
    const selected = range();
    const total = split(text).length;
    let base = 0;
    const columns = Math.max(1, width - 2);
    text.split("\n").forEach((line, index) => {
      const parts: string[][] = [[]];
      const used = [0];
      for (const grapheme of split(line)) {
        const escaped = escapeControls(grapheme);
        const size = Math.max(stringWidth(escaped), Array.from(escaped).reduce((sum, point) => sum + stringWidth(point), 0));
        if (used.at(-1)! + size > columns && parts.at(-1)!.length) (parts.push([]), used.push(0));
        parts.at(-1)!.push(grapheme);
        used[used.length - 1]! += size;
      }
      let from = 0;
      parts.forEach((graphemes, part) => {
        const first = base + from;
        const shown = graphemes.map((grapheme, offset) => {
          const escaped = escapeControls(grapheme);
          return selected && first + offset >= selected[0] && first + offset < selected[1] ? look.reverse(escaped) : escaped;
        });
        const to = first + graphemes.length;
        const last = part === parts.length - 1;
        const newline = last && selected && to >= selected[0] && to < selected[1] && to < total && used[part]! < columns ? look.reverse(" ") : "";
        rows.push({ text: (index || part ? "  " : look.prompt) + shown.join("") + newline, from: first, to, last, graphemes });
        from += graphemes.length;
      });
      base += from + 1;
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
  const vertical = (columns: number, step: number, extend: boolean) => {
    anchor = extend ? (anchor ?? cursor) : undefined;
    const rows = layout(columns);
    const here = locate(rows);
    const target = rows[here.row + step];
    if (!target) {
      if (extend) cursor = step < 0 ? 0 : split(text).length;
      return extend;
    }
    wantedColumn ??= here.col;
    let count = 0;
    while (count < target.graphemes.length - (target.last ? 0 : 1) && 2 + width(target.graphemes.slice(0, count + 1)) <= wantedColumn) count++;
    cursor = target.from + count;
    return true;
  };
  const recall = (value: string) => {
    wantedColumn = undefined;
    anchor = undefined;
    text = value;
    cursor = split(value).length;
  };
  const remove = (from: number) => {
    wantedColumn = undefined;
    const graphemes = split(text);
    graphemes.splice(from, 1);
    text = graphemes.join("");
  };
  return {
    get text() {
      return text;
    },
    insert(value: string) {
      removeSelection();
      wantedColumn = undefined;
      const graphemes = split(text);
      const before = graphemes.slice(0, cursor).join("") + value;
      text = before + graphemes.slice(cursor).join("");
      cursor = split(before).length;
    },
    backspace() {
      if (removeSelection()) return;
      if (cursor) remove(--cursor);
    },
    delete() {
      if (removeSelection()) return;
      remove(cursor);
    },
    left() {
      wantedColumn = undefined;
      const selected = range();
      anchor = undefined;
      cursor = selected ? selected[0] : Math.max(0, cursor - 1);
    },
    right() {
      wantedColumn = undefined;
      const selected = range();
      anchor = undefined;
      cursor = selected ? selected[1] : Math.min(split(text).length, cursor + 1);
    },
    clear() {
      wantedColumn = undefined;
      anchor = undefined;
      text = "";
      cursor = 0;
      historyIndex = -1;
    },
    take() {
      wantedColumn = undefined;
      anchor = undefined;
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
    up(width: number, extend = false) {
      return vertical(width, -1, extend);
    },
    down(width: number, extend = false) {
      return vertical(width, 1, extend);
    },
    selectLeft() {
      wantedColumn = undefined;
      anchor ??= cursor;
      cursor = Math.max(0, cursor - 1);
    },
    selectRight() {
      wantedColumn = undefined;
      anchor ??= cursor;
      cursor = Math.min(split(text).length, cursor + 1);
    },
    view(width: number, max: number) {
      const rows = layout(width);
      const { row, col } = locate(rows);
      const start = Math.max(0, Math.min(rows.length - max, row));
      return { rows: rows.slice(start, start + max).map((entry) => entry.text), row: row - start, col };
    },
  };
}
