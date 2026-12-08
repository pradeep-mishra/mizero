import { existsSync, readFileSync, writeFileSync } from "node:fs";

export function spendOf(text: string) {
  let usd = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const r = JSON.parse(line);
    if (r.type !== "usage") continue;
    const cached = r.cachedInput ?? 0;
    usd += ((r.input - cached) * 4 + cached * 0.2 + r.output * 20) / 1e6;
  }
  return usd;
}

export function readTotal(file: string): number {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).total : 0;
}

export function charge(file: string, usd: number) {
  const total = readTotal(file) + usd;
  if (total > 20) throw new Error(`budget: total $${total} above $20`);
  writeFileSync(file, JSON.stringify({ total }));
}

export const canStart = (total: number) => total < 15;
