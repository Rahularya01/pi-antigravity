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
} from "../diagnostics/diagnostics.js";
import { StopReason } from "../types/enums.js";
import type { AntigravityStreamOptions } from "../types/types.js";
import { redactSecrets } from "../utils/security.js";
import { cleanText } from "../utils/text.js";
import { isRecord, sanitizeText } from "../utils/util.js";
import type { IncomingPiToolCall, McpToolCallResult } from "./mcp-bridge.js";
import type { AcpPromptBlock, AcpPromptUsage, AcpSessionUpdate } from "./protocol.js";
import {
  isInternalPiMcpToolCall,
  type AcpSessionManager,
  type ActiveAcpTurnController,
  type ActiveAcpTurnSink,
  type HeadlessDeniedNativeTool,
} from "./session.js";

const MAX_HANDOFF_CHARS = 12_000;
const MAX_HANDOFF_MSG_CHARS = 1_500;
const TOOL_BATCH_COALESCE_MS = 35;
const MAX_HEADLESS_NATIVE_TOOL_RECOVERIES = 2;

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
      mappings.push(
        `- Built-in \`${item.name}\` -> use \`call_mcp_tool(ServerName="${bridgeServerName}", ToolName="${piTool}")\``,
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

function mergeAcpPromptUsage(
  prior: AcpPromptUsage | undefined,
  next: AcpPromptUsage | undefined,
): AcpPromptUsage | undefined {
  if (!prior) return next;
  if (!next) return prior;
  const inputTokens = (prior.inputTokens ?? 0) + (next.inputTokens ?? 0);
  const outputTokens = (prior.outputTokens ?? 0) + (next.outputTokens ?? 0);
  const thoughtTokens = (prior.thoughtTokens ?? 0) + (next.thoughtTokens ?? 0);
  const cachedReadTokens = (prior.cachedReadTokens ?? 0) + (next.cachedReadTokens ?? 0);
  const cachedWriteTokens = (prior.cachedWriteTokens ?? 0) + (next.cachedWriteTokens ?? 0);
  const totalTokens =
    prior.totalTokens !== undefined || next.totalTokens !== undefined
      ? (prior.totalTokens ?? 0) + (next.totalTokens ?? 0)
      : inputTokens + outputTokens + thoughtTokens + cachedReadTokens + cachedWriteTokens;
  return {
    inputTokens,
    outputTokens,
    thoughtTokens,
    cachedReadTokens,
    cachedWriteTokens,
    totalTokens,
  };
}

function extractPiTools(context: Context): Tool[] {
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

function extractMessageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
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

function collectTrailingToolResults(messages: readonly Message[]): ToolResultMessage[] {
  const results: ToolResultMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "toolResult") {
      results.unshift(msg);
      continue;
    }
    break;
  }
  return results;
}

/**
 * Build a compact handoff preamble when a fresh ACP session inherits prior Pi
 * conversation turns (for example, after switching models mid-chat or branching).
 */
