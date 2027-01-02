import {
  calculateCost,
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  type Message,
  type Model,
  type TextContent,
  type ThinkingContent,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import * as piAi from "@earendil-works/pi-ai";
import {
  runWithDiagnostics,
  setLastEndpoint,
  setLastError,
  setLastLatencyMs,
  setLastResolvedRuntimeModel,
  setLastStatus,
} from "../diagnostics/diagnostics.ts";
import { updateObservedModelContextWindow } from "../models/models.ts";
import { StopReason } from "../types/enums.ts";
import type { AntigravityStreamOptions } from "../types/types.ts";
import { redactSecrets } from "../utils/security.ts";
import { cleanText } from "../utils/text.ts";
import { antigravityEnv, isRecord, sanitizeText } from "../utils/util.ts";
import {
  buildTurnCheckpoints,
  decidePiSessionSync,
  type AcpTurnCheckpoint,
} from "./checkpoints.ts";
import {
  filterPiToolsForAcpBridge,
  mcpToolPrefix,
  type IncomingPiToolCall,
  type McpToolCallResult,
} from "./mcp-bridge.ts";
import { AcpTurnMetrics, explainAcpError } from "./metrics.ts";
import type { AcpPromptBlock, AcpPromptUsage, AcpSessionUpdate } from "./protocol.ts";
import { buildPiRulesSystemPromptAppend } from "./rules.ts";
import {
  isAgySpillFileRead,
  isInternalPiMcpToolCall,
  type AcpSessionManager,
  type ActiveAcpTurnController,
  type ActiveAcpTurnSink,
  type HeadlessDeniedNativeTool,
} from "./session.ts";
import { resolveAcpToolParkMs } from "./transport.ts";

const MAX_HANDOFF_CHARS = 48_000;
const MAX_HANDOFF_MSG_CHARS = 24_000;
const DEFAULT_ACP_IDLE_TIMEOUT_MS = 300_000;
const MIN_ACP_IDLE_TIMEOUT_MS = 10;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_HEADLESS_NATIVE_TOOL_RECOVERIES = 2;
const STEER_ACK_TIMEOUT_MS = 10_000;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_PROMPT_ATTACHMENT_BYTES = 30 * 1024 * 1024;

const NATIVE_TO_PI_TOOL_CANDIDATES: Record<string, readonly string[]> = {
  read_file: ["read"],
  view_file: ["read"],
  edit_file: ["edit", "write"],
  replace_file_content: ["edit", "write"],
  multi_replace_file_content: ["edit", "write"],
  write_file: ["write", "edit"],
  write_to_file: ["write", "edit"],
  run_command: ["bash", "powershell"],
  execute_command: ["bash", "powershell"],
  grep_search: ["grep"],
  find_by_name: ["find"],
  list_dir: ["ls", "find"],
  read_url_content: ["read_url_content"],
};

const NATIVE_KIND_TO_PI_TOOL_CANDIDATES: Record<string, readonly string[]> = {
  read: ["read"],
  edit: ["edit", "write"],
  execute: ["bash", "powershell"],
  search: ["grep", "find"],
};

function getAcpIdleTimeoutMs(): number {
  const raw = antigravityEnv("ACP_IDLE_TIMEOUT_MS");
  if (raw === undefined || raw === "") return DEFAULT_ACP_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_ACP_IDLE_TIMEOUT_MS;
  if (parsed === 0) return 0;
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(MIN_ACP_IDLE_TIMEOUT_MS, Math.floor(parsed)));
}

/**
 * Map a blocked native `agy` tool call to its matching Pi tool name on the
 * loopback MCP bridge, if that Pi tool is enabled in the active session.
 */
export function resolveBridgedPiToolForNativeCall(
  tool: HeadlessDeniedNativeTool,
  bridgedToolNames: ReadonlySet<string>,
): string | undefined {
  const nameKey = tool.name.trim().toLowerCase();
  const byName = NATIVE_TO_PI_TOOL_CANDIDATES[nameKey];
  if (byName) {
    return byName.find((candidate) => bridgedToolNames.has(candidate));
  }
  if (bridgedToolNames.has(nameKey)) {
    return nameKey;
  }
  const kindKey = (tool.kind ?? "").trim().toLowerCase();
  const byKind = NATIVE_KIND_TO_PI_TOOL_CANDIDATES[kindKey];
  if (byKind) {
    return byKind.find((candidate) => bridgedToolNames.has(candidate));
  }
  return undefined;
}

/**
 * Build a compact in-session continuation prompt when `agy acp` ends a headless
 * turn silently (`end_turn` with empty text) after a built-in tool permission
 * request was auto-cancelled. Reusing the same ACP session keeps prompt cache
 * warm while steering the model back onto Pi's MCP tool bridge.
 */
export function buildHeadlessNativeToolRecoveryPrompt(
  denied: readonly HeadlessDeniedNativeTool[],
  bridgedToolNames: readonly string[],
  bridgeServerName = "pi",
): string {
  const bridgedSet = new Set(bridgedToolNames);
  const seen = new Set<string>();
  const mappings: string[] = [];

  for (const item of denied) {
    const key = `${item.name.toLowerCase()}|${(item.kind ?? "").toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const piTool = resolveBridgedPiToolForNativeCall(item, bridgedSet);
    if (piTool) {
      const eagerName = `${mcpToolPrefix(bridgeServerName)}${piTool}`;
      mappings.push(
        `- Built-in \`${item.name}\` -> use \`${eagerName}\` (or \`call_mcp_tool(ServerName="${bridgeServerName}", ToolName="${piTool}")\`)`,
      );
    } else {
      mappings.push(`- Built-in \`${item.name}\` is not allowed in this Pi session`);
    }
  }

  const allowedList = bridgedToolNames.join(", ");
  return [
    "Your built-in Antigravity tool call was blocked because Pi manages tools in this headless session.",
    ...mappings,
    `Continue immediately from your current progress using ONLY the Pi tools on MCP server "${bridgeServerName}" (${allowedList}). Do not call built-in file or shell tools.`,
  ].join("\n");
}

function attemptTotalTokens(usage: AcpPromptUsage): number {
  if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)) {
    return usage.totalTokens;
  }
  return (
    (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.thoughtTokens ?? 0) +
    (usage.cachedReadTokens ?? 0) +
    (usage.cachedWriteTokens ?? 0)
  );
}

function mergeAcpPromptUsage(
  prior: AcpPromptUsage | undefined,
  next: AcpPromptUsage | undefined,
): AcpPromptUsage | undefined {
  if (!prior) return next;
  if (!next) return prior;
  return {
    inputTokens: (prior.inputTokens ?? 0) + (next.inputTokens ?? 0),
    outputTokens: (prior.outputTokens ?? 0) + (next.outputTokens ?? 0),
    thoughtTokens: (prior.thoughtTokens ?? 0) + (next.thoughtTokens ?? 0),
    cachedReadTokens: (prior.cachedReadTokens ?? 0) + (next.cachedReadTokens ?? 0),
    cachedWriteTokens: (prior.cachedWriteTokens ?? 0) + (next.cachedWriteTokens ?? 0),
    totalTokens: attemptTotalTokens(prior) + attemptTotalTokens(next),
  };
}

