export const ThinkingEffort = {
  Off: "off",
  Minimal: "minimal",
  Low: "low",
  Medium: "medium",
  High: "high",
  Xhigh: "xhigh",
} as const;
export type ThinkingEffort = (typeof ThinkingEffort)[keyof typeof ThinkingEffort];

export const ToolChoice = {
  Auto: "auto",
  None: "none",
  Any: "any",
  Required: "required",
} as const;
export type ToolChoice = (typeof ToolChoice)[keyof typeof ToolChoice];

export const StopReason = {
  Stop: "stop",
  Length: "length",
  ToolUse: "toolUse",
  Error: "error",
} as const;
export type StopReason = (typeof StopReason)[keyof typeof StopReason];
