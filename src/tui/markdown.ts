import { Lexer, type Token } from "marked";
import { look, wrap, wrapWords } from "./renderer";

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

const close = (text: string, orphans: string[]) => {
  let line = text;
  for (const marker of orphans) {
    const start = line.trimStart();
    if (start.startsWith(marker) && /^[\s.,;:!?)]|^$/.test(start.slice(marker.length))) line = start.slice(marker.length).trimStart();
  }
  const outside = line.replace(/`[^`]*`/g, "");
  const closed: string[] = [];
  if ((line.match(/`/g) ?? []).length % 2) closed.push("`");
  if ((outside.match(/\*\*/g) ?? []).length % 2) closed.push("**");
  if ((outside.replace(/\*\*/g, "").match(/(?<! )\*(?! )/g) ?? []).length % 2) closed.push("*");
  return { text: closed.length ? line.trimEnd() + closed.join("") : line, closed };
};

const styled = (text: string, orphans: string[]) => {
  const { text: closedText, closed } = close(text, orphans);
  return { text: inline(Lexer.lexInline(closedText)), closed };
};

const render = (source: string, state: State, width: number) => {
  const line = escapeControls(source.replace(/\r$/, ""));
  const next = { ...state };
  const rows: string[] = [];
  let kind = state.kind;
  const body = (lead: string, hang: string, parts: string[]) => parts.forEach((part, index) => rows.push((index ? hang : lead) + part));
  if (/^\s*```/.test(line)) next.fence = !state.fence;
  else if (state.fence) {
    kind = "fence";
    const parts = wrap(line, Math.max(1, width - 4));
    body("  " + look.gutter, "  " + look.gutter, parts);
  } else if (!line.trim()) next.gap = state.started;
  else {
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    next.orphans = [];
    if (heading) {
      kind = "heading";
      const out = styled(heading[1]!, state.orphans);
      next.orphans = out.closed;
      body("  ", "  ", wrapWords(look.heading(out.text), Math.max(1, width - 2)));
    } else if (item) {
      kind = "list";
      const depth = Math.floor(item[1]!.length / 2);
      const bullet = /\d/.test(item[2]!) ? item[2]!.replace(/\)$/, ".") + " " : (depth ? look.nested : look.bullet);
      const lead = "  " + "  ".repeat(depth) + bullet;
      const out = styled(item[3]!, state.orphans);
      next.orphans = out.closed;
      body(lead, " ".repeat(lead.length), wrapWords(out.text, Math.max(1, width - lead.length)));
    } else {
      kind = "paragraph";
      const out = styled(line, state.orphans);
      next.orphans = out.closed;
      body("  ", "  ", wrapWords(out.text, Math.max(1, width - 2)));
    }
  }
  if (rows.length) {
    if (state.started && (state.gap || kind !== state.kind)) rows.unshift("");
    if (!state.marked && kind !== "fence") {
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

export function createMarkdown() {
  let state: State = { started: false, marked: false, kind: "", gap: false, fence: false, orphans: [] };
  let rest = "";
  let pending: string | undefined;
  let last = 80;
  const take = (lines: string[], width: number) =>
    lines.flatMap((line) => {
      const out = render(line, state, width);
      state = out.next;
      return out.rows;
    });
  const live = (width: number) => {
    const text = pending ?? (rest !== "" ? rest : undefined);
    return text === undefined ? [] : render(text, state, width).rows;
  };
  return {
    push(delta: string, width: number) {
      last = width;
      const parts = (rest + delta).split("\n");
      rest = parts.pop()!;
      const lines = pending === undefined ? parts : [pending, ...parts];
      pending = rest === "" && lines.length ? lines.pop() : undefined;
      const commit = take(lines, width);
      return { commit, live: live(width) };
    },
    end() {
      const lines = [...(pending === undefined ? [] : [pending]), ...(rest === "" ? [] : [rest])];
      pending = undefined;
      rest = "";
      return { commit: take(lines, last), live: [] as string[] };
    },
  };
}
