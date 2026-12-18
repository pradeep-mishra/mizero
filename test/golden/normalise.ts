export type NormaliseContext = { cwd?: string; pids?: number[] };

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const SECONDS = String.raw`\d+(?:\.\d*[1-9])?`;
const SESSION_ID = /(?<![\w-])\d{8}-\d{6}-[0-9a-f]{4}(?![\w-])/g;
const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const PROMPT_DATE = /^(- Date: )\d{4}-\d{2}-\d{2}$/gm;
const EXIT_LINE = new RegExp(String.raw`(\[exit [^,\]\s]+, )${SECONDS}(?=(?:\.0+)?s\])`, "g");
const TOOL_SECONDS = new RegExp(String.raw`^(\{[^\n]*"type":"tool(?:_end)?"[^\n]*"seconds":)${SECONDS}`, "gm");
const STATUS_NOTE = /(\[mizero\] turn \d+ · context \S+ · in \S+ out \S+ · )(?:\d+m\d+s|\d+s)(?![\w.])/g;
const RETRY_LINE = /^(retry \d+ in )(?:<1|\d+)(s)$/gm;

export function normalise(text: string, context: NormaliseContext = {}): string {
  let out = text
    .replace(SESSION_ID, "<id>")
    .replace(ISO_TIMESTAMP, "<ts>")
    .replace(PROMPT_DATE, "$1<date>")
    .replace(EXIT_LINE, "$1<s>")
    .replace(TOOL_SECONDS, "$1<s>")
    .replace(STATUS_NOTE, "$1<elapsed>")
    .replace(RETRY_LINE, "$1<wait>$2");
  if (context.cwd) out = out.replace(new RegExp(`(?<![\\w.-])${escape(context.cwd)}(?![\\w-]|\\.\\w)`, "g"), "<cwd>");
  for (const pid of context.pids ?? []) out = out.replace(new RegExp(`(?<=\\.)${pid}(?=\\.tmp(?!\\w))`, "g"), "<pid>");
  return out;
}
