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
  review: ["র\u200d্যাব", "র\u200d্যাংক", "ខ្មែរ", "क्\u200dष", "가🏻", "\u1160\u200d", "\u0605字", "👍\u09be", "👍\ufe0e", "🏳\u200d🌈", "မြန်မာ", "ភាសាខ្មែរ", "ক্ষ", "শ্রী", "ജ്\u200dഞ", "ශ්\u200dරී", "〰\u09be", "〰\ufe0e\u09be", "🈂\ufe0e\u09be", "🈂\u{1f3fb}\u09be", "\u303d\u09be", "\u3297\u09be", "\u3299\u09be", "\u{1f237}\u09be", "\u{16d63}\u{16d64}", "\u{16d63}\u{16d64}\u{16d65}"],
  mixed: ["a字👍🏽e\u0301🇯🇵", "thanks, that looks great 👍🏽 please", "字漢語日本文你好世界", "x👨‍👩‍👧y❤️z🇮🇳"],
};

const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const next = random(17);
const pick = (list) => list[Math.floor(next() * list.length)];
const range = (from, to, keep = () => true) => Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i)).filter((c) => !/\p{Cn}/u.test(c) && keep(c));
const letter = (c) => /\p{L}/u.test(c);
const mark = (c) => /\p{M}/u.test(c);
const ZWJ = "\u200d";
const ZWNJ = "\u200c";
const scripts = {
  devanagari: [0x900, 0x97f], bengali: [0x980, 0x9ff], gurmukhi: [0xa00, 0xa7f], gujarati: [0xa80, 0xaff], oriya: [0xb00, 0xb7f],
  tamil: [0xb80, 0xbff], telugu: [0xc00, 0xc7f], kannada: [0xc80, 0xcff], malayalam: [0xd00, 0xd7f], sinhala: [0xd80, 0xdff],
  tibetan: [0xf00, 0xfff], balinese: [0x1b00, 0x1b7f], javanese: [0xa980, 0xa9df], grantha: [0x11300, 0x1137f], tirhuta: [0x11480, 0x114df],
  khmer: [0x1780, 0x17ff], myanmar: [0x1000, 0x109f],
};
const brahmic = (from, to) => {
  const consonants = range(from, to, letter);
  const marks = range(from, to, mark);
  const shapes = [
    () => [pick(consonants), pick(marks)],
    () => [pick(consonants), pick(marks), pick(consonants)],
    () => [pick(consonants), ZWJ, pick(marks), pick(consonants), pick(marks)],
    () => [pick(consonants), pick(marks), ZWJ, pick(consonants)],
    () => [pick(consonants), pick(marks), ZWNJ, pick(consonants), pick(marks)],
    () => [pick(consonants), pick(marks), pick(marks)],
    () => [pick(consonants), pick(marks), pick(consonants), pick(marks), pick(consonants)],
    () => Array.from({ length: 2 + Math.floor(next() * 5) }, (_, i) => (i ? pick([...consonants, ...marks, ...marks, ZWJ, ZWNJ]) : pick(consonants))),
  ];
  return () => pick(shapes)().join("");
};
const leading = range(0x1100, 0x115f).concat(range(0xa960, 0xa97c));
const vowels = range(0x1160, 0x11a7).concat(range(0xd7b0, 0xd7c6));
const trailing = range(0x11a8, 0x11ff).concat(range(0xd7cb, 0xd7fb));
const syllables = range(0xac00, 0xd7a3);
const fillers = ["\u115f", "\u1160", "\u3164", "\uffa0"];
const modifiers = range(0x1f3fb, 0x1f3ff);
const combining = range(0x300, 0x36f);
const hangul = () => {
  const tail = () => pick([pick(modifiers), pick(combining), ZWJ, pick(fillers), pick(trailing), "\ufe0f"]);
  const parts = pick([
    () => [pick(leading), pick(vowels)],
    () => [pick(leading), pick(vowels), pick(trailing)],
    () => [pick(fillers), pick(vowels)],
    () => [pick(leading), pick(fillers)],
    () => [pick(syllables), pick(trailing)],
    () => [pick(syllables), tail()],
    () => [pick(leading), pick(leading), pick(vowels), tail()],
    () => [pick([...leading, ...vowels, ...trailing, ...fillers, ...syllables]), tail(), tail()],
  ])();
  return parts.join("");
};
const pictographs = range(0x1f300, 0x1faff, (c) => /\p{Extended_Pictographic}/u.test(c)).concat(range(0x2600, 0x27bf, (c) => /\p{Extended_Pictographic}/u.test(c)));
const regional = range(0x1f1e6, 0x1f1ff);
const keycaps = ["0", "1", "5", "9", "#", "*"];
const emoji = () =>
  pick([
    () => pick(pictographs) + pick(["\ufe0f", "\ufe0e", ""]),
    () => pick(pictographs) + pick(modifiers),
    () => pick(pictographs) + ZWJ + pick(pictographs),
    () => pick(pictographs) + pick(modifiers) + ZWJ + pick(pictographs) + pick(["\ufe0f", ""]),
    () => pick(pictographs) + "\ufe0f" + ZWJ + pick(pictographs) + "\ufe0f",
    () => pick(regional) + pick(regional),
    () => pick(regional),
    () => pick(keycaps) + pick(["\ufe0f\u20e3", "\u20e3"]),
    () => pick(pictographs) + pick(["\u09be", "\u0301", ZWNJ, "\ufe0e\ufe0f"]),
    () => pick(regional) + ZWJ + pick(pictographs),
  ])();
const prependedMarks = ["\u0600", "\u0601", "\u0602", "\u0603", "\u0604", "\u0605", "\u06dd", "\u070f", "\u0890", "\u0891", "\u08e2", "\u{110bd}", "\u{110cd}"];
const wide = range(0x4e00, 0x4fff).concat(syllables.slice(0, 400), pictographs.slice(0, 200), range(0xff01, 0xff5e));
const prepended = () => pick(prependedMarks) + pick([pick(wide), pick(wide) + pick(modifiers), "a", "\u0661", pick(prependedMarks) + pick(wide), pick(leading) + pick(vowels)]);
const generators = {
  ...Object.fromEntries(Object.entries(scripts).map(([name, [from, to]]) => [name, brahmic(from, to)])),
  hangul,
  emoji,
  prepended,
};
const counts = { hangul: 2000, emoji: 3000, prepended: 1500 };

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
  const clusters = Object.fromEntries(
    Object.entries(generators).map(([group, make]) => {
      const texts = [...new Set(Array.from({ length: counts[group] ?? 1500 }, make))];
      const widths = texts.map((text) => stringWidth(text));
      expect(texts.every((text) => !text.includes("\n")) && widths.every((width) => width < 10)).toBe(true);
      return [group, { texts: texts.join("\n"), widths: widths.join("") }];
    }),
  );
  writeGolden("width", { cases, sweep, clusters });
}, 300000);
