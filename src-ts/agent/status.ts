export const formatTokens = (count: number) => (count < 1000 ? `${count}` : `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`);

export function statusLine(options: { turn: number; context: number; window: number; input: number; output: number; ms: number }) {
  const seconds = Math.floor(options.ms / 1000);
  const time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
  return `[mizero] turn ${options.turn} · context ${formatTokens(options.context)}/${formatTokens(options.window)} · in ${formatTokens(options.input)} out ${formatTokens(options.output)} · ${time}`;
}
