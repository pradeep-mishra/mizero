import { existsSync, readFileSync, writeFileSync } from "node:fs";

export function spendOf(text: string) {
  let usd = 0;
  for (const line of text.split("\n")) {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r?.type !== "usage") continue;
    const cached = r.cachedInput ?? 0;
    usd += ((r.input - cached) * 4 + cached * 0.2 + r.output * 20) / 1e6;
  }
  return usd;
}

export function readTotal(file: string): number {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).total : 0;
}

export function charge(file: string, usd: number) {
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`budget: bad charge ${usd}`);
  const total = readTotal(file) + usd;
  writeFileSync(file, JSON.stringify({ total }));
  if (total > 20) throw new Error(`budget: total $${total} above $20`);
}

export const canStart = (total: number) => total < 15;
