export const k = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`);

export function statusLine(o: { turn: number; context: number; window: number; input: number; output: number; ms: number }) {
  const s = Math.floor(o.ms / 1000);
  const time = s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
  return `[mizero] turn ${o.turn} · context ${k(o.context)}/${k(o.window)} · in ${k(o.input)} out ${k(o.output)} · ${time}`;
}
