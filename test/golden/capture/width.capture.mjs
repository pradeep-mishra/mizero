import stringWidth from "string-width";
import { expect, test } from "vitest";
import { writeGolden } from "./support.mjs";

const corpus = {
  ascii: ["", "a", " ", "hello world", "~!@#$%^&*()_+{}|:<>?", "tab\there"],
  cjk: ["字", "日本語", "한국어", "ｱｲｳ", "ＡＢＣ", "中文 and English", "你好世界"],
  combining: ["e\u0301", "a\u0300\u0301", "\u0301", "n\u0303o", "ก้", "क्षि", "\u1100\u1161\u11a8"],
  emoji: ["👍", "👍🏽", "🏽", "👨‍👩‍👧", "🧑🏽‍💻", "😀😃😄", "a🙂b", "👩‍❤️‍👨"],
  vs16: ["❤", "❤️", "❤︎", "☺️", "✌️", "#️⃣", "1️⃣", "©", "©️", "™️", "↔️"],
  flags: ["🇯🇵", "🇺🇸🇬🇧", "🇯", "🇮🇳", "🏴󠁧󠁢󠁳󠁣󠁴󠁿"],
  ambiguous: ["±", "→", "…", "─", "│", "●", "❯", "◦", "⠋", "Ω", "α", "й", "°", "×", "※", "☆", "①"],
  controls: ["\x00", "\x07", "\x08", "\t", "\n", "\r", "\x1b", "\x7f", "\x9b", "a\x01b", "^[", "^A", "^?", "a^[[7mb"],
  escapes: ["\x1b[1mab\x1b[22m", "\x1b[38;5;63mx\x1b[39m", "\x1b[2m│ \x1b[22m", "\x1b[100m\x1b[97m❯ hi\x1b[49m\x1b[39m"],
  invisible: ["\u200b", "a\u200db", "\ufeff", "\u00ad", "a\u2060b", "\u200e"],
  mixed: ["a字👍🏽e\u0301🇯🇵", "thanks, that looks great 👍🏽 please", "字漢語日本文你好世界", "x👨‍👩‍👧y❤️z🇮🇳"],
};

test("capture width", () => {
  const segmenter = new Intl.Segmenter();
  const cases = Object.entries(corpus).flatMap(([group, texts]) =>
    texts.map((text) => {
      const graphemes = [...segmenter.segment(text)].map((part) => part.segment);
      return { group, text, width: stringWidth(text), graphemes, graphemeWidths: graphemes.map((part) => stringWidth(part)) };
    }),
  );
  expect(cases.find((c) => c.text === "字").width).toBe(2);
  expect(cases.find((c) => c.text === "👍🏽").graphemes).toEqual(["👍🏽"]);
  writeGolden("width", { cases });
});
