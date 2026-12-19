export type Block = { kind: "run" | "tui"; exit: number; text: string };

export function runnableBlocks(readme: string): Block[] {
  const out: Block[] = [];
  let open: { kind: "run" | "tui"; exit: number; lines: string[] } | undefined;
  let plain = false;
  for (const line of readme.split("\n")) {
    if (open) {
      if (line.startsWith("```")) {
        out.push({ kind: open.kind, exit: open.exit, text: open.lines.join("\n") });
        open = undefined;
      } else open.lines.push(line);
      continue;
    }
    if (plain) {
      if (line.startsWith("```")) plain = false;
      continue;
    }
    const tagged = /^```sh (run|tui)(?: exit=(\d+))?\s*$/.exec(line);
    if (tagged) open = { kind: tagged[1] as "run" | "tui", exit: Number(tagged[2] ?? 0), lines: [] };
    else if (line.startsWith("```")) plain = true;
  }
  return out;
}
