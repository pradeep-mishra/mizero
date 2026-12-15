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
  const recall = (value: string) => {
    text = value;
    cursor = split(value).length;
  };
  const remove = (from: number) => {
    const graphemes = split(text);
    graphemes.splice(from, 1);
    text = graphemes.join("");
  };
  return {
    get text() {
      return text;
    },
    insert(value: string) {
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
      cursor = Math.max(0, cursor - 1);
    },
    right() {
      cursor = Math.min(split(text).length, cursor + 1);
    },
    clear() {
      text = "";
      cursor = 0;
      historyIndex = -1;
    },
    take() {
      const taken = text;
      history.unshift(taken);
      text = "";
      cursor = 0;
      historyIndex = -1;
      return taken;
    },
    up() {
      if (historyIndex + 1 >= history.length) return;
      if (historyIndex < 0) draft = text;
      recall(history[++historyIndex]!);
    },
    down() {
      if (historyIndex < 0) return;
      recall(--historyIndex < 0 ? draft : history[historyIndex]!);
    },
    view(width: number, max: number) {
      const rows: string[] = [];
      let at = { row: 0, col: 2 };
      let rest = cursor;
      text.split("\n").forEach((line, index) => {
        const graphemes = split(line);
        const wrapped = wrap(escapeControls(line), Math.max(1, width - 2));
        if (rest >= 0 && rest <= graphemes.length) {
          let offset = escapeControls(graphemes.slice(0, rest).join("")).length;
          let part = 0;
          while (part < wrapped.length - 1 && offset >= wrapped[part]!.length) offset -= wrapped[part++]!.length;
          at = { row: rows.length + part, col: 2 + stringWidth(wrapped[part]!.slice(0, offset)) };
        }
        rest -= graphemes.length + 1;
        wrapped.forEach((row, part) => rows.push((index || part ? "  " : look.prompt) + row));
      });
      if (stringWidth(rows.at(-1)!) >= width) rows.push("  ");
      if (at.row === rows.length - 2 && at.col >= width && cursor === split(text).length) at = { row: rows.length - 1, col: 2 };
      const start = Math.max(0, Math.min(rows.length - max, at.row));
      return { rows: rows.slice(start, start + max), row: at.row - start, col: at.col };
    },
  };
}
