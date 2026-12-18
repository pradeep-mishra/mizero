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
  indic: ["বাংলা", "আমার সোনার বাংলা", "தாய்", "ಕೀ", "മലയാളം", "ලංකා", "नमस्ते", "ਪੰਜਾਬੀ", "ગુજરાતી", "ଓଡ଼ିଆ", "తెలుగు", "\u0995\u09be", "\u0b15\u0b3e", "\u0b95\u0bbe", "\u0c95\u0cc0", "\u0d15\u0d3e", "\u0d9a\u0dcf", "\u09be", "\u0dcf"],
  hangul: ["\u1161", "\u11a8", "\u1100\u1161", "\u1112\u1161\u11ab\u1100\u1173\u11af", "한글", "\ud7b0", "\ud7fb", "\u1100\ud7b0", "\ua960\u1161\u11a8", "\u1100\u1100\u1161"],
  arabic: ["العربية", "\u0605", "\u0605\u0661", "\u0890", "\u0890\u0661", "\u0891\u0662", "\u08e2", "\u08e2\u0661", "\u0600\u0661\u0662", "\u06dd\u0661", "\u0628\u0650\u0633\u0652\u0645"],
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
  const sweep = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const width = stringWidth(String.fromCodePoint(cp));
    if (!sweep.length || sweep.at(-1)[1] !== width) sweep.push([cp, width]);
  }
  expect(sweep.find(([cp]) => cp === 0x20)[1]).toBe(1);
  writeGolden("width", { cases, sweep });
}, 300000);
