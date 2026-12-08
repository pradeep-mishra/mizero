import pc from "picocolors";

export const visible = (text: string) =>
  text.replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, (c) => "^" + String.fromCharCode(c.charCodeAt(0) ^ 64));

export function createMarkdown() {
  let fence = false;
  return (raw: string) => {
    const text = visible(raw);
    const edge = /^\s*```/.test(text);
    if (edge) fence = !fence;
    if (edge || fence) return pc.dim("│ " + text);
    const h = text.match(/^#{1,6} (.*)/);
    if (h) return pc.bold(h[1]!);
    return text.replace(/`([^`]+)`/g, (_, c) => pc.cyan(c));
  };
}
