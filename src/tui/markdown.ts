import pc from "picocolors";

export const escapeControls = (text: string) =>
  text.replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, (character) => "^" + String.fromCharCode(character.charCodeAt(0) ^ 64));

export function createMarkdown() {
  let fence = false;
  return (raw: string) => {
    const text = escapeControls(raw);
    const edge = /^\s*```/.test(text);
    if (edge) fence = !fence;
    if (edge || fence) return pc.dim("│ " + text);
    const heading = text.match(/^#{1,6} (.*)/);
    if (heading) return pc.bold(heading[1]!);
    return text.replace(/`([^`]+)`/g, (_, code) => pc.cyan(code));
  };
}
