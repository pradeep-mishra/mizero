import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export type Step = {
  text?: string | string[];
  reasoning?: string;
  toolCalls?: { id: string; name: string; arguments: string }[];
  usage?: object;
  finishReason?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  split?: number[];
  delayMs?: number;
  close?: boolean;
  noDone?: boolean;
  gapMs?: number;
};

type Msg = { role?: string; tool_call_id?: string; tool_calls?: ({ id: string } | null)[] };

const roles = new Set(["system", "user", "assistant", "tool"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function broken(body: string): boolean {
  let messages: (Msg | null)[];
  try {
    messages = JSON.parse(body).messages;
  } catch {
    return true;
  }
  if (!Array.isArray(messages)) return true;
  let pending = new Set<string>();
  for (const m of messages) {
    if (!m?.role || !roles.has(m.role)) return true;
    if (m.role === "tool") {
      if (!pending.delete(m.tool_call_id ?? "")) return true;
      continue;
    }
    if (pending.size) return true;
    if (m.role === "assistant" && m.tool_calls?.length) {
      const ids = m.tool_calls.map((c) => c?.id);
      if (ids.some((i) => typeof i !== "string")) return true;
      pending = new Set(ids as string[]);
      if (pending.size !== ids.length) return true;
    }
  }
  return pending.size > 0;
}

function payload(s: Step): string {
  const frame = (choice: object) => `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
  let out = "";
  if (s.reasoning) out += frame({ index: 0, delta: { reasoning: s.reasoning } });
  for (const t of [s.text ?? []].flat()) if (t) out += frame({ index: 0, delta: { content: t } });
  for (const [index, c] of (s.toolCalls ?? []).entries()) {
    const head = { index, id: c.id, type: "function", function: { name: c.name, arguments: "" } };
    out += frame({ index: 0, delta: { tool_calls: [head] } });
    const half = Math.ceil(c.arguments.length / 2);
    for (const part of [c.arguments.slice(0, half), c.arguments.slice(half)])
      if (part) out += frame({ index: 0, delta: { tool_calls: [{ index, function: { arguments: part } }] } });
  }
  out += frame({ index: 0, delta: {}, finish_reason: s.finishReason ?? (s.toolCalls?.length ? "tool_calls" : "stop") });
  if (s.usage) out += `data: ${JSON.stringify({ choices: [], usage: s.usage })}\n\n`;
  if (!s.noDone) out += "data: [DONE]\n\n";
  return out;
}

export async function startFakeServer(script: Step[]) {
  const requests: { time: number; body: string; status: number; invariant: boolean; extra: boolean; method: string; path: string; headers: Record<string, string | string[] | undefined> }[] = [];
  const queue = [...script];
  let base = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const entry = { time: Date.now(), body, status: 200, invariant: false, extra: false, method: req.method ?? "", path: req.url ?? "", headers: req.headers };
      requests.push(entry);
      if (req.method !== "POST" || req.url !== base + "/chat/completions") {
        entry.status = 404;
        res.writeHead(404);
        res.end();
        return;
      }
      if (broken(body)) {
        entry.status = 400;
        entry.invariant = true;
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"error":"invariant: tool message and tool_calls are not paired"}');
        return;
      }
      entry.extra = queue.length === 0;
      const step = queue.shift() ?? {};
      if (step.delayMs) await sleep(step.delayMs);
      if (step.status || step.body !== undefined) {
        entry.status = step.status ?? 200;
        res.writeHead(entry.status, step.headers);
        res.end(step.body ?? "");
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", ...step.headers });
      const data = Buffer.from(payload(step));
      const cuts = step.split?.length ? step.split : (step.close ? [Math.floor(data.length / 2)] : []);
      const bounds = [0, ...cuts, data.length];
      for (let i = 0; i < bounds.length - 1; i++) {
        if (step.close) {
          res.flushHeaders();
          res.write(data.subarray(bounds[i], bounds[i + 1]), () => res.socket?.destroy());
          return;
        }
        res.write(data.subarray(bounds[i], bounds[i + 1]));
        if (i < bounds.length - 2) await sleep(step.gapMs ?? 10);
      }
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = "/v1";
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + base;
  return {
    url,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}
