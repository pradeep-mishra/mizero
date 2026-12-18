import { Lexer, type Token } from "marked";
import stringWidth from "string-width";
import { look, settle, wrapWords } from "./renderer";

export const escapeControls = (text: string) =>
  text.replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, (character) => "^" + String.fromCharCode(character.charCodeAt(0) ^ 64));

type State = { started: boolean; marked: boolean; kind: string; gap: boolean; fence: boolean; orphans: string[] };

const inline = (tokens: Token[]): string =>
  tokens
    .map((token) => {
      const inner = () => inline((token as { tokens?: Token[] }).tokens ?? []);
      if (token.type === "strong") return look.bold(inner());
      if (token.type === "em") return look.italic(inner());
      if (token.type === "codespan") return look.code(token.text);
      if (token.type === "link") return look.link(inner()) + (token.text === token.href ? "" : look.dim(` (${token.href})`));
      if (token.type === "del") return inner();
      if (token.type === "br") return " ";
      return "text" in token ? (token.text as string) : token.raw;
    })
    .join("");

const leaves = (tokens: Token[], after: string): { text: string; after: string }[] =>
  tokens.flatMap((token, index) => {
    const following = tokens[index + 1]?.raw ?? after;
    if (token.type === "text") return [{ text: token.text, after: following }];
    return "tokens" in token ? leaves(token.tokens as Token[], following) : [];
  });

