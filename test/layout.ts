const rule = (l: string) => /^─+$/.test(l);
const extra = (l: string) => /^ {2}[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] |^run this command\?|^enter or n/u.test(l);

export const stripTop = (lines: string[]) => {
  const end = lines.length - 2;
  for (let i = end - 1; i >= 0; i--) if (rule(lines[i]!)) return i;
  return -1;
};

export const parts = (lines: string[]) => {
  const top = stripTop(lines);
  let live = top;
  while (live > 0 && extra(lines[live - 1]!)) live--;
  let end = live;
  while (end > 0 && lines[end - 1] === "") end--;
  return { content: lines.slice(0, end), gap: lines.slice(end, live), live: lines.slice(live, top), strip: lines.slice(top) };
};

export const gapless = (lines: string[]) => {
  const p = parts(lines);
  return [...p.content, ...p.live, ...p.strip];
};