export function buildPriorContextHandoff(
  messages: readonly Message[],
  lastUserIndex: number,
): string | undefined {
  const prior = messages
    .slice(0, lastUserIndex)
    .filter((m) => m.role === "user" || m.role === "assistant");
  if (prior.length === 0) return undefined;

  const lines: string[] = [];
  let budget = MAX_HANDOFF_CHARS;
  for (let i = prior.length - 1; i >= 0; i--) {
    const msg = prior[i];
    const text = extractMessageText(msg);
    if (!text) continue;
    const roleLabel = msg.role === "user" ? "User" : "Assistant";
    const snippet = cleanText(text, MAX_HANDOFF_MSG_CHARS);
    const entry = `[${roleLabel}]: ${snippet}`;
    if (entry.length + 2 > budget && lines.length > 0) break;
    lines.unshift(entry);
    budget -= entry.length + 2;
  }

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
): void {
  if (!usage) return;
  const input = usage.inputTokens ?? 0;
  const outputTokens = (usage.outputTokens ?? 0) + (usage.thoughtTokens ?? 0);
  const cacheRead = usage.cachedReadTokens ?? 0;
  const cacheWrite = usage.cachedWriteTokens ?? 0;
  const totalTokens = usage.totalTokens ?? input + outputTokens + cacheRead + cacheWrite;

  output.usage = {
    input,
    output: outputTokens,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, output.usage);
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
  extra?: { resumeSessionId?: string; cwd?: string },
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
    let streamFinished = false;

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

    const finishWithToolCalls = (turn: ActiveAcpTurnController, calls: IncomingPiToolCall[]) => {
      if (streamFinished) return;
      streamFinished = true;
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
    ) => {
      if (streamFinished) return;
      streamFinished = true;
      closeActiveBlock();
      applyAcpUsage(output, model, result.usage);
      output.stopReason = mapStopReason(result.stopReason);
      manager.markTurnSynced(userTurnCount);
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

    const finishWithError = (error: Error, aborted: boolean) => {
      if (streamFinished) return;
      streamFinished = true;
      closeActiveBlock();
      const message = redactSecrets(error.message);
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

    try {
      const messages = context.messages ?? [];
      const userTurnCount = messages.filter((m) => m.role === "user").length;
      const trailingToolResults = collectTrailingToolResults(messages);
      const existingTurn = manager.getActiveTurn();

      // Case 1: Resuming an active ACP prompt turn after Pi natively executed tool call(s).
      if (existingTurn && trailingToolResults.length > 0) {
        const matched: Array<{ pending: IncomingPiToolCall; msg: ToolResultMessage }> = [];
        for (const msg of trailingToolResults) {
          const pending = existingTurn.suspendedCalls.get(msg.toolCallId);
          if (pending) {
            matched.push({ pending, msg });
          }
        }

        if (matched.length > 0) {
          setLastEndpoint("acp://agy");
          manager.setActiveTurnSignal(options?.signal);
          manager.ui.beginTurn();
          stream.push({ type: "start", partial: output });

          const waitPromise = new Promise<void>((resolve) => {
            resolveTurnWait = resolve;
          });

          const sink: ActiveAcpTurnSink = {
            onThinking: appendThinking,
            onText: appendText,
            onToolBatch: (calls) => finishWithToolCalls(existingTurn, calls),
            onPromptDone: (result) => finishWithDone(result, userTurnCount),
            onPromptError: (err, aborted) => finishWithError(err, aborted),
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

          for (const { pending, msg } of matched) {
            existingTurn.suspendedCalls.delete(msg.toolCallId);
            pending.resolve(piToolResultToMcpResult(msg));
          }

          await waitPromise;
          return;
        }
      }

      // Case 2: Fresh user turn (cancel any stale suspended turn first).
      if (existingTurn) {
        manager.cancelActiveTurn("Superseded by new user turn");
      }

      let lastUserIndex = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "user") {
          lastUserIndex = i;
          break;
        }
      }
      if (lastUserIndex < 0) {
        throw new Error("Antigravity ACP requires a user message to send.");
      }

      // If history shrank or branched relative to what ACP has seen, reset ACP session.
      if (manager.syncedTurnCount > 0 && userTurnCount <= manager.syncedTurnCount) {
        await manager.resetSession();
      }

      setLastEndpoint("acp://agy");
      manager.setActiveTurnSignal(options?.signal);
      manager.ui.beginTurn();

      const piTools = extractPiTools(context);
      const ensured = await manager.ensureSession({
        cwd: extra?.cwd,
        resumeSessionId: extra?.resumeSessionId,
        piTools,
        signal: options?.signal,
      });
      const sessionId = ensured.sessionId;
      const client = ensured.client;

      const resolvedModel = await manager.syncModelAndThinking({
        modelId: model.id,
        thinkingLevel: options?.reasoning ?? manager.ui.context?.thinkingLevel,
        signal: options?.signal,
      });
      setLastResolvedRuntimeModel(resolvedModel);

      const promptBlocks = userMessageToPromptBlocks(messages[lastUserIndex]);
      if (promptBlocks.length === 0) {
        promptBlocks.push({ type: "text", text: "" });
      }
      if (ensured.isFresh && lastUserIndex > 0) {
        const handoff = buildPriorContextHandoff(messages, lastUserIndex);
        if (handoff) {
          promptBlocks.unshift({ type: "text", text: handoff });
        }
      }

      stream.push({ type: "start", partial: output });

      // Build the multi-turn ACP controller that bridges Pi MCP tool calls cleanly.
      const bridgedToolNames = manager.mcpBridge.currentTools.map((t) => t.name);
      const suspendedCalls = new Map<string, IncomingPiToolCall>();
      const deniedNativeTools: HeadlessDeniedNativeTool[] = [];
      let currentSink: ActiveAcpTurnSink | undefined;
      let queuedCalls: IncomingPiToolCall[] = [];
      let batchTimer: ReturnType<typeof setTimeout> | undefined;
      let completedResult: { stopReason?: string; usage?: AcpPromptUsage } | undefined;
      let completedError: { error: Error; aborted: boolean } | undefined;
      let accumulatedUsage: AcpPromptUsage | undefined;
      let textEmittedInPrompt = false;
      let headlessRecoveryAttempts = 0;
      let cancelled = false;
      let cleanedUp = false;

      const flushToolBatch = () => {
        if (batchTimer) {
          clearTimeout(batchTimer);
          batchTimer = undefined;
        }
        if (queuedCalls.length === 0 || !currentSink) return;
        const batch = queuedCalls;
        queuedCalls = [];
        currentSink.onToolBatch(batch);
      };

      const cleanupTurn = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (batchTimer) {
          clearTimeout(batchTimer);
          batchTimer = undefined;
        }
        unsubUpdates();
        manager.mcpBridge.setToolCallHandler(undefined);
        if (manager.getActiveTurn() === controller) {
          manager.setActiveTurn(undefined);
        }
      };

      const controller: ActiveAcpTurnController = {
        sessionId,
        suspendedCalls,
        cancel: (reason?: string) => {
          cancelled = true;
          const err = new Error(reason || "Antigravity ACP request aborted");
          for (const [id, pending] of suspendedCalls) {
            suspendedCalls.delete(id);
            pending.reject(err);
          }
          for (const pending of queuedCalls) {
            pending.reject(err);
          }
          queuedCalls = [];
          client.cancel(sessionId);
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
            sink.onPromptError(err.error, err.aborted);
          }
        },
        detachSink: () => {
          currentSink = undefined;
        },
        recordHeadlessDeniedNativeTool: (tool: HeadlessDeniedNativeTool) => {
          deniedNativeTools.push(tool);
        },
      };

      const unsubUpdates = manager.onSessionUpdate((notification) => {
        if (notification.sessionId !== sessionId) return;
        const update: AcpSessionUpdate = notification.update;
        switch (update.sessionUpdate) {
          case "agent_thought_chunk": {
            const text =
              isRecord(update.content) && typeof update.content.text === "string"
                ? sanitizeText(update.content.text)
                : "";
            currentSink?.onThinking(text);
            break;
          }
          case "agent_message_chunk": {
            const text =
              isRecord(update.content) && typeof update.content.text === "string"
                ? sanitizeText(update.content.text)
                : "";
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
            // Hide internal Pi MCP schema reads & bridge calls so Pi's native tool UI is the single source of truth.
            if (isInternalPiMcpToolCall(toolObj, manager.mcpBridge.name)) {
              break;
            }
            if (typeof toolObj.toolCallId === "string") {
              manager.ui.onToolCall({
                toolCallId: toolObj.toolCallId,
                title: toolObj.title || toolObj.name,
                kind: toolObj.kind,
                status: toolObj.status,
                locations: Array.isArray(toolObj.locations) ? toolObj.locations : undefined,
              });
            }
            break;
          }
          case "plan": {
            if (Array.isArray(update.entries)) {
              manager.ui.onPlan(update.entries);
            }
            break;
          }
          default:
            break;
        }
      });

      manager.mcpBridge.setToolCallHandler((call) => {
        if (cancelled) {
          call.reject(new Error("Antigravity ACP turn cancelled"));
          return;
        }
        suspendedCalls.set(call.id, call);
        queuedCalls.push(call);
        if (!batchTimer && currentSink) {
          batchTimer = setTimeout(flushToolBatch, TOOL_BATCH_COALESCE_MS);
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
        onPromptDone: (result) => finishWithDone(result, userTurnCount),
        onPromptError: (err, aborted) => finishWithError(err, aborted),
      });

      if (options?.signal) {
        onAbort = () => {
          controller.cancel("Antigravity ACP request aborted");
          finishWithError(new Error("Antigravity ACP request aborted"), true);
        };
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      // Launch the ACP prompt in the background; it stays alive across Pi tool turns.
      // When `agy acp` finishes a headless turn with empty text (`end_turn`) right after
      // a built-in tool permission request was auto-cancelled, recover in-session on the
      // same `sessionId` (preserving prompt cache) instead of silently emitting an empty stop.
      const runPromptAttempt = (blocks: AcpPromptBlock[]) => {
        textEmittedInPrompt = false;
        void client
          .prompt({ sessionId, prompt: blocks })
          .then((result) => {
            accumulatedUsage = mergeAcpPromptUsage(accumulatedUsage, result.usage);
            const shouldRecoverHeadlessDenial =
              !cancelled &&
              result.stopReason !== "cancelled" &&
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
                runPromptAttempt([{ type: "text", text: recoveryPrompt }]);
                return;
              }

              const blockedNames = [...new Set(deniedNativeTools.map((d) => d.name))].join(", ");
              const error = new Error(
                `Antigravity ACP ended turn after headless permission denial for built-in tool(s): ${blockedNames}. ` +
                  `Use Pi MCP tools (ServerName="${manager.mcpBridge.name}") or set ANTIGRAVITY_ACP_AUTO_APPROVE=1.`,
              );
              cleanupTurn();
              if (currentSink) {
                currentSink.onPromptError(error, false);
              } else {
                completedError = { error, aborted: false };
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
            cleanupTurn();
            const error = err instanceof Error ? err : new Error(String(err));
            const aborted = cancelled || /\baborted\b/i.test(error.message);
            if (currentSink) {
              currentSink.onPromptError(error, aborted);
            } else {
              completedError = { error, aborted };
            }
          });
      };

      runPromptAttempt(promptBlocks);

      await waitPromise;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      const aborted = Boolean(options?.signal?.aborted) || /\baborted\b/i.test(err.message);
      finishWithError(err, aborted);
    } finally {
      if (options?.signal && onAbort) {
        options.signal.removeEventListener("abort", onAbort);
      }
      manager.setActiveTurnSignal(undefined);
    }
  });

  return stream;
}