const openers = (tokens: Token[], carried: boolean) =>
  leaves(tokens, "").flatMap(({ text, after }) =>
    [...text.matchAll(/\*+|`+/g)].flatMap(({ 0: run, index }) => {
      const next = text.slice(index + run.length) + after;
      const before = text[index - 1] ?? "";
      if (run[0] === "`" || (carried && !before && /^[*`⸺]/.test(next))) return [run];
      if (run === "*" && /^[A-Za-z0-9]{2}$/.test(before + next.slice(0, 1))) return [];
      if (/^[\p{Ps}\p{Pi}"'`]*[\p{L}\p{N}]/u.test(next)) return [run];
      return run.length > 1 && /^[^\s\p{Pe}\p{Pf}"'`/*]/u.test(next) && /^[\s\p{Ps}\p{Pi}"']?$/u.test(before) ? [run] : [];
    }),
  );

const markers = (shown: string) => shown.split(/[*`]/).length;

const kept = (shown: string, line: string, closing: boolean) => {
  let at = 0;
  const visible = [...shown.replace(/\x1b\[[\d;]*m/g, "").replace(/ \((?:https?:\/\/|mailto:)[^\s)]*\)|\s/g, "")];
  return (closing || visible.length > 0) && visible.every((character) => (at = line.indexOf(character, at) + 1) > 0);
};

const count = (text: string, mark: string) => text.split(mark).length - 1;

const styled = (text: string, orphans: string[]) => {
  const line = text.replace(/\s/g, "");
  for (const carried of orphans.length ? [orphans, []] : [[]]) {
    const out = attempt(text, carried);
    const closing = /^[*`]+$/.test(line) && [..."*`"].every((mark) => count(carried.join(""), mark) >= count(line, mark));
    if (kept(out.text, line, closing)) return out;
  }
  return { text: inline(Lexer.lexInline(text.trim())), closed: [] };
};

const attempt = (text: string, orphans: string[]) => {
  let joins = orphans.length ? 1 : 0;
  let source = [orphans.join(""), text.trim()].filter(Boolean).join("⸺");
  const tokens = Lexer.lexInline(source);
  let shown = inline(tokens);
  const found = openers(tokens, orphans.length > 0);
  const code = found.findIndex((run) => run[0] === "`") + 1 || found.length;
  const tries = found.slice(Math.max(0, code - 3), code).reverse();
  const close = (run: string) => (run[0] === "`" ? "\x01" : "") + run;
  const whole = inline(Lexer.lexInline(source + tries.map(close).join("")));
  const closed =
    markers(whole) === markers(shown) - tries.join("").length
      ? ((shown = whole), tries)
      : tries.filter((run) => {
          const tried = source + close(run);
          const result = inline(Lexer.lexInline(tried));
          if (markers(result) >= markers(shown)) return false;
          [source, shown] = [tried, result];
          return true;
        });
  return { text: shown.replace(/\x01|⸺/g, (mark) => (mark === "\x01" || joins-- > 0 ? "" : mark)), closed: closed.reverse() };
};

const render = (source: string, state: State, width: number) => {
  const line = escapeControls(source.replace(/\r$/, ""));
  const next = { ...state };
  const rows: string[] = [];
  let kind = state.kind;
  const body = (lead: string, hang: string, parts: string[]) => parts.forEach((part, index) => rows.push((index ? hang : lead) + part));
  if (/^\s*```/.test(line)) [next.fence, next.orphans] = [!state.fence, []];
  else if (state.fence) {
    kind = "fence";
    const indent = /^\s*/.exec(line)![0];
    const parts = wrapWords(line.slice(indent.length), Math.max(1, width - 4 - indent.length));
    body("  " + look.gutter, "  " + look.gutter, parts.length ? [indent + parts[0], ...parts.slice(1)] : [indent]);
  } else if (!line.trim()) [next.gap, next.orphans] = [state.started, []];
  else {
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    next.orphans = [];
    if (heading) {
      kind = "heading";
      const out = styled(heading[1]!, []);
      body("  ", "  ", wrapWords(look.heading(out.text), Math.max(1, width - 2)));
    } else if (item) {
      kind = "list";
      const depth = Math.floor(item[1]!.length / 2);
      const bullet = /\d/.test(item[2]!) ? item[2]!.replace(/\)$/, ".") + " " : (depth ? look.nested : look.bullet);
      const lead = "  " + "  ".repeat(depth) + bullet;
      const out = styled(item[3]!, []);
      next.orphans = out.closed;
      body(lead, " ".repeat(lead.length), wrapWords(out.text, Math.max(1, width - lead.length)));
    } else {
      kind = "paragraph";
      const out = styled(line, state.orphans);
      next.orphans = out.closed;
      body("  ", "  ", wrapWords(out.text, Math.max(1, width - 2)));
    }
  }
  return place(rows, kind, state, next);
};

const place = (rows: string[], kind: string, state: State, next: State) => {
  if (rows.length) {
    if (state.started && (state.gap || kind !== state.kind)) rows.unshift("");
    if (!state.marked) {
      const first = rows.findIndex((row) => row !== "");
      rows[first] = look.assistant + rows[first]!.slice(2);
      next.marked = true;
    }
    next.started = true;
    next.kind = kind;
    next.gap = false;
  }
  return { rows, next };
};

const isPipe = (line: string) => /^\s*\|/.test(line);
const isDelimiter = (line: string) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line) && line.includes("-");

const layoutTable = (sources: string[], width: number) => {
  if (sources.length < 2 || !isDelimiter(sources[1]!)) return undefined;
  const token = new Lexer().lex(sources.map((line) => escapeControls(line.replace(/\r$/, ""))).join("\n"))[0];
  if (token?.type !== "table") return undefined;
  const { header, rows: body } = token as unknown as { header: { tokens: Token[] }[]; rows: { tokens: Token[] }[][] };
  const columns = header.length;
  const grid = [header.map((cell) => look.bold(inline(cell.tokens))), ...body.map((row) => Array.from({ length: columns }, (_, c) => (row[c] ? inline(row[c]!.tokens) : "")))];
  const words = (c: number) => grid.flatMap((row) => row[c]!.split(" ").map((word) => stringWidth(word)));
  const floor = Array.from({ length: columns }, (_, c) => Math.max(1, ...words(c)));
  const sizes = Array.from({ length: columns }, (_, c) => Math.max(1, ...grid.map((row) => stringWidth(row[c]!))));
  const room = width - 2 - 3 * columns - 1;
  while (sizes.reduce((a, b) => a + b, 0) > room) {
    const shrinkable = sizes.map((size, c) => ({ size, c })).filter(({ size, c }) => size > floor[c]!);
    const pool = shrinkable.length ? shrinkable : sizes.map((size, c) => ({ size, c })).filter(({ size }) => size > 1);
    if (!pool.length) break;
    sizes[pool.reduce((best, item) => (item.size > best.size ? item : best)).c]!--;
  }
  const border = look.table.border;
  const edge = (left: string, middle: string, right: string) => "  " + border(left + sizes.map((size) => look.table.line.repeat(size + 2)).join(middle) + right);
  const lines = (cells: string[][], center: boolean) =>
    Array.from({ length: Math.max(...cells.map((cell) => cell.length)) }, (_, k) => {
      const parts = cells.map((cell, c) => {
        const text = cell[k] ?? "";
        const pad = sizes[c]! - stringWidth(text);
        const left = center ? Math.floor(pad / 2) : 0;
        return " ".repeat(left + 1) + text + " ".repeat(pad - left + 1);
      });
      return "  " + border(look.table.bar) + parts.join(border(look.table.bar)) + border(look.table.bar);
    });
  const wrapped = grid.map((row) => row.map((text, c) => (text ? settle(wrapWords(text, sizes[c]!)) : [""])));
  return [
    edge(look.table.tl, look.table.tm, look.table.tr),
    ...lines(wrapped[0]!, true),
    ...wrapped.slice(1).flatMap((row) => [edge(look.table.ml, look.table.mm, look.table.mr), ...lines(row, false)]),
    edge(look.table.bl, look.table.bm, look.table.br),
  ];
};

export function createMarkdown() {
  let state: State = { started: false, marked: false, kind: "", gap: false, fence: false, orphans: [] };
  let rest = "";
  let pending: string | undefined;
  let last = 80;
  let table: string[] = [];
  const thread = (lines: string[], from: State, width: number) => {
    let at = from;
    const rows = lines.flatMap((line) => {
      const out = render(line, at, width);
      at = out.next;
      return out.rows;
    });
    return { rows, at };
  };
  const tableOut = (sources: string[], from: State, width: number) => {
    const laid = layoutTable(sources, width);
    if (!laid) return thread(sources, from, width);
    const out = place(laid, "table", from, { ...from });
    return { rows: out.rows, at: out.next };
  };
  const flush = (width: number) => {
    if (!table.length) return [];
    const out = tableOut(table, state, width);
    state = out.at;
    table = [];
    return out.rows;
  };
  const take = (lines: string[], width: number) =>
    lines.flatMap((line) => {
      if (isPipe(line) && !state.fence) {
        table.push(line);
        return [];
      }
      const rows = flush(width);
      const out = thread([line], state, width);
      state = out.at;
      return [...rows, ...out.rows];
    });
  const live = (width: number) => {
    const piece = pending ?? (rest !== "" ? rest : undefined);
    const sources = [...table, ...(piece !== undefined && isPipe(piece) && !state.fence ? [piece] : [])];
    return sources.length ? tableOut(sources, state, width).rows : piece === undefined ? [] : render(piece, state, width).rows;
  };
  return {
    push(delta: string, width: number) {
      last = width;
      const parts = (rest + delta).split("\n");
      rest = parts.pop()!;
      const lines = pending === undefined ? parts : [pending, ...parts];
      pending = rest === "" && lines.length ? lines.pop() : undefined;
      const commit = take(lines, width);
      const piece = pending ?? (rest !== "" ? rest : undefined);
      if (table.length && piece?.trim() && !isPipe(piece)) commit.push(...flush(width));
      return { commit, live: live(width) };
    },
    end() {
      const lines = [...(pending === undefined ? [] : [pending]), ...(rest === "" ? [] : [rest])];
      pending = undefined;
      rest = "";
      const commit = take(lines, last);
      return { commit: [...commit, ...flush(last)], live: [] as string[] };
    },
  };
}
