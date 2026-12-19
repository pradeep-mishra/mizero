import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const [tree, out] = process.argv.slice(2).map((path) => resolve(path));
if (!tree || !out) {
  console.error("usage: node inline-tables.mjs <extracted tree with marked 18.4.1> <output folder>");
  process.exit(1);
}
const { Lexer } = await import(pathToFileURL(createRequire(join(tree, "package.json")).resolve("marked")).href);

const flat = (test) => {
  const found = [];
  for (let code = 0; code <= 0x10ffff; code++) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    if (!test.test(String.fromCodePoint(code))) continue;
    const last = found.at(-1);
    if (last && last[1] === code - 1) last[1] = code;
    else found.push([code, code]);
  }
  return found.flat();
};

const tables = [
  ["PUNCTUATION_AND_SYMBOLS", /[\p{P}\p{S}]/u],
  ["LETTERS", /\p{L}/u],
  ["OPENING_PUNCTUATION", /\p{Ps}/u],
  ["INITIAL_QUOTES", /\p{Pi}/u],
  ["CLOSING_PUNCTUATION", /\p{Pe}/u],
  ["FINAL_QUOTES", /\p{Pf}/u],
];
const array = ([name, test]) => {
  const values = flat(test).map((value) => `0x${value.toString(16)}`);
  return `const ${name}: [u32; ${values.length}] = [${values.join(", ")}];\n`;
};

const characters = `${tables.map(array).join("\n")}
fn in_table(table: &[u32], character: char) -> bool {
    let code = character as u32;
    let (mut low, mut high) = (0, table.len() / 2);
    while low < high {
        let middle = (low + high) / 2;
        if table[2 * middle + 1] < code {
            low = middle + 1;
        } else if table[2 * middle] > code {
            high = middle;
        } else {
            return true;
        }
    }
    false
}

pub fn is_space(character: char) -> bool {
    matches!(
        character,
        '\\t'..='\\r'
            | ' '
            | '\\u{a0}'
            | '\\u{1680}'
            | '\\u{2000}'..='\\u{200a}'
            | '\\u{2028}'
            | '\\u{2029}'
            | '\\u{202f}'
            | '\\u{205f}'
            | '\\u{3000}'
            | '\\u{feff}'
    )
}

pub fn is_word(character: char) -> bool {
    character.is_ascii_alphanumeric() || character == '_'
}

pub fn is_punctuation_or_symbol(character: char) -> bool {
    in_table(&PUNCTUATION_AND_SYMBOLS, character)
}

pub fn is_letter_or_number(character: char) -> bool {
    in_table(&LETTERS, character) || character.is_numeric()
}

pub fn is_opening_punctuation(character: char) -> bool {
    in_table(&OPENING_PUNCTUATION, character)
}

pub fn is_initial_quote(character: char) -> bool {
    in_table(&INITIAL_QUOTES, character)
}

pub fn is_closing_punctuation(character: char) -> bool {
    in_table(&CLOSING_PUNCTUATION, character)
}

pub fn is_final_quote(character: char) -> bool {
    in_table(&FINAL_QUOTES, character)
}
`;

const inline = Lexer.rules.inline.gfm;
const patterns = [
  ["ESCAPE", inline.escape],
  ["TAG", inline.tag],
  ["LINK", inline.link],
  ["REFERENCE_LINK", inline.reflink],
  ["SHORT_REFERENCE_LINK", inline.nolink],
  ["EMPHASIS_OPENER", inline.emStrongLDelim],
  ["ASTERISK_CLOSER", inline.emStrongRDelimAst],
  ["UNDERSCORE_CLOSER", inline.emStrongRDelimUnd],
  ["STRIKE_OPENER", inline.delLDelim],
  ["STRIKE_CLOSER", inline.delRDelim],
  ["CODE_SPAN", inline.code],
  ["LINE_BREAK", inline.br],
  ["AUTOLINK", inline.autolink],
  ["URL", inline.url],
  ["BACKPEDAL", inline._backpedal],
  ["TEXT", inline.text],
  ["CODE_OR_ESCAPE", inline.anyPunctuationOutsideCode],
  ["BLOCK_SKIP", inline.blockSkip],
  ["NUMERIC_REFERENCE", /&#(?:(\d{1,7})|[Xx]([A-Fa-f0-9]{1,6}));/],
  ["NUMERIC_REFERENCE_OR_AMPERSAND", /&#(?:(\d{1,7})|[Xx]([A-Fa-f0-9]{1,6}));|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/],
  ["TABLE", Lexer.rules.block.gfm.table],
];
const rules = patterns
  .map(([name, regex]) => `pub const ${name}: &str = r##"${regex.source.replaceAll("\\p{P}\\p{S}", "\\p{PS}")}"##;\n`)
  .join("");

mkdirSync(out, { recursive: true });
const files = [
  [join(out, "characters.rs"), characters],
  [join(out, "patterns.rs"), rules],
];
for (const [file, text] of files) {
  writeFileSync(file, text);
  spawnSync("rustfmt", ["--edition", "2024", file], { stdio: "inherit" });
}
