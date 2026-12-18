import { normalise, type NormaliseContext } from "./normalise";

export type Comparison = { equal: true } | { equal: false; path: string; expected: unknown; actual: unknown; message: string };

const describe = (value: unknown) => (typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(value));

function firstTextDifference(a: string, b: string) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const lineStart = (text: string) => text.lastIndexOf("\n", i - 1) + 1;
  const lineOf = (text: string) => text.slice(lineStart(text)).split("\n")[0]!;
  return { offset: i, expectedLine: lineOf(a), actualLine: lineOf(b) };
}

function walk(a: unknown, b: unknown, path: string, contexts: [NormaliseContext, NormaliseContext]): Comparison {
  const differ = (message: string): Comparison => ({ equal: false, path, expected: a, actual: b, message: `${path || "<root>"}: ${message}` });
  if (typeof a === "string" && typeof b === "string") {
    const left = normalise(a, contexts[0]);
    const right = normalise(b, contexts[1]);
    if (left === right) return { equal: true };
    const at = firstTextDifference(left, right);
    return differ(`differs at offset ${at.offset}: expected line ${JSON.stringify(at.expectedLine)}, actual line ${JSON.stringify(at.actualLine)}`);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return differ(`expected ${describe(a)}, actual ${describe(b)}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const inner = walk(a[i], b[i], `${path}[${i}]`, contexts);
      if (!inner.equal) return inner;
    }
    return a.length === b.length ? { equal: true } : differ(`length ${a.length} against ${b.length}`);
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const left = Object.keys(a);
    const right = Object.keys(b);
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      if (left[i] !== right[i]) return { equal: false, path: path ? `${path}.${left[i]}` : left[i]!, expected: left, actual: right, message: `${path || "<root>"}: keys ${describe(left)} against ${describe(right)}` };
      const inner = walk((a as Record<string, unknown>)[left[i]!], (b as Record<string, unknown>)[left[i]!], path ? `${path}.${left[i]}` : left[i]!, contexts);
      if (!inner.equal) return inner;
    }
    return left.length === right.length ? { equal: true } : differ(`keys ${describe(left)} against ${describe(right)}`);
  }
  return Object.is(a, b) ? { equal: true } : differ(`expected ${describe(a)}, actual ${describe(b)}`);
}

export const compare = (expected: unknown, actual: unknown, expectedContext: NormaliseContext = {}, actualContext: NormaliseContext = expectedContext): Comparison =>
  walk(expected, actual, "", [expectedContext, actualContext]);