export function extractPiTools(context: Context): Tool[] {
  const getCurrentTools = (piAi as { getCurrentTools?: (messages: unknown) => Tool[] })
    .getCurrentTools;
  if (typeof getCurrentTools === "function") {
    try {
      const fromTranscript = getCurrentTools(context.messages);
      if (Array.isArray(fromTranscript) && fromTranscript.length > 0) {
        return fromTranscript;
      }
    } catch {
      // Fall back to context.tools
    }
  }
  return Array.isArray(context.tools) ? context.tools : [];
}

function firstMessageFingerprint(messages: readonly Message[]): string | undefined {
  const first = messages[0];
  if (!first) return undefined;
  const text = extractMessageText(first);
  return `${first.role}:${text.length}:${text.slice(0, 120)}:${text.slice(-120)}`;
}

function extractMessageText(message: Message): string {
  if (typeof message.content === "string") return message.content.trim();
  if (!Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function extractMessageImages(
  message: Message,
): Array<{ type: "image"; data: string; mimeType: string }> {
  if (!Array.isArray(message.content)) return [];
  return message.content.flatMap((item) =>
    item.type === "image" && item.data && item.mimeType
      ? [{ type: "image", data: item.data, mimeType: item.mimeType }]
      : [],
  );
}

function userMessageToPromptBlocks(message: Message): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [];
  if (typeof message.content === "string") {
    if (message.content.trim()) {
      blocks.push({ type: "text", text: sanitizeText(message.content) });
    }
    return blocks;
  }
  if (!Array.isArray(message.content)) return blocks;

  for (const item of message.content) {
    if (item.type === "text" && item.text) {
      blocks.push({ type: "text", text: sanitizeText(item.text) });
    } else if (item.type === "image") {
      if (item.data && item.mimeType) {
        blocks.push({ type: "image", data: item.data, mimeType: item.mimeType });
      }
    }
  }
  return blocks;
}

/**
 * Enforce Antigravity's 20 MiB per-attachment and 30 MiB total prompt byte caps.
 * Walks newest-to-oldest so older attachments are dropped first with placeholders
 * instead of failing every subsequent turn.
 */
export function enforcePromptAttachmentLimits(
  blocks: readonly AcpPromptBlock[],
  maxFileBytes = MAX_ATTACHMENT_BYTES,
  maxTotalBytes = MAX_PROMPT_ATTACHMENT_BYTES,
): AcpPromptBlock[] {
  const sized = blocks.map((block): AcpPromptBlock => {
    const data =
      block.type === "image" || block.type === "audio"
        ? block.data
        : block.type === "resource"
          ? block.resource.blob
          : undefined;
    if (data === undefined) return block;
    if (Buffer.byteLength(data, "base64") > maxFileBytes) {
      return {
        type: "text",
        text: "[An attachment was left out: it is larger than Antigravity's 20 MiB limit.]",
      };
    }
    return block;
  });

  let total = 0;
  const keptReversed: AcpPromptBlock[] = [];
  for (let i = sized.length - 1; i >= 0; i--) {
    const block = sized[i];
    const data =
      block.type === "image" || block.type === "audio"
        ? block.data
        : block.type === "resource"
          ? block.resource.blob
          : undefined;
    if (data === undefined) {
      keptReversed.push(block);
      continue;
    }
    const size = Buffer.byteLength(data, "base64");
    if (total + size > maxTotalBytes) {
      keptReversed.push({
        type: "text",
        text: "[An attachment was left out: the prompt is over Antigravity's 30 MiB limit.]",
      });
      continue;
    }
    total += size;
    keptReversed.push(block);
  }
  keptReversed.reverse();
  return keptReversed;
}

/**
 * Guard ordinary user prompts against accidentally triggering Antigravity's
 * built-in slash commands when a message begins with `/` (e.g. a file path).
 */
export function escapeLeadingSlash(
  blocks: readonly AcpPromptBlock[],
  allowSlashCommand = false,
): AcpPromptBlock[] {
  if (allowSlashCommand || blocks.length === 0) return [...blocks];
  const first = blocks[0];
  if (first.type === "text" && first.text.trimStart().startsWith("/")) {
    return [{ type: "text", text: `User message: ${first.text}` }, ...blocks.slice(1)];
  }
  return [...blocks];
}

/**
 * In plan mode Antigravity writes its plan artifact into its own brain folder
 * with `ArtifactMetadata.UserFacing === true`. Extract its text so Pi surfaces
 * it directly in the assistant response stream.
 */
export function extractUserFacingArtifactText(toolObj: {
  rawInput?: unknown;
  args?: unknown;
}): string | undefined {
  const input = isRecord(toolObj.rawInput)
    ? toolObj.rawInput
    : isRecord(toolObj.args)
      ? toolObj.args
      : undefined;
  if (!input) return undefined;
  const meta = isRecord(input.ArtifactMetadata) ? input.ArtifactMetadata : undefined;
  if (meta?.UserFacing !== true || typeof input.Content !== "string") return undefined;
  const content = sanitizeText(input.Content).trim();
  return content || undefined;
}

function buildParkedToolContinuationBlocks(
  toolResults: readonly ToolResultMessage[],
  steeringMessages: readonly Message[],
): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [];
  for (const msg of toolResults) {
    const mcpRes = piToolResultToMcpResult(msg);
    const textParts: string[] = [];
    for (const part of mcpRes.content) {
      if (part.type === "text") {
        textParts.push(part.text);
      } else if (part.type === "image") {
        blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
    blocks.push({
      type: "text",
      text: `<tool-result>\n${JSON.stringify({
        id: msg.toolCallId,
        name: msg.toolName,
        isError: Boolean(msg.isError),
        output: textParts.join("\n"),
      })}\n</tool-result>`,
    });
  }
  blocks.push({
    type: "text",
    text: "Pi finished the tool calls above after your last turn was paused to avoid the 180s MCP timeout. The user did not cancel them. Use their results and continue the task.",
  });
  for (const msg of steeringMessages) {
    blocks.push(...userMessageToPromptBlocks(msg));
  }
  return enforcePromptAttachmentLimits(blocks);
}

function piToolResultToMcpResult(msg: ToolResultMessage): McpToolCallResult {
  const content: McpToolCallResult["content"] = [];
  for (const item of msg.content ?? []) {
    if (item.type === "text") {
      content.push({ type: "text", text: sanitizeText(item.text) });
    } else if (item.type === "image" && item.data && item.mimeType) {
      content.push({ type: "image", data: item.data, mimeType: item.mimeType });
    }
  }
  if (content.length === 0) {
    content.push({ type: "text", text: msg.isError ? "Tool execution failed." : "(no output)" });
  }
  return { content, isError: msg.isError };
}

function collectTrailingTurnContinuation(messages: readonly Message[]): {
  toolResults: ToolResultMessage[];
  steeringMessages: Message[];
} {
  const steeringMessages: Message[] = [];
  const toolResults: ToolResultMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant") break;
    if (msg.role === "user") {
      steeringMessages.unshift(msg);
    } else if (msg.role === "toolResult") {
      toolResults.unshift(msg);
    }
    // Ignore `role === "system"` tool-state declarations inserted mid-turn by Pi.
  }
  return { toolResults, steeringMessages };
}

function formatHandoffEntry(msg: Message): string | undefined {
  const text = extractMessageText(msg);
  if (!text) return undefined;
  const snippet = cleanText(text, MAX_HANDOFF_MSG_CHARS);
  if (!snippet) return undefined;
  const roleLabel = msg.role === "user" ? "User" : "Assistant";
  return `[${roleLabel}]: ${snippet}`;
}

/**
 * Build a compact handoff preamble when a fresh ACP session inherits prior Pi
 * conversation turns (for example, after switching models mid-chat or branching).
 * Pins `prior[0]` first so an older compaction summary is preserved even when
 * recent messages exceed the total handoff budget.
 */
export function buildPriorContextHandoff(
  messages: readonly Message[],
  lastUserIndex: number,
): string | undefined {
  const prior = messages
    .slice(0, lastUserIndex)
    .filter((m) => m.role === "user" || m.role === "assistant");
  if (prior.length === 0) return undefined;

  const pinned = formatHandoffEntry(prior[0]);
  const tail: string[] = [];
  let budget = MAX_HANDOFF_CHARS;
  if (pinned) {
    budget -= pinned.length + 2;
  }

  for (let i = prior.length - 1; i >= 1; i--) {
    const entry = formatHandoffEntry(prior[i]);
    if (!entry) continue;
    if (entry.length + 2 > budget && (pinned !== undefined || tail.length > 0)) break;
    tail.unshift(entry);
    budget -= entry.length + 2;
  }

  const lines = pinned ? [pinned, ...tail] : tail;
  if (lines.length === 0) return undefined;
  return [
    "<pi_conversation_context>",
    "The following prior conversation turns occurred in Pi before this Antigravity ACP session started:",
    ...lines,
    "</pi_conversation_context>",
  ].join("\n\n");
}

function mapStopReason(stopReason: string | undefined): AssistantMessage["stopReason"] {
  switch (stopReason) {
    case "max_tokens":
      return StopReason.Length;
    case "cancelled":
      return "aborted";
    default:
      return StopReason.Stop;
  }
}

function applyAcpUsage(
  output: AssistantMessage,
  model: Model<Api>,
  usage: AcpPromptUsage | undefined,
  contextUsed?: number,
  modelRounds = 1,
): void {
  const used =
    typeof contextUsed === "number" && Number.isFinite(contextUsed) ? Math.round(contextUsed) : 0;
  const hasContextUsed = used > 0;
  if (!usage) {
    if (hasContextUsed) {
      output.usage = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: used,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
    }
    return;
  }
  let input = usage.inputTokens ?? 0;
  let outputTokens = (usage.outputTokens ?? 0) + (usage.thoughtTokens ?? 0);
  let cacheRead = usage.cachedReadTokens ?? 0;
  let cacheWrite = usage.cachedWriteTokens ?? 0;
  const rawPrompt = input + cacheRead + cacheWrite;
  let totalTokens = usage.totalTokens ?? rawPrompt + outputTokens;

  // Price the raw cumulative per-turn bill first so billing totals stay accurate.
  const rawUsage = {
    input,
    output: outputTokens,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, rawUsage);

  // `agy acp` reports cumulative prompt, output, and thought token totals across
  // every internal round in one `session/prompt` turn, while Pi reads the final
  // message's usage (`totalTokens` and `input + cacheRead`) as live context fill.
  // Normalize whenever Pi saw multiple tool rounds OR whenever cumulative prompt
  // tokens exceed the live `usage_update.used` fill (e.g., when `agy` runs
  // built-in tools like `search_web` without yielding a Pi MCP tool round).
  const rounds = Math.max(1, modelRounds);
  const cumulativeExceedsContext = hasContextUsed && (rawPrompt > used || totalTokens > used);
  if (rounds > 1 || cumulativeExceedsContext) {
    const effectiveRounds =
      hasContextUsed && rawPrompt > used ? Math.max(rounds, Math.round(rawPrompt / used)) : rounds;
    outputTokens = Math.round(outputTokens / effectiveRounds);
    if (hasContextUsed) {
      outputTokens = Math.min(outputTokens, Math.floor(used * 0.5));
      const targetPrompt = Math.max(0, used - outputTokens);
      if (rawPrompt > 0) {
        const scale = targetPrompt / rawPrompt;
        input = Math.round(input * scale);
        cacheRead = Math.round(cacheRead * scale);
        cacheWrite = Math.round(cacheWrite * scale);
        const drift = targetPrompt - (input + cacheRead + cacheWrite);
        if (drift !== 0) {
          if (cacheRead > 0 || cacheRead + drift >= 0) {
            cacheRead = Math.max(0, cacheRead + drift);
          } else {
            input = Math.max(0, input + drift);
          }
        }
      } else {
        cacheRead = targetPrompt;
      }
      totalTokens = used;
    } else if (rawPrompt > 0) {
      input = Math.round(input / effectiveRounds);
      cacheRead = Math.round(cacheRead / effectiveRounds);
      cacheWrite = Math.round(cacheWrite / effectiveRounds);
      totalTokens = input + outputTokens + cacheRead + cacheWrite;
    } else {
      totalTokens = outputTokens;
    }
  } else if (hasContextUsed) {
    // Report live context occupancy without rescaling the single-round component counts.
    totalTokens = used;
  }

  // Pi detects silent overflow from input + cacheRead, not totalTokens.
  const cw = model.contextWindow;
  if (hasContextUsed && rawPrompt > 0 && cw > 0 && used > cw) {
    const need = cw + 1 - (input + cacheRead);
    if (need > 0) {
      const fromWrite = Math.min(cacheWrite, need);
      cacheWrite -= fromWrite;
      outputTokens -= Math.min(outputTokens, need - fromWrite);
      if (cacheRead > 0 || input === 0) {
        cacheRead += need;
      } else {
        input += need;
      }
    }
    totalTokens = used;
  }

  output.usage = {
    input,
    output: outputTokens,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: rawUsage.cost,
  };
}

/**
 * Stream a turn through the official `agy acp` subprocess using Pi's
 * `AssistantMessageEventStream` interface, seamlessly bridging Pi tools over
 * the local loopback MCP server so Pi executes and renders tools natively.
 */
export function streamAntigravityAcp(
  model: Model<Api>,
  context: Context,
  options: AntigravityStreamOptions | undefined,
  manager: AcpSessionManager,
  extra?: {
    resumeSessionId?: string;
    resumeFirstMessageKey?: string;
    resumeCheckpoints?: readonly AcpTurnCheckpoint[];
    forkCandidate?: { sessionId: string; checkpoints: readonly AcpTurnCheckpoint[] };
    compactedSinceLastSession?: boolean;
    forceFreshSession?: boolean;
    allowSlashCommand?: boolean;
    toolParkMs?: number;
    cwd?: string;
  },
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();

  void runWithDiagnostics(async () => {
    const startedAt = Date.now();
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: StopReason.Stop,
      timestamp: Date.now(),
    };

    let activeBlock:
      | { kind: "thinking"; index: number; block: ThinkingContent }
      | { kind: "text"; index: number; block: TextContent }
      | undefined;
    let streamStarted = false;
    let streamFinished = false;

    const idleTimeoutMs = getAcpIdleTimeoutMs();
    let watchdogTarget: ActiveAcpTurnController | undefined;
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdogPauseDepth = 0;

    const clearWatchdogTimer = () => {
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = undefined;
      }
    };
    const pauseIdleWatchdog = () => {
      watchdogPauseDepth += 1;
      clearWatchdogTimer();
    };
    const stopIdleWatchdog = () => {
      watchdogTarget = undefined;
      watchdogPauseDepth = 0;
      clearWatchdogTimer();
    };
    const scheduleIdleWatchdog = () => {
      clearWatchdogTimer();
      if (idleTimeoutMs <= 0 || streamFinished || !watchdogTarget || watchdogPauseDepth > 0) {
        return;
      }
      watchdogTimer = setTimeout(() => {
        watchdogTimer = undefined;
        if (streamFinished || !watchdogTarget || watchdogPauseDepth > 0) return;
        const target = watchdogTarget;
        watchdogTarget = undefined;
        const reason = `Antigravity ACP stalled: no activity for ${idleTimeoutMs}ms`;
        try {
          if (manager.getActiveTurn() === target) {
            manager.cancelActiveTurn(reason);
          } else {
            target.cancel(reason);
          }
        } catch {
          // The stream still fails below even if cancellation cleanup throws.
        }
        finishWithError(new Error(reason), false);
      }, idleTimeoutMs);
      watchdogTimer.unref?.();
    };
    const armIdleWatchdog = (controller: ActiveAcpTurnController) => {
      watchdogTarget = controller;
      watchdogPauseDepth = 0;
      scheduleIdleWatchdog();
    };
    const resumeIdleWatchdog = () => {
      if (watchdogPauseDepth > 0) watchdogPauseDepth -= 1;
      if (watchdogPauseDepth === 0 && watchdogTarget) {
        scheduleIdleWatchdog();
      }
    };
    const touchIdleWatchdog = () => {
      if (watchdogTarget && watchdogPauseDepth === 0) scheduleIdleWatchdog();
    };

    const ensureStreamStarted = () => {
      if (streamStarted || streamFinished) return;
      streamStarted = true;
      stream.push({ type: "start", partial: output });
    };

    const closeActiveBlock = () => {
      if (!activeBlock) return;
      if (activeBlock.kind === "thinking") {
        stream.push({
          type: "thinking_end",
          contentIndex: activeBlock.index,
          content: activeBlock.block.thinking,
          partial: output,
        });
      } else {
        stream.push({
          type: "text_end",
          contentIndex: activeBlock.index,
          content: activeBlock.block.text,
          partial: output,
        });
      }
      activeBlock = undefined;
    };

    const appendThinking = (delta: string) => {
      if (!delta || streamFinished) return;
      if (activeBlock && activeBlock.kind !== "thinking") {
        closeActiveBlock();
      }
      if (!activeBlock) {
        const block: ThinkingContent = { type: "thinking", thinking: "" };
        output.content.push(block);
        activeBlock = { kind: "thinking", index: output.content.length - 1, block };
        stream.push({ type: "thinking_start", contentIndex: activeBlock.index, partial: output });
      }
      if (activeBlock.kind === "thinking") {
        activeBlock.block.thinking += delta;
        stream.push({
          type: "thinking_delta",
          contentIndex: activeBlock.index,
          delta,
          partial: output,
        });
      }
    };

    const appendText = (delta: string) => {
      if (!delta || streamFinished) return;
      if (activeBlock && activeBlock.kind !== "text") {
        closeActiveBlock();
      }
      if (!activeBlock) {
        const block: TextContent = { type: "text", text: "" };
        output.content.push(block);
        activeBlock = { kind: "text", index: output.content.length - 1, block };
        stream.push({ type: "text_start", contentIndex: activeBlock.index, partial: output });
      }
      if (activeBlock.kind === "text") {
        activeBlock.block.text += delta;
        stream.push({
          type: "text_delta",
          contentIndex: activeBlock.index,
          delta,
          partial: output,
        });
      }
    };

    let onAbort: (() => void) | undefined;
    let resolveTurnWait: (() => void) | undefined;

    const toolParkMs = extra?.toolParkMs ?? resolveAcpToolParkMs();

    const finishWithToolCalls = (turn: ActiveAcpTurnController, calls: IncomingPiToolCall[]) => {
      if (streamFinished) return;
      streamFinished = true;
      stopIdleWatchdog();
      turn.toolRounds += 1;
      turn.metrics?.markToolPark(calls.length);
      closeActiveBlock();
      turn.detachSink();

      for (const call of calls) {
        const block: ToolCall = {
          type: "toolCall",
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        };
        output.content.push(block);
        const contentIndex = output.content.length - 1;
        stream.push({ type: "toolcall_start", contentIndex, partial: output });
        stream.push({
          type: "toolcall_delta",
          contentIndex,
          delta: JSON.stringify(call.arguments),
          partial: output,
        });
        stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
      }

      if (turn.lastTurnUsage || turn.lastContextUsed) {
        applyAcpUsage(output, model, turn.lastTurnUsage, turn.lastContextUsed, turn.toolRounds);
      }
      if (toolParkMs > 0) {
        turn.armParkTimer?.(toolParkMs);
      }

      output.stopReason = StopReason.ToolUse;
      setLastStatus(200);
      setLastLatencyMs(Date.now() - startedAt);
      setLastError(undefined);
      manager.ui.clearTurn();
      stream.push({ type: "done", reason: "toolUse", message: output });
      stream.end();
      resolveTurnWait?.();
    };

    const finishWithDone = (
      result: { stopReason?: string; usage?: AcpPromptUsage },
      userTurnCount: number,
      turn?: ActiveAcpTurnController,
      firstMessageKey?: string,
      promptMessages?: readonly Message[],
    ) => {
      if (streamFinished) return;
      streamFinished = true;
      stopIdleWatchdog();
      turn?.clearParkTimer?.();
      closeActiveBlock();
      applyAcpUsage(
        output,
        model,
        result.usage,
        turn?.lastContextUsed,
        (turn?.toolRounds ?? 0) + 1,
      );
      if (output.usage.totalTokens > 0) {
        manager.setLastContextUsed(output.usage.totalTokens);
      }
      output.stopReason = mapStopReason(result.stopReason);
      if (output.stopReason !== "aborted") {
        manager.markTurnSynced(userTurnCount, firstMessageKey);
        if (promptMessages) {
          const updatedCheckpoints = buildTurnCheckpoints({
            messages: promptMessages,
            previous: manager.getCheckpoints(),
            reply: output,
            messageId: turn?.lastMessageId,
          });
          manager.setCheckpoints(updatedCheckpoints);
          manager.persistSessionState(firstMessageKey);
        }
      }
      if (turn?.metrics) {
        manager.recordMetrics(turn.metrics.finish());
      }
      setLastStatus(200);
      setLastLatencyMs(Date.now() - startedAt);
      setLastError(undefined);
      manager.ui.clearTurn();

      if (output.stopReason === "aborted") {
        stream.push({ type: "error", reason: "aborted", error: output });
      } else {
        stream.push({
          type: "done",
          reason: output.stopReason === StopReason.Length ? "length" : "stop",
          message: output,
        });
      }
      stream.end();
      resolveTurnWait?.();
    };

    const finishWithError = (
      error: Error,
      aborted: boolean,
      usage?: AcpPromptUsage,
      turn?: ActiveAcpTurnController,
    ) => {
      if (streamFinished) return;
      streamFinished = true;
      stopIdleWatchdog();
      turn?.clearParkTimer?.();
      closeActiveBlock();
      if (usage) {
        applyAcpUsage(output, model, usage, turn?.lastContextUsed, (turn?.toolRounds ?? 0) + 1);
      }
      if (turn?.metrics) {
        manager.recordMetrics(turn.metrics.finish());
      }
      const message = aborted ? redactSecrets(error.message) : explainAcpError(error).message;
      output.stopReason = aborted ? "aborted" : StopReason.Error;
      output.errorMessage = message;
      setLastLatencyMs(Date.now() - startedAt);
      setLastError(message);
      manager.ui.clearTurn();
      stream.push({
        type: "error",
        reason: aborted ? "aborted" : "error",
        error: output,
      });
      stream.end();
      resolveTurnWait?.();
    };

    const abortBeforeDispatch = () => {
      if (streamFinished) return;
      manager.cancelActiveTurn("Antigravity ACP request aborted");
      finishWithError(new Error("Antigravity ACP request aborted"), true);
    };

    try {
      const signal = options?.signal;
      if (signal?.aborted) {
        abortBeforeDispatch();
        return;
      }
      const onPayload = options?.onPayload;
      if (onPayload) {
        // Race the hook against abort so a never-settling hook cannot block cancellation;
        // late hook rejections after abort are swallowed to avoid unhandled rejections.
        let notifyHookAbort = (): void => {};
        const hookAborted = new Promise<void>((resolve) => {
          notifyHookAbort = () => resolve();
        });
        signal?.addEventListener("abort", notifyHookAbort, { once: true });
        try {
          const hook = (async () => {
            await onPayload(undefined, model);
          })();
          void hook.catch(() => {});
          await (signal ? Promise.race([hook, hookAborted]) : hook);
        } catch (error) {
          if (!signal?.aborted) throw error;
        } finally {
          signal?.removeEventListener("abort", notifyHookAbort);
        }
      }
      if (signal?.aborted) {
        abortBeforeDispatch();
        return;
      }

      const messages = context.messages ?? [];
      const userTurnCount = messages.filter((m) => m.role === "user").length;
      const currentFirstMessageKey = firstMessageFingerprint(messages);
      const { toolResults: trailingToolResults, steeringMessages } =
        collectTrailingTurnContinuation(messages);
      const existingTurn = manager.getActiveTurn();

      // Case 1: Resuming an active ACP prompt turn after Pi natively executed tool call(s)
      // (including when the user or an extension queued steering message(s) after toolResult).
      if (existingTurn && trailingToolResults.length > 0) {
        const matched: Array<{ pending: IncomingPiToolCall; msg: ToolResultMessage }> = [];
        for (const msg of trailingToolResults) {
          const pending = existingTurn.suspendedCalls.get(msg.toolCallId);
          if (pending) {
            matched.push({ pending, msg });
          }
        }

        if (matched.length > 0) {
          existingTurn.clearParkTimer?.();
          existingTurn.metrics?.markToolResume();
          const refreshedTools = filterPiToolsForAcpBridge(extractPiTools(context));
          if (refreshedTools.length > 0) {
            manager.mcpBridge.setTools(refreshedTools);
          }
          setLastEndpoint("acp://agy");
          manager.setActiveTurnSignal(options?.signal);
          manager.ui.beginTurn();
          ensureStreamStarted();

          const waitPromise = new Promise<void>((resolve) => {
            resolveTurnWait = resolve;
          });

          const sink: ActiveAcpTurnSink = {
            onThinking: appendThinking,
            onText: appendText,
            onToolBatch: (calls) => finishWithToolCalls(existingTurn, calls),
            onPromptDone: (result) =>
              finishWithDone(result, userTurnCount, existingTurn, currentFirstMessageKey, messages),
            onPromptError: (err, aborted, usage) =>
              finishWithError(err, aborted, usage, existingTurn),
            onActivity: touchIdleWatchdog,
            onPauseWatchdog: pauseIdleWatchdog,
            onResumeWatchdog: resumeIdleWatchdog,
          };

          if (options?.signal) {
            onAbort = () => {
              manager.cancelActiveTurn("Antigravity ACP request aborted");
              finishWithError(new Error("Antigravity ACP request aborted"), true);
            };
            if (options.signal.aborted) {
              onAbort();
              return;
            }
            options.signal.addEventListener("abort", onAbort, { once: true });
          }

          // Attach sink BEFORE resolving suspended MCP calls so no output chunks are missed.
          existingTurn.attachSink(sink);

          let steeredNatively = false;
          if (
            steeringMessages.length > 0 &&
            existingTurn.supportsNativeSteering &&
            existingTurn.steer
          ) {
            const steerBlocks = enforcePromptAttachmentLimits(
              escapeLeadingSlash(
                steeringMessages.flatMap((m) => userMessageToPromptBlocks(m)),
                extra?.allowSlashCommand,
              ),
            );
            if (steerBlocks.length > 0) {
              await existingTurn.steer(steerBlocks, options?.signal);
              steeredNatively = true;
            }
          }

          const steeringText = steeredNatively
            ? ""
            : steeringMessages
                .map((m) => extractMessageText(m))
                .filter(Boolean)
                .join("\n\n");
          const steeringImages = steeredNatively
            ? []
            : steeringMessages.flatMap((m) => extractMessageImages(m));

          for (let idx = 0; idx < matched.length; idx++) {
            const { pending, msg } = matched[idx];
            existingTurn.suspendedCalls.delete(msg.toolCallId);
            const mcpRes = piToolResultToMcpResult(msg);
            if (!steeredNatively && idx === matched.length - 1) {
              if (steeringText) {
                mcpRes.content.push({
                  type: "text",
                  text: `\n\n<user_steering_message>\nThe user queued a follow-up message while tools were running:\n${sanitizeText(steeringText)}\n</user_steering_message>`,
                });
              } else if (steeringImages.length > 0) {
                mcpRes.content.push({
                  type: "text",
                  text: "\n\n<user_steering_message>\nThe user queued a follow-up image while tools were running.\n</user_steering_message>",
                });
              }
              mcpRes.content.push(...steeringImages);
            }
            pending.resolve(mcpRes);
          }

          armIdleWatchdog(existingTurn);
          await waitPromise;
          return;
        }
      }

      // Case 1b: Continuation after a 165s tool-park split (the prior ACP turn was cleanly
      // cancelled before agy's 180s MCP timeout; deliver finished Pi tool results on the same session).
      const parked = !existingTurn ? manager.getParkedContinuation() : undefined;
      const isParkedContinuation = Boolean(
        parked &&
        trailingToolResults.length > 0 &&
        trailingToolResults.some((msg) => parked.callIds.has(msg.toolCallId)),
      );
      if (parked) {
        manager.setParkedContinuation(undefined);
        if (parked.settledPromise) {
          await Promise.race([
            parked.settledPromise.catch(() => {}),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 4_000);
              timer.unref?.();
            }),
          ]);
        }
      }

      // Case 2: Fresh / resumed / forked user turn (or parked tool continuation on the same session).
      if (existingTurn) {
        manager.cancelActiveTurn("Superseded by new user turn");
      }
      await manager.waitForCancellation();

      let lastUserIndex = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "user") {
          lastUserIndex = i;
          break;
        }
      }
      if (!isParkedContinuation && lastUserIndex < 0) {
        throw new Error("Antigravity ACP requires a user message to send.");
      }

      let firstTrailingUserIndex = lastUserIndex;
      if (lastUserIndex >= 0) {
        while (firstTrailingUserIndex > 0) {
          const prev = messages[firstTrailingUserIndex - 1];
          if (prev.role === "user" || prev.role === "system") {
            firstTrailingUserIndex--;
            continue;
          }
          break;
        }
        while (
          firstTrailingUserIndex < lastUserIndex &&
          messages[firstTrailingUserIndex].role !== "user"
        ) {
          firstTrailingUserIndex++;
        }
      }

      // Mount Pi's streaming reply immediately before session setup or RPC sync.
      ensureStreamStarted();

      const resumeMismatch = Boolean(
        extra?.resumeSessionId &&
        extra.resumeFirstMessageKey &&
        currentFirstMessageKey &&
        extra.resumeFirstMessageKey !== currentFirstMessageKey,
      );

      const historyRewritten =
        !isParkedContinuation &&
        (Boolean(extra?.compactedSinceLastSession) ||
          resumeMismatch ||
          (manager.syncedTurnCount > 0 && userTurnCount <= manager.syncedTurnCount) ||
          Boolean(
            manager.syncedFirstMessage &&
            currentFirstMessageKey &&
            currentFirstMessageKey !== manager.syncedFirstMessage,
          ));

      // Check if we can natively `session/fork` from a shared completed checkpoint on branch/tree/undo.
      let forkFrom: { sessionId: string; messageId: string } | undefined;
      let forkSharedCheckpoints: readonly AcpTurnCheckpoint[] | undefined;
      let forkStartIndex: number | undefined;
      if (!isParkedContinuation && !extra?.forceFreshSession && !extra?.compactedSinceLastSession) {
        const candidateSessionId =
          extra?.forkCandidate?.sessionId ??
          (historyRewritten
            ? (manager.getSnapshot().sessionId ?? extra?.resumeSessionId)
            : undefined);
        const candidateCheckpoints =
          extra?.forkCandidate?.checkpoints ??
          (manager.getCheckpoints().length > 0
            ? manager.getCheckpoints()
            : extra?.resumeCheckpoints);
        if (candidateSessionId && candidateCheckpoints && candidateCheckpoints.length > 0) {
          const syncDecision = decidePiSessionSync(
            messages,
            candidateCheckpoints,
            Boolean(extra?.forkCandidate),
          );
          if (syncDecision.kind === "fork") {
            forkFrom = { sessionId: candidateSessionId, messageId: syncDecision.messageId };
            forkSharedCheckpoints = syncDecision.sharedCheckpoints;
            forkStartIndex = syncDecision.startIndex;
          }
        }
      }

      const shouldReset =
        !isParkedContinuation &&
        !forkFrom &&
        (Boolean(extra?.forceFreshSession) || historyRewritten);

      setLastEndpoint("acp://agy");
      manager.setActiveTurnSignal(options?.signal);
      manager.ui.beginTurn();

      const piTools = extractPiTools(context);
      const effectiveCwd = extra?.cwd ?? manager.ui.context?.cwd;
      const rulesAppend = buildPiRulesSystemPromptAppend({
        systemPrompt: context.systemPrompt,
        cwd: effectiveCwd,
      });
      const ensured = await manager.ensureSession({
        cwd: extra?.cwd,
        resumeSessionId: isParkedContinuation
          ? parked?.sessionId
          : shouldReset
            ? undefined
            : extra?.resumeSessionId,
        forkFrom,
        firstMessageKey: currentFirstMessageKey,
        reset: shouldReset,
        piTools,
        rulesAppend,
        signal: options?.signal,
      });
      const sessionId = ensured.sessionId;
      const client = ensured.client;
      if (ensured.source === "fork" && forkSharedCheckpoints) {
        manager.setCheckpoints(forkSharedCheckpoints);
      } else if (
        (ensured.source === "resume" || ensured.source === "load") &&
        extra?.resumeCheckpoints &&
        manager.getCheckpoints().length === 0
      ) {
        manager.setCheckpoints(extra.resumeCheckpoints);
      }

      const resolvedModel = await manager.syncModelAndThinking({
        modelId: model.id,
        thinkingLevel: options?.reasoning ?? manager.ui.context?.thinkingLevel,
        signal: options?.signal,
      });
      setLastResolvedRuntimeModel(resolvedModel);

      let promptBlocks: AcpPromptBlock[] = [];
      if (isParkedContinuation) {
        promptBlocks = buildParkedToolContinuationBlocks(trailingToolResults, steeringMessages);
      } else {
        for (let i = firstTrailingUserIndex; i <= lastUserIndex; i++) {
          if (messages[i].role === "user") {
            promptBlocks.push(...userMessageToPromptBlocks(messages[i]));
          }
        }
        if (promptBlocks.length === 0) {
          promptBlocks.push({ type: "text", text: "" });
        }
        if (ensured.isFresh && firstTrailingUserIndex > 0) {
          const handoff = buildPriorContextHandoff(messages, firstTrailingUserIndex);
          if (handoff) {
            promptBlocks.unshift({ type: "text", text: handoff });
          }
        } else if (
          ensured.source === "fork" &&
          forkStartIndex !== undefined &&
          forkStartIndex < firstTrailingUserIndex
        ) {
          const handoff = buildPriorContextHandoff(
            messages.slice(forkStartIndex),
            firstTrailingUserIndex - forkStartIndex,
          );
          if (handoff) {
            promptBlocks.unshift({ type: "text", text: handoff });
          }
        }
        promptBlocks = enforcePromptAttachmentLimits(
          escapeLeadingSlash(promptBlocks, extra?.allowSlashCommand),
        );
      }

      // Intersect the current turn's filtered Pi tools with the live bridge so
      // headless recovery never recommends a tool excluded by the current allowlist.
      const currentFilteredNames = new Set(filterPiToolsForAcpBridge(piTools).map((t) => t.name));
      const bridgedToolNames = manager.mcpBridge.currentTools
        .map((t) => t.name)
        .filter((name) => currentFilteredNames.has(name));

      // Build the multi-turn ACP controller that bridges Pi MCP tool calls cleanly.
      const suspendedCalls = new Map<string, IncomingPiToolCall>();
      const deniedNativeTools: HeadlessDeniedNativeTool[] = [];
      const hiddenToolCallIds = new Set<string>();
      const surfacedArtifacts = new Set<string>();
      const seenToolCalls = new Map<string, { name?: string; kind?: string; title?: string }>();
      const turnMetrics = new AcpTurnMetrics({
        model: model.id,
        thinkingLevel: options?.reasoning ?? manager.ui.context?.thinkingLevel,
        mode: manager.currentMode,
        source: ensured.source,
      });
      let currentSink: ActiveAcpTurnSink | undefined;
      let queuedCalls: IncomingPiToolCall[] = [];
      let batchImmediate: ReturnType<typeof setImmediate> | undefined;
      let parkTimer: ReturnType<typeof setTimeout> | undefined;
      let completedResult: { stopReason?: string; usage?: AcpPromptUsage } | undefined;
      let completedError: { error: Error; aborted: boolean; usage?: AcpPromptUsage } | undefined;
      let accumulatedUsage: AcpPromptUsage | undefined;
      let textEmittedInPrompt = false;
      let headlessRecoveryAttempts = 0;
      let cancelled = false;
      let parkedForTimeout = false;
      let promptInFlight = false;
      let promptSerial = 0;
      let activePromptPromise: Promise<void> | undefined;
      let wakeCancelDelay: (() => void) | undefined;
      let cleanedUp = false;

      const clearParkTimer = () => {
        if (parkTimer) {
          clearTimeout(parkTimer);
          parkTimer = undefined;
        }
      };

      const flushToolBatch = () => {
        if (batchImmediate) {
          clearImmediate(batchImmediate);
          batchImmediate = undefined;
        }
        if (queuedCalls.length === 0 || !currentSink) return;
        const batch = queuedCalls;
        queuedCalls = [];
        currentSink.onToolBatch(batch);
      };

      const cleanupTurn = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        clearParkTimer();
        if (batchImmediate) {
          clearImmediate(batchImmediate);
          batchImmediate = undefined;
        }
        unsubUpdates();
        if (manager.getActiveTurn() === controller) {
          manager.mcpBridge.setToolCallHandler(undefined);
          manager.setActiveTurn(undefined);
        }
      };

      const controller: ActiveAcpTurnController = {
        sessionId,
        suspendedCalls,
        toolRounds: 0,
        lastContextUsed: undefined,
        lastContextSize: undefined,
        lastMessageId: undefined,
        lastTurnUsage: undefined,
        supportsNativeSteering: client.supportsSessionResume,
        metrics: turnMetrics,
        clearParkTimer,
        armParkTimer: (ms: number) => {
          clearParkTimer();
          if (ms <= 0 || cancelled || cleanedUp) return;
          parkTimer = setTimeout(() => {
            parkTimer = undefined;
            if (cancelled || cleanedUp || currentSink || suspendedCalls.size === 0) return;
            parkedForTimeout = true;
            controller.parkedTimedOut = true;
            const callIds = new Set(suspendedCalls.keys());
            controller.parkedCallIds = callIds;
            manager.setParkedContinuation({
              sessionId,
              callIds,
              settledPromise: controller.settledPromise,
            });
            // Cancel the ACP turn cleanly before agy's hard 180s MCP timeout;
            // Pi keeps running the tool(s) and delivers results on the next prompt.
            if (promptInFlight) {
              client.cancel(sessionId);
            }
            for (const [id, pending] of suspendedCalls) {
              suspendedCalls.delete(id);
              pending.resolve({
                content: [
                  {
                    type: "text",
                    text: "Paused to avoid Antigravity's 180s MCP timeout; Pi will send the finished tool results in the next prompt.",
                  },
                ],
                isError: false,
              });
            }
            cleanupTurn();
          }, ms);
          parkTimer.unref?.();
        },
        cancel: (reason?: string) => {
          cancelled = true;
          clearParkTimer();
          stopIdleWatchdog();
          wakeCancelDelay?.();
          const err = new Error(reason || "Antigravity ACP request aborted");
          for (const [id, pending] of suspendedCalls) {
            suspendedCalls.delete(id);
            pending.reject(err);
          }
          for (const pending of queuedCalls) {
            pending.reject(err);
          }
          queuedCalls = [];
          if (promptInFlight) {
            client.cancel(sessionId);
          }
          cleanupTurn();
        },
        attachSink: (sink: ActiveAcpTurnSink) => {
          currentSink = sink;
          if (queuedCalls.length > 0) {
            flushToolBatch();
          } else if (completedResult) {
            const res = completedResult;
            completedResult = undefined;
            sink.onPromptDone(res);
          } else if (completedError) {
            const err = completedError;
            completedError = undefined;
            sink.onPromptError(err.error, err.aborted, err.usage);
          }
        },
        detachSink: () => {
          currentSink = undefined;
        },
        recordHeadlessDeniedNativeTool: (tool: HeadlessDeniedNativeTool) => {
          deniedNativeTools.push(tool);
        },
        pauseWatchdog: () => {
          currentSink?.onPauseWatchdog?.();
        },
        resumeWatchdog: () => {
          currentSink?.onResumeWatchdog?.();
        },
      };

      const unsubUpdates = manager.onSessionUpdate((notification) => {
        if (notification.sessionId !== sessionId) return;
        currentSink?.onActivity?.();
        const update: AcpSessionUpdate = notification.update;
        switch (update.sessionUpdate) {
          case "agent_thought_chunk": {
            const text =
              isRecord(update.content) && typeof update.content.text === "string"
                ? sanitizeText(update.content.text)
                : "";
            if (text) turnMetrics.markFirstToken();
            currentSink?.onThinking(text);
            break;
          }
          case "agent_message_chunk": {
            if (typeof update.messageId === "string" && update.messageId) {
              controller.lastMessageId = update.messageId;
            }
            const text =
              isRecord(update.content) && typeof update.content.text === "string"
                ? sanitizeText(update.content.text)
                : "";
            if (text) turnMetrics.markFirstToken();
            if (text.trim().length > 0) {
              textEmittedInPrompt = true;
            }
            currentSink?.onText(text);
            break;
          }
          case "tool_call":
          case "tool_call_update": {
            const toolObj = update as {
              toolCallId?: string;
              name?: string;
              title?: string;
              kind?: string;
              status?: string;
              args?: unknown;
              rawInput?: unknown;
              locations?: Array<{ path?: string; line?: number }>;
            };
            const { toolCallId } = toolObj;
            if (typeof toolCallId !== "string" || hiddenToolCallIds.has(toolCallId)) break;

            // Surface Antigravity plan-mode `UserFacing: true` artifacts directly in assistant text.
            const artifactText = extractUserFacingArtifactText(toolObj);
            if (artifactText && !surfacedArtifacts.has(toolCallId)) {
              surfacedArtifacts.add(toolCallId);
              hiddenToolCallIds.add(toolCallId);
              seenToolCalls.delete(toolCallId);
              manager.ui.removeToolCall(toolCallId);
              textEmittedInPrompt = true;
              turnMetrics.markFirstToken();
              const prefix = output.content.some((b) => b.type === "text" && b.text.length > 0)
                ? "\n\n"
                : "";
              currentSink?.onText(`${prefix}${artifactText}\n\n`);
              break;
            }

            // Sparse updates can reveal the path only after the call has appeared in the widget.
            const prior =
              update.sessionUpdate === "tool_call_update"
                ? seenToolCalls.get(toolCallId)
                : undefined;
            const identity = {
              name: toolObj.name ?? prior?.name,
              kind: toolObj.kind ?? prior?.kind,
              title: toolObj.title ?? prior?.title,
            };
            const mergedToolObj = { ...toolObj, ...identity };
            if (
              isInternalPiMcpToolCall(mergedToolObj, manager.mcpBridge.name) ||
              isAgySpillFileRead(mergedToolObj)
            ) {
              hiddenToolCallIds.add(toolCallId);
              seenToolCalls.delete(toolCallId);
              manager.ui.removeToolCall(toolCallId);
              break;
            }
            if (update.sessionUpdate === "tool_call" && !seenToolCalls.has(toolCallId)) {
              turnMetrics.markNativeTool();
            }
            seenToolCalls.set(toolCallId, identity);
            manager.ui.onToolCall({
              toolCallId,
              title: identity.title || identity.name,
              kind: identity.kind,
              status: toolObj.status,
              locations: Array.isArray(toolObj.locations) ? toolObj.locations : undefined,
            });
            break;
          }
          case "plan": {
            if (Array.isArray(update.entries)) {
              manager.ui.onPlan(update.entries);
            }
            break;
          }
          case "usage_update": {
            const used = (update as { used?: unknown }).used;
            const size = (update as { size?: unknown }).size;
            const meta = (update as { _meta?: unknown })._meta;
            const agyMeta =
              isRecord(meta) && isRecord(meta.antigravity) ? meta.antigravity : undefined;
            if (isRecord(agyMeta?.turnUsage)) {
              controller.lastTurnUsage = agyMeta.turnUsage;
            }
            if (typeof used === "number" && Number.isFinite(used) && used >= 0) {
              controller.lastContextUsed = used;
              manager.setLastContextUsed(used);
              turnMetrics.markContext(used, undefined);
            }
            if (typeof size === "number" && Number.isFinite(size) && size > 0) {
              controller.lastContextSize = size;
              turnMetrics.markContext(undefined, size);
              updateObservedModelContextWindow(model.id, size);
            }
            break;
          }
          default:
            break;
        }
      });

      manager.mcpBridge.setToolCallHandler((call) => {
        if (cancelled || parkedForTimeout) {
          call.reject(new Error("Antigravity ACP turn cancelled"));
          return;
        }
        suspendedCalls.set(call.id, call);
        queuedCalls.push(call);
        if (!batchImmediate && currentSink) {
          batchImmediate = setImmediate(flushToolBatch);
        }
      });

      manager.setActiveTurn(controller);

      const waitPromise = new Promise<void>((resolve) => {
        resolveTurnWait = resolve;
      });

      controller.attachSink({
        onThinking: appendThinking,
        onText: appendText,
        onToolBatch: (calls) => finishWithToolCalls(controller, calls),
        onPromptDone: (result) =>
          finishWithDone(result, userTurnCount, controller, currentFirstMessageKey, messages),
        onPromptError: (err, aborted, usage) =>
          finishWithError(err, aborted, usage ?? accumulatedUsage, controller),
        onActivity: touchIdleWatchdog,
        onPauseWatchdog: pauseIdleWatchdog,
        onResumeWatchdog: resumeIdleWatchdog,
      });

      // Record the first-message fingerprint on dispatch so an aborted first turn
      // still detects an in-place compaction rewrite without inflating syncedTurnCount.
      manager.markFirstMessageSent(currentFirstMessageKey);

      armIdleWatchdog(controller);

      if (options?.signal) {
        onAbort = () => {
          if (manager.getActiveTurn() === controller) {
            manager.cancelActiveTurn("Antigravity ACP request aborted");
          } else {
            controller.cancel("Antigravity ACP request aborted");
          }
          finishWithError(new Error("Antigravity ACP request aborted"), true, accumulatedUsage);
        };
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      // Retry briefly if `agy acp` is still draining a prior cancellation.
      const runPromptWithCancelRetry = async (blocks: AcpPromptBlock[]) => {
        for (let attempt = 0; ; attempt++) {
          if (cancelled || parkedForTimeout || options?.signal?.aborted) {
            throw new Error("Antigravity ACP request aborted");
          }
          try {
            promptInFlight = true;
            try {
              return await client.prompt({ sessionId, prompt: blocks });
            } finally {
              promptInFlight = false;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (
              !cancelled &&
              !parkedForTimeout &&
              !options?.signal?.aborted &&
              attempt < 6 &&
              /running prompt is being cancelled/i.test(msg)
            ) {
              await new Promise<void>((resolve) => {
                const finishDelay = () => {
                  clearTimeout(timer);
                  wakeCancelDelay = undefined;
                  resolve();
                };
                const timer = setTimeout(finishDelay, 350);
                wakeCancelDelay = finishDelay;
              });
              continue;
            }
            throw err;
          }
        }
      };

      // Launch the ACP prompt in the background; it stays alive across Pi tool turns.
      // When `agy acp` finishes a headless turn with empty text (`end_turn`) right after
      // a built-in tool permission request was auto-cancelled, recover in-session on the
      // same `sessionId` (preserving prompt cache) instead of silently emitting an empty stop.
      const runPromptAttempt = (blocks: AcpPromptBlock[]): Promise<void> => {
        const mySerial = ++promptSerial;
        textEmittedInPrompt = false;
        currentSink?.onActivity?.();
        const promise = runPromptWithCancelRetry(blocks)
          .then((result) => {
            if (mySerial !== promptSerial) return;
            if (parkedForTimeout) {
              cleanupTurn();
              return;
            }
            accumulatedUsage = mergeAcpPromptUsage(accumulatedUsage, result.usage);
            const shouldRecoverHeadlessDenial =
              !cancelled &&
              result.stopReason === "end_turn" &&
              bridgedToolNames.length > 0 &&
              deniedNativeTools.length > 0 &&
              !textEmittedInPrompt &&
              queuedCalls.length === 0 &&
              suspendedCalls.size === 0;

            if (shouldRecoverHeadlessDenial) {
              if (headlessRecoveryAttempts < MAX_HEADLESS_NATIVE_TOOL_RECOVERIES) {
                headlessRecoveryAttempts += 1;
                const snapshot = deniedNativeTools.splice(0, deniedNativeTools.length);
                const recoveryPrompt = buildHeadlessNativeToolRecoveryPrompt(
                  snapshot,
                  bridgedToolNames,
                  manager.mcpBridge.name,
                );
                return runPromptAttempt([{ type: "text", text: recoveryPrompt }]);
              }

              const blockedNames = [...new Set(deniedNativeTools.map((d) => d.name))].join(", ");
              const error = new Error(
                `Antigravity ACP ended turn after headless permission denial for built-in tool(s): ${blockedNames}. ` +
                  `Use Pi MCP tools (ServerName="${manager.mcpBridge.name}") or set ANTIGRAVITY_ACP_AUTO_APPROVE=1.`,
              );
              cleanupTurn();
              if (currentSink) {
                currentSink.onPromptError(error, false, accumulatedUsage);
              } else {
                completedError = { error, aborted: false, usage: accumulatedUsage };
              }
              return;
            }

            cleanupTurn();
            const finalResult = { ...result, usage: accumulatedUsage ?? result.usage };
            if (currentSink) {
              currentSink.onPromptDone(finalResult);
            } else {
              completedResult = finalResult;
            }
          })
          .catch((err: unknown) => {
            if (mySerial !== promptSerial) return;
            if (parkedForTimeout) {
              cleanupTurn();
              return;
            }
            cleanupTurn();
            const error = err instanceof Error ? err : new Error(String(err));
            const aborted = cancelled || /\baborted\b/i.test(error.message);
            if (currentSink) {
              currentSink.onPromptError(error, aborted, accumulatedUsage);
            } else {
              completedError = { error, aborted, usage: accumulatedUsage };
            }
          });
        activePromptPromise = promise;
        controller.settledPromise = promise;
        return promise;
      };

      // Native ACP mid-turn steering: send a second `session/prompt` and wait for
      // handover acknowledgement on the first prompt before releasing MCP tool results.
      controller.steer = async (blocks: AcpPromptBlock[], steerSignal?: AbortSignal) => {
        const previous = activePromptPromise;
        void runPromptAttempt(blocks);
        if (!previous) return;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            cleanup();
            reject(new Error("Antigravity did not acknowledge the steered message"));
          }, STEER_ACK_TIMEOUT_MS);
          const onSteerAbort = () => {
            cleanup();
            reject(new Error("Antigravity ACP request aborted"));
          };
          const cleanup = () => {
            clearTimeout(timer);
            steerSignal?.removeEventListener("abort", onSteerAbort);
          };
          if (steerSignal?.aborted) {
            onSteerAbort();
            return;
          }
          steerSignal?.addEventListener("abort", onSteerAbort, { once: true });
          void previous.then(
            () => {
              cleanup();
              resolve();
            },
            () => {
              cleanup();
              resolve();
            },
          );
        });
      };

      controller.settledPromise = runPromptAttempt(promptBlocks);

      await waitPromise;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      const aborted = Boolean(options?.signal?.aborted) || /\baborted\b/i.test(err.message);
      finishWithError(err, aborted);
    } finally {
      stopIdleWatchdog();
      if (options?.signal && onAbort) {
        options.signal.removeEventListener("abort", onAbort);
      }
      manager.setActiveTurnSignal(undefined);
    }
  });

  return stream;
}
