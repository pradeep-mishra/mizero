import { escapeControls } from "./markdown";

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
    lines() {
      return text.split("\n").map((line, index) => (index ? "  " : "> ") + escapeControls(line));
    },
  };
}
