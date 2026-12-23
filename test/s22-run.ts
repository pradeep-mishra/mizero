import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness } from "./harness";
import type { Step } from "./fake-server";
import { drive } from "./pty";

export const ESC = "\x1b";
export const END = "zzend";
export const light = `${ESC}]11;rgb:ffff/ffff/ffff\x07`;
export const dark = `${ESC}]11;rgb:0000/0000/0000\x07`;
export const span = (code: string, text: string) => `${ESC}[${code}m${text}${ESC}[39m`;
export const grey = (text: string) => span("90", text);
export const green = (text: string) => span("32", text);
export const yellow = (text: string) => span("33", text);
export const magenta = (text: string) => span("35", text);
export const cyan = (text: string) => span("36", text);
export const red = (text: string) => span("31", text);
export const blue = (text: string, background: "light" | "dark" = "light") => span(background === "light" ? "38;5;63" : "38;5;111", text);

const frameBytes = (text: string) => Buffer.byteLength(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);

export const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export const cutInto = (text: string, cuts: number[]) => {
  const points = [...text];
  const bounds = [0, ...[...new Set(cuts)].sort((a, b) => a - b), points.length];
  return bounds.slice(0, -1).map((at, i) => points.slice(at, bounds[i + 1]).join(""));
};

const replyStep = (text: string, cuts: number[] | undefined, gapMs: number): Step => {
  if (!cuts) return { text };
  const pieces = cutInto(text, cuts);
  return { text: pieces, split: pieces.slice(0, -1).map((_, i) => pieces.slice(0, i + 1).reduce((sum, piece) => sum + frameBytes(piece), 0)), gapMs };
};

type Options = { cols: number; rows: number; background?: "light" | "dark"; cuts?: number[]; gapMs?: number; steps?: (go: number) => object[]; timeoutMs?: number };

export async function runReply(name: string, text: string, options: Options) {
  const reply = `${text}\n\n${END}\n`;
  const h = await createHarness([replyStep(reply, options.cuts, options.gapMs ?? 20)]);
  const answer = options.background === "dark" ? dark : light;
  const steps = options.steps
    ? options.steps(0)
    : [{ until: "\u276f ", after: 300 }, { after: 300, send: answer }, { after: 120, send: "go" }, { after: 120, send: "\r" }, { until: END, after: 900 }, { after: 300, send: "/exit" }, { after: 300, send: "\r" }];
  try {
    const r = await drive(h, { bin: "env", args: ["TERM=xterm-256color", process.env.MIZERO_BIN!], cols: options.cols, rows: options.rows, steps: steps as never, timeoutMs: options.timeoutMs ?? 60000 });
    return { name, r, out: r.stdout, h, cols: options.cols, rows: options.rows };
  } catch (error) {
    await h.cleanup();
    throw error;
  }
}

export function evidenceDirFor(task: string, ...parts: string[]) {
  const dir = join(".ril", "evidence", "S22", process.env.EVIDENCE_VERSION ?? "local", task, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export const evidenceDir = (...parts: string[]) => evidenceDirFor("t4", ...parts);

export function saveRows(dir: string, name: string, rows: string[]) {
  writeFileSync(join(dir, `${name.replace(/[^\w]+/g, "-")}.txt`), rows.join("\n") + "\n");
}

export const sgrTokens = (bytes: string) => [...bytes.matchAll(/\x1b\[([\d;]*)m/g)].map((m) => m[1]!);

const FOREGROUND = new Set(["31", "32", "33", "35", "36", "90", "38;5;63", "38;5;111"]);

export function segmentsOf(bytes: string) {
  return bytes.split(/[\r\n]/);
}

export function openColourAtEnd(segment: string) {
  let open = false;
  for (const [, params] of segment.matchAll(/\x1b\[([\d;]*)m/g)) {
    if (FOREGROUND.has(params!)) open = true;
    else if (params === "39") open = false;
  }
  return open;
}

export function colourBeforeGutter(segment: string) {
  const at = segment.indexOf(`${ESC}[2m\u2502 `);
  if (at < 0) return false;
  return [...segment.slice(0, at).matchAll(/\x1b\[([\d;]*)m/g)].some((m) => FOREGROUND.has(m[1]!));
}

export const hasForeground = (style: string) => style.split(",").some((code) => FOREGROUND.has(code));

export function strippedOfSgr(bytes: string) {
  return bytes.replace(/\x1b\[[\d;]*m/g, "");
}

export function bodyBetweenPromptAndStrip(rows: string[]) {
  const go = rows.findIndex((row) => row.includes("\u276f go"));
  const strip = rows.findIndex((row, i) => i > go && /^(?:\{[^}]*\})?\u2500+(?:\{\})?$/.test(row));
  return rows.slice(go + 2, strip < 0 ? undefined : strip);
}
