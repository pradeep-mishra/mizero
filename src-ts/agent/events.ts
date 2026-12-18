export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_start"; id: string; description: string; command: string }
  | { type: "tool_end"; id: string; output: string; exit: number | string | null; seconds: number; killed: boolean }
  | { type: "status"; line: string }
  | { type: "retry"; kind: string; attempt: number; waitMs: number; status?: number }
  | { type: "notice"; text: string }
  | { type: "error"; kind: string; message: string }
  | { type: "done"; reply: string };
