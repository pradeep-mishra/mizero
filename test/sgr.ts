const base256 = 38000;

export const tokens = (params: string) => {
  const parts = (params || "0").split(";").map(Number);
  const out: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === 38 && parts[i + 1] === 5) {
      out.push(base256 + parts[i + 2]!);
      i += 2;
    } else out.push(parts[i]!);
  }
  return out;
};

export const isForeground = (c: number) => (c >= 30 && c <= 37) || (c >= 90 && c <= 97) || (c >= base256 && c < base256 + 256);

export const name = (c: number) => (c >= base256 ? `38;5;${c - base256}` : String(c));

export const label = (on: Iterable<number>) => [...on].sort((a, b) => a - b).map(name).join(",");
