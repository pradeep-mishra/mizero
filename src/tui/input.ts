import stringWidth from "string-width";
import { escapeControls } from "./markdown";
import { look, wrap } from "./renderer";

export function createInput() {
  let text = "";
  let draft = "";
  let historyIndex = -1;
  const history: string[] = [];
  return {
    get text() {
      return text;
    },
    insert(value: string) {
      text += value;
    },
    backspace() {
      text = Array.from(text).slice(0, -1).join("");
    },
    clear() {
      text = "";
      historyIndex = -1;
    },
    take() {
      const taken = text;
      history.unshift(taken);
      text = "";
      historyIndex = -1;
      return taken;
    },
    up() {
      if (historyIndex + 1 >= history.length) return;
      if (historyIndex < 0) draft = text;
      text = history[++historyIndex]!;
    },
    down() {
      if (historyIndex < 0) return;
      text = --historyIndex < 0 ? draft : history[historyIndex]!;
    },
    view(width: number, max: number) {
      const rows = text.split("\n").flatMap((line, index) => wrap(escapeControls(line), Math.max(1, width - 2)).map((row, part) => (index || part ? "  " : look.prompt) + row));
      if (stringWidth(rows.at(-1)!) >= width) rows.push("  ");
      const shown = rows.slice(-max);
      return { rows: shown, col: stringWidth(shown.at(-1)!) };
    },
  };
}
