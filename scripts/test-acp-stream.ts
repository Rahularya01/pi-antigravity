import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessageEventStream, Context, Model, Tool } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  AcpSessionManager,
  buildPriorContextHandoff,
  filterPiToolsForAcpBridge,
  isInternalPiMcpToolCall,
  streamAntigravityAcp,
} from "../src/acp/index.js";
import registerExtension, { inspectPersistedAcpSession } from "../src/index.js";
import { ANTIGRAVITY_API, type AntigravityStreamOptions } from "../src/types/types.js";

// Inline mock ACP JSON-RPC stdio server executed via `node -e`.
const MOCK_ACP_SERVER = `
let buf = "";
let sessionCount = 0;
let activeCancel = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "Mock Antigravity ACP", version: "9.9.9" },
          agentCapabilities: { loadSession: true },
        },
      });
    } else if (msg.method === "session/new") {
      sessionCount += 1;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "mock-session-" + sessionCount,
          models: {
            availableModels: [
              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
              { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
            ],
            currentModelId: "gemini-4-neon-high",
          },
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }] },
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
            { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
            { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] },
          ],
          _meta: { antigravity: { tier: { name: "Mock Pro" } } },
        },
      });
    } else if (msg.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    } else if (msg.method === "session/set_model" || msg.method === "session/set_mode") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/close") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/cancel") {
      if (activeCancel) {
        activeCancel();
        activeCancel = null;
      }
    } else if (msg.method === "session/prompt") {
      const promptText = (msg.params.prompt || []).map((b) => b.text || "[img]").join("\\n");
      const sessionId = msg.params.sessionId;

      if (promptText.includes("TRIGGER_ABORT")) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "starting..." } } },
        });
        activeCancel = () => {
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
        };
        continue;
      }

      if (promptText.includes("NEED_PERMISSION")) {
        const permId = "perm-1";
        send({
          jsonrpc: "2.0",
          id: permId,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "tc-1", title: "Run shell command", kind: "execute", rawInput: { command: "ls -la" } },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        globalThis.__pendingPrompt = { id: msg.id, sessionId, promptText };
        continue;
      }

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "plan", entries: [{ content: "Inspect repo", status: "in_progress" }] } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-read", title: "Read file", status: "in_progress", locations: [{ path: "README.md", line: 1 }] } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-read", status: "completed" } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking step" } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + promptText } } },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 120, outputTokens: 30, thoughtTokens: 10, cachedReadTokens: 20, totalTokens: 180 },
        },
      });
    } else if (msg.id === "perm-1" && globalThis.__pendingPrompt) {
      const pending = globalThis.__pendingPrompt;
      globalThis.__pendingPrompt = null;
      const outcome = msg.result && msg.result.outcome ? msg.result.outcome : { outcome: "cancelled" };
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: pending.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "perm=" + (outcome.optionId || outcome.outcome) },
          },
        },
      });
      send({ jsonrpc: "2.0", id: pending.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;

const mockModel: Model<Api> = {
  id: "gemini-4-neon",
  name: "Gemini 4 Neon",
  api: ANTIGRAVITY_API,
  provider: "antigravity",
  baseUrl: "https://daily-cloudcode-pa.googleapis.com",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1048576,
  maxTokens: 65536,
};

// Track Pi UI interactions
const widgetCalls: Array<string[] | undefined> = [];
const workingCalls: Array<string | undefined> = [];
const statusCalls: Array<string | undefined> = [];
const selectPrompts: string[] = [];

const mockCtx = {
  cwd: process.cwd(),
  hasUI: true,
  ui: {
    setWidget: (_key: string, lines: string[] | undefined) => widgetCalls.push(lines),
    setWorkingMessage: (msg?: string) => workingCalls.push(msg),
    setStatus: (_key: string, text: string | undefined) => statusCalls.push(text),
    select: async (title: string, options: string[]) => {
      selectPrompts.push(title);
      return options[0];
    },
  },
} as unknown as ExtensionContext;

const manager = new AcpSessionManager({
  clientOptions: {
    binary: process.execPath,
    args: ["-e", MOCK_ACP_SERVER],
  },
  autoApprove: false,
});
manager.ui.setContext(mockCtx);

try {
  // 1. First turn: thinking + text + tool widget + usage + context handoff from prior Pi messages
  const ctx1: Context = {
    messages: [
      { role: "user", content: "earlier question", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: "earlier answer" }],
        api: ANTIGRAVITY_API,
        provider: "other",
        model: "other",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: 2,
      },
      { role: "user", content: "hello acp", timestamp: 3 },
    ],
  };

  const handoff = buildPriorContextHandoff(ctx1.messages, 2);
  assert.ok(handoff && handoff.includes("earlier question") && handoff.includes("earlier answer"));

  const s1 = streamAntigravityAcp(mockModel, ctx1, { reasoning: "low" as never }, manager);
  const res1 = await s1.result();
  assert.equal(res1.stopReason, "stop");
  assert.equal(res1.content[0]?.type, "thinking");
  assert.equal(res1.content[0]?.type === "thinking" ? res1.content[0].thinking : "", "thinking step");
  assert.equal(res1.content[1]?.type, "text");
  assert.ok(
    res1.content[1]?.type === "text" &&
      res1.content[1].text.includes("<pi_conversation_context>") &&
      res1.content[1].text.includes("hello acp"),
  );
  assert.equal(res1.usage.input, 120);
  assert.equal(res1.usage.output, 40); // outputTokens + thoughtTokens
  assert.equal(res1.usage.cacheRead, 20);
  assert.ok(widgetCalls.some((w) => w?.some((line) => line.includes("Read file"))));
  assert.equal(widgetCalls[widgetCalls.length - 1], undefined, "widget cleared at end of turn");

  const snap1 = manager.getSnapshot();
  assert.equal(snap1.alive, true);
  assert.equal(snap1.sessionId, "mock-session-1");
  assert.equal(snap1.agentVersion, "9.9.9");
  assert.equal(snap1.tierName, "Mock Pro");

  // 2. Second turn reuses existing ACP session and bridges interactive permission via ctx.ui.select
  const ctx2: Context = {
    messages: [
      ...ctx1.messages,
      res1,
      { role: "user", content: "NEED_PERMISSION", timestamp: 4 },
    ],
  };
  const s2 = streamAntigravityAcp(mockModel, ctx2, undefined, manager);
  const res2 = await s2.result();
  assert.equal(res2.stopReason, "stop");
  assert.equal(manager.getSnapshot().sessionId, "mock-session-1", "reuses active ACP session");
  assert.equal(selectPrompts.length, 1);
  assert.match(selectPrompts[0], /Run shell command/);
  assert.equal(res2.content[0]?.type === "text" ? res2.content[0].text : "", "perm=allow_once");

  // 3. Headless permission fails closed when autoApprove is false, approves when true
  manager.ui.setContext({ ...mockCtx, hasUI: false });
  const ctx3: Context = {
    messages: [
      ...ctx2.messages,
      res2,
      { role: "user", content: "NEED_PERMISSION", timestamp: 5 },
    ],
  };
  const res3 = await streamAntigravityAcp(mockModel, ctx3, undefined, manager).result();
  assert.equal(res3.content[0]?.type === "text" ? res3.content[0].text : "", "perm=cancelled");

  manager.setAutoApprove(true);
  const ctx4: Context = {
    messages: [
      ...ctx3.messages,
      res3,
      { role: "user", content: "NEED_PERMISSION", timestamp: 6 },
    ],
  };
  const res4 = await streamAntigravityAcp(mockModel, ctx4, undefined, manager).result();
  assert.equal(res4.content[0]?.type === "text" ? res4.content[0].text : "", "perm=allow_once");

  // 4. Abort signal sends session/cancel and terminates stream as aborted without
  // inflating syncedTurnCount, so retrying the same turn reuses the ACP session.
  const ac = new AbortController();
  const ctx5: Context = {
    messages: [
      ...ctx4.messages,
      res4,
      { role: "user", content: "TRIGGER_ABORT", timestamp: 7 },
    ],
  };
  const s5 = streamAntigravityAcp(mockModel, ctx5, { signal: ac.signal }, manager);
  setTimeout(() => ac.abort(), 50);
  const res5 = await s5.result();
  assert.equal(res5.stopReason, "aborted");
  assert.equal(manager.syncedTurnCount, 5, "aborted turn must not increment syncedTurnCount");

  const ctx5Retry: Context = {
    messages: [
      ...ctx4.messages,
      res4,
      { role: "user", content: "retry after abort", timestamp: 8 },
    ],
  };
  const res5Retry = await streamAntigravityAcp(mockModel, ctx5Retry, undefined, manager).result();
  assert.equal(res5Retry.stopReason, "stop");
  assert.equal(
    manager.getSnapshot().sessionId,
    "mock-session-1",
    "retrying an aborted turn reuses the active ACP session",
  );
  assert.equal(manager.syncedTurnCount, 6);

  // 4b. In-place compaction rewrite with strictly more user turns than syncedTurnCount (7 > 6)
  // and a changed first message resets the ACP session via the fingerprint path.
  const prevSid = manager.getSnapshot().sessionId;
  const longSummary = "COMPACTION_SUMMARY: " + "x".repeat(6000) + " TAIL_MARKER";
  const compactedCtx: Context = {
    messages: [
      { role: "user", content: longSummary, timestamp: 10 },
      { role: "user", content: "Follow-up 2", timestamp: 11 },
      { role: "user", content: "Follow-up 3", timestamp: 12 },
      { role: "user", content: "Follow-up 4", timestamp: 13 },
      { role: "user", content: "Follow-up 5", timestamp: 14 },
      { role: "user", content: "Follow-up 6", timestamp: 15 },
      { role: "user", content: "Continue after compaction", timestamp: 16 },
    ],
  };
  assert.ok(
    compactedCtx.messages.filter((m) => m.role === "user").length > manager.syncedTurnCount,
    "test 4b must have strictly more user turns than syncedTurnCount to exercise fingerprint reset",
  );
  const handoffText = buildPriorContextHandoff(compactedCtx.messages, 6);
  assert.ok(
    handoffText?.includes("TAIL_MARKER"),
    "long compaction summary should not truncate at 1500 chars",
  );

  const compactedRes = await streamAntigravityAcp(mockModel, compactedCtx, undefined, manager).result();
  assert.equal(compactedRes.stopReason, "stop");
  assert.notEqual(
    manager.getSnapshot().sessionId,
    prevSid,
    "in-place first-message rewrite should start a fresh ACP session",
  );

  // 4c. An aborted first turn on a fresh session still records firstMessageKey on dispatch
  // without inflating syncedTurnCount, so a subsequent rewrite still resets the session.
  await manager.resetSession();
  const abortFirst = new AbortController();
  const firstAbortCtx: Context = {
    messages: [{ role: "user", content: "FIRST_TURN_TRIGGER_ABORT", timestamp: 20 }],
  };
  const firstAbortStream = streamAntigravityAcp(
    mockModel,
    firstAbortCtx,
    { signal: abortFirst.signal },
    manager,
  );
  setTimeout(() => abortFirst.abort(), 50);
  const firstAbortRes = await firstAbortStream.result();
  assert.equal(firstAbortRes.stopReason, "aborted");
  assert.equal(manager.syncedTurnCount, 0);
  assert.ok(manager.syncedFirstMessage, "aborted first turn records firstMessageKey on dispatch");

  const abortedFirstSid = manager.getSnapshot().sessionId;
  const rewrittenAfterFirstAbort = await streamAntigravityAcp(
    mockModel,
    { messages: [{ role: "user", content: "COMPACTED_REPLACEMENT_FIRST_MSG", timestamp: 21 }] },
    undefined,
    manager,
  ).result();
  assert.equal(rewrittenAfterFirstAbort.stopReason, "stop");
  assert.notEqual(
    manager.getSnapshot().sessionId,
    abortedFirstSid,
    "rewriting first message after an aborted first turn starts a fresh ACP session",
  );
} finally {
  await manager.shutdown();
}

// 4d. buildPriorContextHandoff pins prior[0] (compaction summary) even when newer messages exceed 48k chars.
{
  const summary = "COMPACTION_SUMMARY_PINNED: " + "s".repeat(10_000) + " SUMMARY_END";
  const recent1 = "RECENT_1: " + "a".repeat(20_000);
  const recent2 = "RECENT_2: " + "b".repeat(20_000);
  const recent3 = "RECENT_3: " + "c".repeat(20_000);
  const handoffPinned = buildPriorContextHandoff(
    [
      { role: "user", content: summary, timestamp: 1 },
      { role: "user", content: recent1, timestamp: 2 },
      { role: "user", content: recent2, timestamp: 3 },
      { role: "user", content: recent3, timestamp: 4 },
      { role: "user", content: "current prompt", timestamp: 5 },
    ],
    4,
  );
  assert.ok(handoffPinned, "handoff should be produced when prior messages exist");
  assert.ok(
    handoffPinned.includes("COMPACTION_SUMMARY_PINNED:") && handoffPinned.includes("SUMMARY_END"),
    "prior[0] compaction summary must be preserved when newer messages exceed 48k chars",
  );
  assert.ok(
    handoffPinned.includes("RECENT_3:"),
    "newest message should fit in remaining budget after pinned summary",
  );
  assert.ok(
    !handoffPinned.includes("RECENT_1:"),
    "older non-pinned messages should be dropped to stay within budget",
  );
  assert.ok(
    handoffPinned.indexOf("COMPACTION_SUMMARY_PINNED:") < handoffPinned.indexOf("RECENT_3:"),
    "pinned summary must appear before newer messages in chronological order",
  );
}

// inspectPersistedAcpSession skips stale sessions superseded by a newer Pi compaction or branch_summary entry.
const makeCtx = (entries: unknown[], cwd = "/repo") =>
  ({
    cwd,
    sessionManager: { getEntries: () => entries },
  }) as unknown as ExtensionContext;

assert.deepEqual(
  inspectPersistedAcpSession(
    makeCtx([
      {
        type: "custom",
        customType: "antigravity-acp-session",
        data: { sessionId: "s-old", cwd: "/repo", firstMessageKey: "user:5:hello:hello" },
      },
    ]),
  ),
  {
    persisted: { sessionId: "s-old", firstMessageKey: "user:5:hello:hello" },
    compactedSinceLastSession: false,
  },
);

assert.deepEqual(
  inspectPersistedAcpSession(
    makeCtx([
      {
        type: "custom",
        customType: "antigravity-acp-session",
        data: { sessionId: "s-old", cwd: "/repo" },
      },
      { type: "compaction" },
    ]),
  ),
  {
    persisted: undefined,
    compactedSinceLastSession: true,
  },
);

assert.deepEqual(
  inspectPersistedAcpSession(
    makeCtx([
      {
        type: "custom",
        customType: "antigravity-acp-session",
        data: { sessionId: "s-old", cwd: "/repo" },
      },
      { type: "branch_summary" },
    ]),
  ),
  {
    persisted: undefined,
    compactedSinceLastSession: true,
  },
);

assert.deepEqual(
  inspectPersistedAcpSession(
    makeCtx([
      {
        type: "custom",
        customType: "antigravity-acp-session",
        data: { sessionId: "s-old", cwd: "/repo" },
      },
      { type: "branch_summary" },
      {
        type: "custom",
        customType: "antigravity-acp-session",
        data: { sessionId: "s-new", cwd: "/repo", firstMessageKey: "user:3:hey:hey" },
      },
    ]),
  ),
  {
    persisted: { sessionId: "s-new", firstMessageKey: "user:3:hey:hey" },
    compactedSinceLastSession: false,
  },
);

// 4e. /antigravity.acp reset and session_tree suppress resuming an older persisted ACP session
// even when getEntries() still contains the old entry with a matching firstMessageKey.
{
  const scratchDir = mkdtempSync(join(tmpdir(), "pi-agy-reset-"));
  const mockBin = join(scratchDir, "mock-agy");
  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
let buf = "";
let freshCount = 0;
const loadedSessions = new Set();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      });
    } else if (msg.method === "session/new") {
      freshCount += 1;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: "fresh-" + freshCount, configOptions: [] },
      });
    } else if (msg.method === "session/load") {
      loadedSessions.add(msg.params.sessionId);
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: msg.params.sessionId, configOptions: [] },
      });
    } else if (
      msg.method === "session/close" ||
      msg.method === "session/set_model" ||
      msg.method === "session/set_mode"
    ) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    } else if (msg.method === "session/prompt") {
      const sid = msg.params.sessionId;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "sid=" + sid + ";loaded=" + loadedSessions.has(sid) },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`,
    "utf8",
  );
  chmodSync(mockBin, 0o755);

  const prevBin = process.env.ANTIGRAVITY_ACP_BIN;
  const prevOffline = process.env.PI_OFFLINE;
  process.env.ANTIGRAVITY_ACP_BIN = mockBin;
  process.env.PI_OFFLINE = "1";

  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void> | void>();
  const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
  let streamSimple:
    | ((
        model: Model<Api>,
        context: Context,
        options?: AntigravityStreamOptions,
      ) => AssistantMessageEventStream)
    | undefined;
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "antigravity-acp-session",
      data: {
        sessionId: "s-old",
        cwd: scratchDir,
        firstMessageKey: "user:11:same prompt:same prompt",
      },
    },
  ];

  const fakePi = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "on") {
          return (event: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) => {
            handlers.set(event, fn);
          };
        }
        if (prop === "registerProvider") {
          return (_id: string, cfg: { streamSimple?: typeof streamSimple }) => {
            streamSimple = cfg.streamSimple;
          };
        }
        if (prop === "registerCommand") {
          return (
            name: string,
            cfg: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
          ) => {
            commands.set(name, cfg.handler);
          };
        }
        if (prop === "appendEntry") {
          return (customType: string, data: unknown) => {
            entries.push({ type: "custom", customType, data });
          };
        }
        return () => undefined;
      },
    },
  );

  registerExtension(fakePi as unknown as Parameters<typeof registerExtension>[0]);
  assert.ok(streamSimple, "streamSimple registered by extension");

  const liveExtCtx = {
    cwd: scratchDir,
    hasUI: false,
    sessionManager: { getEntries: () => entries },
    ui: {
      notify: () => {},
      setWidget: () => {},
      setWorkingMessage: () => {},
      setStatus: () => {},
    },
  } as unknown as ExtensionCommandContext;

  const samePromptCtx: Context = {
    messages: [{ role: "user", content: "same prompt", timestamp: 1 }],
  };

  try {
    await handlers.get("session_start")?.({}, liveExtCtx);

    // Explicit `/antigravity.acp reset` suppresses resuming `s-old` even though `entries` still holds it.
    await commands.get("antigravity.acp")?.("reset", liveExtCtx);
    const afterResetRes = await streamSimple(mockModel, samePromptCtx).result();
    const afterResetText =
      afterResetRes.content[0]?.type === "text" ? afterResetRes.content[0].text : "";
    assert.equal(
      afterResetText,
      "sid=fresh-1;loaded=false",
      "/antigravity.acp reset must start a fresh session instead of resuming s-old from getEntries()",
    );

    // `session_tree` without a `branch_summary` entry also suppresses resuming `fresh-1` from getEntries().
    await handlers.get("session_tree")?.({}, liveExtCtx);
    const afterTreeRes = await streamSimple(mockModel, samePromptCtx).result();
    const afterTreeText =
      afterTreeRes.content[0]?.type === "text" ? afterTreeRes.content[0].text : "";
    assert.equal(
      afterTreeText,
      "sid=fresh-2;loaded=false",
      "session_tree must start a fresh session instead of resuming the prior persisted session",
    );

    // After shutdown + fresh `session_start`, suppression is cleared and the latest persisted session resumes.
    await handlers.get("session_shutdown")?.({}, liveExtCtx);
    await handlers.get("session_start")?.({}, liveExtCtx);
    const afterRestartRes = await streamSimple(mockModel, samePromptCtx).result();
    const afterRestartText =
      afterRestartRes.content[0]?.type === "text" ? afterRestartRes.content[0].text : "";
    assert.equal(
      afterRestartText,
      "sid=fresh-2;loaded=true",
      "session_start clears suppression so the newest persisted session can resume",
    );
  } finally {
    await handlers.get("session_shutdown")?.({}, liveExtCtx);
    if (prevBin === undefined) delete process.env.ANTIGRAVITY_ACP_BIN;
    else process.env.ANTIGRAVITY_ACP_BIN = prevBin;
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

assert.equal(manager.getSnapshot().alive, false);

// 5. End-to-end Pi MCP tool loop bridge:
//    Mock ACP server receives `mcpServers: [{ type: "http", name: "pi", url, headers }]`,
//    calls `tools/call` on Pi's loopback MCP server mid-prompt, Pi executes the tool natively
//    and passes `toolResult` on Turn 2, and ACP resumes to finish the final response!
const MCP_TOOL_SERVER = `
let buf = "";
let piServer = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

async function callPiMcp(method, params, id) {
  const headers = { "Content-Type": "application/json" };
  for (const h of piServer.headers || []) headers[h.name] = h.value;
  const res = await fetch(piServer.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return res.json();
}

process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/new") {
      piServer = (msg.params.mcpServers || []).find((s) => s.name === "pi");
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "mcp-s1", configOptions: [] } });
    } else if (msg.method === "session/close" || msg.method === "session/set_model") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      (async () => {
        const sid = msg.params.sessionId;
        const listRes = await callPiMcp("tools/list", {}, 1);
        const hasRead = (listRes.result?.tools || []).some((t) => t.name === "read");
        send({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Need to read package.json via Pi tool." } } },
        });
        const callRes = await callPiMcp("tools/call", { name: "read", arguments: { path: "package.json" } }, 2);
        const toolText = callRes.result?.content?.[0]?.text || "";
        send({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Got file contents from Pi." } } },
        });
        send({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hasRead=" + hasRead + ";content=" + toolText } } },
        });
        send({
          jsonrpc: "2.0", id: msg.id,
          result: { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 20, thoughtTokens: 15, totalTokens: 85 } },
        });
      })().catch((err) => {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err) } });
      });
    }
  }
});
`;

assert.equal(
  isInternalPiMcpToolCall(
    { name: "call_mcp_tool", args: { ServerName: "pi", ToolName: "read" } },
    "pi",
  ),
  true,
);
assert.equal(
  isInternalPiMcpToolCall(
    { name: "read_file", args: { Path: "/home/u/.gemini/antigravity-cli/mcp/pi/read.json" } },
    "pi",
  ),
  true,
);
assert.equal(
  isInternalPiMcpToolCall({ name: "run_command", args: { CommandLine: "ls" } }, "pi"),
  false,
);

const piTools: Tool[] = [
  {
    name: "read",
    description: "Read a file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "google_search",
    description: "Web search (omitted from ACP bridge so agy uses native search_web)",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: "generate_image",
    description: "Image gen (omitted from ACP bridge so agy uses native image-generator)",
    parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
  },
];
assert.deepEqual(
  filterPiToolsForAcpBridge(piTools).map((t) => t.name),
  ["read"],
  "google_search and generate_image are omitted from ACP bridge to avoid nested ACP sessions",
);

const bridgeManager = new AcpSessionManager({
  clientOptions: { binary: process.execPath, args: ["-e", MCP_TOOL_SERVER] },
});
try {
  // Turn 1: yields thinking + real Pi toolCall (stopReason: "toolUse")
  const turn1Ctx: Context = {
    tools: piTools,
    messages: [{ role: "user", content: "Read package.json", timestamp: 1 }],
  };
  const turn1Res = await streamAntigravityAcp(mockModel, turn1Ctx, undefined, bridgeManager).result();
  assert.equal(turn1Res.stopReason, "toolUse");
  assert.equal(turn1Res.content[0]?.type, "thinking");
  const tc = turn1Res.content.find((b) => b.type === "toolCall");
  assert.ok(tc && tc.type === "toolCall");
  assert.equal(tc.name, "read");
  assert.deepEqual(tc.arguments, { path: "package.json" });

  // Turn 2: Pi executes `read` and feeds `toolResult` back -> ACP completes Turn 2
  const turn2Ctx: Context = {
    tools: piTools,
    messages: [
      ...turn1Ctx.messages,
      turn1Res,
      {
        role: "toolResult",
        toolCallId: tc.id,
        toolName: "read",
        content: [{ type: "text", text: '{"version":"0.16.0"}' }],
        isError: false,
        timestamp: 2,
      },
    ],
  };
  const turn2Res = await streamAntigravityAcp(mockModel, turn2Ctx, undefined, bridgeManager).result();
  assert.equal(turn2Res.stopReason, "stop");
  assert.equal(turn2Res.content[0]?.type, "thinking");
  const finalText = turn2Res.content.find((b) => b.type === "text");
  assert.ok(finalText && finalText.type === "text");
  assert.equal(finalText.text, 'hasRead=true;content={"version":"0.16.0"}');
  assert.equal(bridgeManager.getSnapshot().piToolsBridged, 1);
} finally {
  await bridgeManager.shutdown();
}

console.log("acp stream, ui bridge & Pi MCP tool loop tests: passed");
