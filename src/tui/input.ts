import { visible } from "./markdown";

export function createInput() {
  let text = "";
  let draft = "";
  let at = -1;
  const history: string[] = [];
  return {
    get text() {
      return text;
    },
    insert(s: string) {
      text += s;
    },
    backspace() {
      text = Array.from(text).slice(0, -1).join("");
    },
    clear() {
      text = "";
      at = -1;
    },
    take() {
      const t = text;
      history.unshift(t);
      text = "";
      at = -1;
      return t;
    },
    up() {
      if (at + 1 >= history.length) return;
      if (at < 0) draft = text;
      text = history[++at]!;
    },
    down() {
      if (at < 0) return;
      text = --at < 0 ? draft : history[at]!;
    },
    lines() {
      return text.split("\n").map((l, i) => (i ? "  " : "> ") + visible(l));
    },
  };
}
