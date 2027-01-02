import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { isRecord } from "../utils/util.ts";

export type AcpTurnCheckpoint = {
  readonly hash: string;
  readonly messageId?: string;
};

export type PiMessageGroup = {
  readonly hash: string;
  readonly role: "user" | "assistant" | "toolResult";
  readonly start: number;
  readonly end: number;
};

export type PiSessionSyncDecision =
  | { readonly kind: "continue"; readonly startIndex: number }
  | {
      readonly kind: "fork";
      readonly messageId: string;
      readonly startIndex: number;
      readonly sharedCheckpoints: readonly AcpTurnCheckpoint[];
    }
  | { readonly kind: "fresh"; readonly startIndex: 0 };

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const fields: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] !== undefined) {
        fields.push(`${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
      }
    }
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function visibleParts(message: Message): unknown[] {
  if (typeof message.content === "string") {
    return message.content ? [{ type: "text", text: message.content }] : [];
  }
  if (!Array.isArray(message.content)) return [];
  const parts: unknown[] = [];
  let text = "";
  for (const part of message.content) {
    if (!isRecord(part)) continue;
    // Thinking/reasoning blocks vary across models and reloads, so exclude them from checkpoints.
    if (part.type === "thinking") continue;
    if (part.type === "text" && typeof part.text === "string") {
      text += part.text;
      continue;
    }
    if (text) {
      parts.push({ type: "text", text });
      text = "";
    }
    if (
      part.type === "image" &&
      typeof part.data === "string" &&
      typeof part.mimeType === "string"
    ) {
      parts.push({ type: "image", mimeType: part.mimeType, data: part.data });
      continue;
    }
    if (part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string") {
      parts.push({
        type: "toolCall",
        id: part.id,
        name: part.name,
        arguments: isRecord(part.arguments) ? part.arguments : {},
      });
    }
  }
  if (text) parts.push({ type: "text", text });
  if (message.role === "toolResult") {
    return [
      {
        type: "toolResult",
        toolCallId: message.toolCallId,
        toolName: message.toolName,
        isError: Boolean(message.isError),
        content: parts,
      },
    ];
  }
  return parts;
}

/**
 * Group Pi transcript messages into stable logical turns with canonical SHA-256
 * hashes so we can compare against persisted Antigravity ACP checkpoints.
 */
export function groupPiMessages(
  messages: readonly Message[],
  prefix: readonly AcpTurnCheckpoint[] = [],
): PiMessageGroup[] {
  const result: PiMessageGroup[] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    const start = i;
    i += 1;
    if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "toolResult") continue;
    const parts = visibleParts(msg);
    if (parts.length === 0) continue;
    const members = [sha256(parts)];
    if (msg.role === "user") {
      while (i < messages.length) {
        const checkpoint = prefix[result.length];
        if (
          checkpoint &&
          sha256({ role: "user", members: [...members].sort() }) === checkpoint.hash
        ) {
          break;
        }
        const next = messages[i];
        if (next.role !== "user") break;
        const nextParts = visibleParts(next);
        if (nextParts.length > 0) members.push(sha256(nextParts));
        i += 1;
      }
      members.sort();
    } else if (msg.role === "toolResult") {
      while (i < messages.length && messages[i].role === "toolResult") {
        const nextParts = visibleParts(messages[i]);
        if (nextParts.length > 0) members.push(sha256(nextParts));
        i += 1;
      }
    }
    result.push({
      hash: sha256({ role: msg.role, members }),
      role: msg.role,
      start,
      end: i,
    });
  }
  return result;
}

/**
 * Find the latest completed turn boundary shared between Pi's current branch
 * and a prior ACP conversation's checkpoints. Never ends between a tool call
 * and its tool result, and never consumes the trailing user prompt.
 */
export function findForkBoundary(
  messages: readonly Message[],
  checkpoints: readonly AcpTurnCheckpoint[] | undefined,
  groups = groupPiMessages(messages),
): { messageId: string; startIndex: number; sharedCheckpoints: AcpTurnCheckpoint[] } | undefined {
  if (!checkpoints || checkpoints.length === 0) return undefined;
  const pendingToolCalls = new Set<string>();
  let found:
    { messageId: string; startIndex: number; sharedCheckpoints: AcpTurnCheckpoint[] } | undefined;

  for (let i = 0; i < groups.length; i++) {
    const item = groups[i];
    // Preserve the trailing user message so undo/re-submit still dispatches it as the new turn.
    if (i === groups.length - 1 && item.role === "user") break;
    const cp = checkpoints[i];
    if (!cp || cp.hash !== item.hash) break;

    for (const msg of messages.slice(item.start, item.end)) {
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === "toolCall") pendingToolCalls.add(block.id);
        }
      } else if (msg.role === "toolResult") {
        pendingToolCalls.delete(msg.toolCallId);
      }
    }

    if (cp.messageId && pendingToolCalls.size === 0) {
      found = {
        messageId: cp.messageId,
        startIndex: item.end,
        sharedCheckpoints: checkpoints.slice(0, i + 1),
      };
    }
  }
  return found;
}

/**
 * Decide whether the current Pi transcript can continue the existing ACP
 * session, fork natively from a shared completed turn, or must start fresh.
 */
export function decidePiSessionSync(
  messages: readonly Message[],
  checkpoints: readonly AcpTurnCheckpoint[] | undefined,
  forceBranch = false,
): PiSessionSyncDecision {
  const saved = checkpoints ?? [];
  if (saved.length === 0) return { kind: "fresh", startIndex: 0 };

  const groups = groupPiMessages(messages, saved);
  let matched = 0;
  while (matched < saved.length && matched < groups.length) {
    if (saved[matched].hash !== groups[matched].hash) break;
    matched += 1;
  }

  if (!forceBranch && matched === saved.length && matched > 0) {
    const startIndex = groups[matched]?.start ?? messages.length;
    return { kind: "continue", startIndex };
  }

  const boundary = findForkBoundary(messages, saved, groups);
  if (boundary) {
    return {
      kind: "fork",
      messageId: boundary.messageId,
      startIndex: boundary.startIndex,
      sharedCheckpoints: boundary.sharedCheckpoints,
    };
  }

  return { kind: "fresh", startIndex: 0 };
}

/**
 * Build the updated checkpoint array after a completed turn.
 */
export function buildTurnCheckpoints(input: {
  readonly messages: readonly Message[];
  readonly previous?: readonly AcpTurnCheckpoint[];
  readonly reply?: Message;
  readonly messageId?: string;
}): AcpTurnCheckpoint[] {
  const prior = input.previous ?? [];
  const groups = groupPiMessages(input.messages, prior);
  const next: AcpTurnCheckpoint[] = groups.map((group, idx) => {
    const prev = prior[idx];
    return {
      hash: group.hash,
      messageId: prev?.hash === group.hash ? prev.messageId : undefined,
    };
  });
  if (input.reply) {
    const replyGroup = groupPiMessages([input.reply])[0];
    if (replyGroup) {
      next.push({ hash: replyGroup.hash, messageId: input.messageId });
    }
  }
  return next;
}

export function isValidCheckpointsArray(value: unknown): value is AcpTurnCheckpoint[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isRecord(item) &&
        typeof item.hash === "string" &&
        (item.messageId === undefined || typeof item.messageId === "string"),
    )
  );
}
