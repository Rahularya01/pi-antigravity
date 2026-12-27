import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ThinkingEffort, ToolChoice } from "./enums.ts";

// Model Types

/**
 * Hosts that schedule side turns (forks of the session's model) read this to know
 * whether such a turn may reuse the conversation's prompt cache. Oh My Pi adds it
 * to its model catalog; upstream Pi has no such field and ignores it.
 */
export type SideTurnCacheCapability = {
  sideTurnCache?: "always" | "turn-end" | "never";
};

export type AntigravityModelConfig = Extract<ProviderModelConfig, { maxTokens: number }> &
  SideTurnCacheCapability;

export type AntigravityRouting = {
  off?: string;
  routing?: Partial<Record<ThinkingEffort, string>>;
  defaultRequestId?: string;
};

// Stream & API Types
export const ANTIGRAVITY_API = "antigravity-api" as const;

export type AntigravityStreamOptions = Omit<SimpleStreamOptions, "toolChoice" | "reasoning"> & {
  toolChoice?: ToolChoice;
  reasoning?: ThinkingEffort;
};

// Raw model catalog entry shape used by model grouping.
export type ModelInfoRaw = {
  maxTokens?: unknown;
  maxOutputTokens?: unknown;
  isInternal?: unknown;
  displayName?: unknown;
  label?: unknown;
  modelName?: unknown;
  model?: unknown;
  modelProvider?: unknown;
  apiProvider?: unknown;
  supportsThinking?: unknown;
  supportsImages?: unknown;
  recommended?: unknown;
  disabled?: unknown;
  quotaInfo?: {
    remainingFraction?: unknown;
    resetTime?: unknown;
  };
};
