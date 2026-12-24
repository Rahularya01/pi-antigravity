import type { Api, Model } from "@earendil-works/pi-ai";
import { antigravityEnv, isRecord } from "../utils/util.js";

/**
 * Pi estimates context as chars / 3.5 and an image as 4,800 chars.
 * Mirrors @earendil-works/pi-ai's estimator so the guard tracks Pi's threshold.
 */
const CHARS_PER_TOKEN = 3.5;
const ESTIMATED_IMAGE_CHARS = 4_800;
const DEFAULT_CONTEXT_WINDOW_RATIO = 0.8;

/**
 * Token threshold for compacting Pi's Antigravity transcript.
 *
 * Antigravity keeps the model conversation inside its persistent ACP session,
 * so the provider's usage reflects the ACP session rather than the full Pi
 * transcript. Pi's own threshold compaction can therefore go unused while the
 * transcript grows without bound. Defaults to 80% of the active model's context
 * window; `ANTIGRAVITY_CONTEXT_GUARD_TOKENS=0` disables the guard.
 */
export function getContextGuardLimitTokens(model: Pick<Model<Api>, "contextWindow">): number {
  const raw = antigravityEnv("CONTEXT_GUARD_TOKENS");
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      if (parsed === 0) return 0;
      return Math.floor(parsed);
    }
  }
  if (!Number.isFinite(model.contextWindow) || model.contextWindow <= 0) return 0;
  return Math.floor(model.contextWindow * DEFAULT_CONTEXT_WINDOW_RATIO);
}

function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      chars += block.text.length;
    } else if (block.type === "image") {
      chars += ESTIMATED_IMAGE_CHARS;
    }
  }
  return chars;
}

function assistantContentChars(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      chars += block.text.length;
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      chars += block.thinking.length;
    } else if (block.type === "toolCall") {
      if (typeof block.name === "string") chars += block.name.length;
      try {
        chars += JSON.stringify(block.arguments ?? {}).length;
      } catch {
        // Ignore unserializable tool arguments, matching Pi's safe fallback.
      }
    }
  }
  return chars;
}

function entryChars(entry: unknown): number {
  if (!isRecord(entry)) return 0;
  if (entry.type === "message" && isRecord(entry.message)) {
    const message = entry.message;
    if (message.role === "assistant") return assistantContentChars(message.content);
    return contentChars(message.content);
  }
  if (entry.type === "custom_message") return contentChars(entry.content);
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    return typeof entry.summary === "string" ? entry.summary.length : 0;
  }
  return 0;
}

/** Estimate the token size of Pi's active context entries using Pi's heuristic. */
export function estimatePiContextTokens(entries: readonly unknown[]): number {
  let chars = 0;
  for (const entry of entries) {
    chars += entryChars(entry);
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** True when the active transcript reaches the configured token threshold. */
export function exceedsContextGuardLimit(
  entries: readonly unknown[],
  limitTokens: number,
): boolean {
  if (limitTokens <= 0) return false;
  const limitChars = limitTokens * CHARS_PER_TOKEN;
  let chars = 0;
  for (const entry of entries) {
    chars += entryChars(entry);
    if (chars >= limitChars) return true;
  }
  return false;
}
