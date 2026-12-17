import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import type { Api, Context, Model, Tool } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  AcpSessionManager,
  buildPriorContextHandoff,
  filterPiToolsForAcpBridge,
  isInternalPiMcpToolCall,
  streamAntigravityAcp,
} from "../src/acp/index.js";
import { ANTIGRAVITY_API } from "../src/types/types.js";

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for: ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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

  // 4. Abort signal sends session/cancel and terminates stream as aborted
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

  // 4b. options.onPayload is awaited before ACP prompt dispatch and honors abort while waiting
  let onPayloadCalls = 0;
  let seenPayload: unknown = "unset";
  const gatedAc = new AbortController();
  const gatedRes = await streamAntigravityAcp(
    mockModel,
    {
      messages: [...ctx5.messages, res5, { role: "user", content: "GATED_TURN", timestamp: 8 }],
    },
    {
      signal: gatedAc.signal,
      onPayload: async (payload) => {
        onPayloadCalls += 1;
        seenPayload = payload;
        await new Promise((r) => setTimeout(r, 15));
      },
    },
    manager,
  ).result();
  assert.equal(gatedRes.stopReason, "stop");
  assert.equal(onPayloadCalls, 1, "expected onPayload to run once before ACP prompt");
  assert.equal(seenPayload, undefined, "expected ACP onPayload to pass undefined payload");
  await new Promise((r) => setImmediate(r));
  assert.equal(
    getEventListeners(gatedAc.signal, "abort").length,
    0,
    "expected temporary abort listener removed after successful gated turn",
  );

  const abortController = new AbortController();
  const abortedDuringHook = await streamAntigravityAcp(
    mockModel,
    {
      messages: [
        ...ctx5.messages,
        res5,
        { role: "user", content: "GATED_TURN", timestamp: 8 },
        gatedRes,
        { role: "user", content: "ABORTED_IN_HOOK", timestamp: 9 },
      ],
    },
    {
      signal: abortController.signal,
      onPayload: async () => {
        abortController.abort();
      },
    },
    manager,
  ).result();
  assert.equal(
    abortedDuringHook.stopReason,
    "aborted",
    "expected abort during onPayload wait to abort turn",
  );

  let calledOnPreAborted = false;
  const preAborted = new AbortController();
  preAborted.abort();
  const preAbortedRes = await streamAntigravityAcp(
    mockModel,
    {
      messages: [
        ...ctx5.messages,
        res5,
        { role: "user", content: "GATED_TURN", timestamp: 8 },
        gatedRes,
        { role: "user", content: "PRE_ABORTED", timestamp: 10 },
      ],
    },
    {
      signal: preAborted.signal,
      onPayload: async () => {
        calledOnPreAborted = true;
      },
    },
    manager,
  ).result();
  assert.equal(preAbortedRes.stopReason, "aborted");
  assert.equal(
    calledOnPreAborted,
    false,
    "expected pre-aborted signal to skip onPayload invocation",
  );

  // Abort while onPayload remains pending: ends promptly without waiting and suppresses late rejection
  const pendingHookUnhandled: unknown[] = [];
  const onPendingUnhandled = (reason: unknown) => {
    pendingHookUnhandled.push(reason);
  };
  process.on("unhandledRejection", onPendingUnhandled);
  try {
    const pendingAbortAc = new AbortController();
    let rejectPendingHook!: (err: Error) => void;
    const pendingHook = new Promise<void>((_resolve, reject) => {
      rejectPendingHook = reject;
    });
    const pendingStream = streamAntigravityAcp(
      mockModel,
      {
        messages: [
          ...ctx5.messages,
          res5,
          { role: "user", content: "GATED_TURN", timestamp: 8 },
          gatedRes,
          { role: "user", content: "PENDING_HOOK_ABORT", timestamp: 11 },
        ],
      },
      {
        signal: pendingAbortAc.signal,
        onPayload: () => pendingHook,
      },
      manager,
    );
    setTimeout(() => pendingAbortAc.abort(), 15);
    const pendingRes = await withTimeout(
      pendingStream.result(),
      "abort while onPayload stays pending",
    );
    assert.equal(pendingRes.stopReason, "aborted");
    assert.equal(pendingRes.content.length, 0);
    rejectPendingHook(new Error("late hook failure"));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      pendingHookUnhandled.length,
      0,
      "expected no unhandledRejection from late hook rejection after abort",
    );
  } finally {
    process.removeListener("unhandledRejection", onPendingUnhandled);
  }

  // Hook that aborts synchronously and then stays pending must not hang
  const syncAbortAc = new AbortController();
  const syncAbortRes = await withTimeout(
    streamAntigravityAcp(
      mockModel,
      {
        messages: [
          ...ctx5.messages,
          res5,
          { role: "user", content: "GATED_TURN", timestamp: 8 },
          gatedRes,
          { role: "user", content: "SYNC_ABORT_PENDING_HOOK", timestamp: 12 },
        ],
      },
      {
        signal: syncAbortAc.signal,
        onPayload: () => {
          syncAbortAc.abort();
          return new Promise<void>(() => {});
        },
      },
      manager,
    ).result(),
    "sync abort inside pending onPayload",
  );
  assert.equal(syncAbortRes.stopReason, "aborted");
  assert.equal(syncAbortRes.content.length, 0);

  // Non-promise-returning onPayload hook resolves cleanly and removes temporary abort listener
  const nonPromiseAc = new AbortController();
  const nonPromiseRes = await streamAntigravityAcp(
    mockModel,
    {
      messages: [
        ...ctx5.messages,
        res5,
        { role: "user", content: "GATED_TURN", timestamp: 8 },
        gatedRes,
        { role: "user", content: "NON_PROMISE_HOOK", timestamp: 13 },
      ],
    },
    {
      signal: nonPromiseAc.signal,
      onPayload: () => ({ ignored: true }),
    },
    manager,
  ).result();
  assert.equal(nonPromiseRes.stopReason, "stop");
  await new Promise((r) => setImmediate(r));
  assert.equal(
    getEventListeners(nonPromiseAc.signal, "abort").length,
    0,
    "expected temporary abort listener removed after non-promise hook",
  );

  // Sync-throwing onPayload hook surfaces as normal error and removes temporary abort listener
  const syncThrowAc = new AbortController();
  const syncThrowRes = await streamAntigravityAcp(
    mockModel,
    {
      messages: [
        ...ctx5.messages,
        res5,
        { role: "user", content: "GATED_TURN", timestamp: 8 },
        gatedRes,
        nonPromiseRes,
        { role: "user", content: "SYNC_THROW_HOOK", timestamp: 14 },
      ],
    },
    {
      signal: syncThrowAc.signal,
      onPayload: () => {
        throw new Error("sync limiter failure");
      },
    },
    manager,
  ).result();
  assert.equal(syncThrowRes.stopReason, "error");
  assert.equal(syncThrowRes.errorMessage, "sync limiter failure");
  assert.equal(
    getEventListeners(syncThrowAc.signal, "abort").length,
    0,
    "expected temporary abort listener removed after sync-throwing hook",
  );
} finally {
  await manager.shutdown();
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

// 5b. Suspended tool-result continuation abort & hook-error edge cases (isolated manager per case)
async function startSuspendedTurn() {
  const mgr = new AcpSessionManager({
    clientOptions: { binary: process.execPath, args: ["-e", MCP_TOOL_SERVER] },
  });
  const turn1Ctx: Context = {
    tools: piTools,
    messages: [{ role: "user", content: "Read package.json", timestamp: 1 }],
  };
  const turn1Res = await streamAntigravityAcp(mockModel, turn1Ctx, undefined, mgr).result();
  assert.equal(turn1Res.stopReason, "toolUse");
  const tc = turn1Res.content.find((b) => b.type === "toolCall");
  assert.ok(tc && tc.type === "toolCall");
  const turn = mgr.getActiveTurn();
  assert.ok(turn, "expected active suspended turn after toolUse");
  assert.equal(turn.suspendedCalls.size, 1, "expected 1 suspended MCP call");
  const continuationCtx: Context = {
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
  return { mgr, continuationCtx, turn };
}

// 5b-1. Pre-aborted continuation skips onPayload and cancels the suspended turn
{
  const { mgr, continuationCtx, turn } = await startSuspendedTurn();
  try {
    let hookCalled = false;
    const preAbortedAc = new AbortController();
    preAbortedAc.abort();
    const res = await streamAntigravityAcp(
      mockModel,
      continuationCtx,
      {
        signal: preAbortedAc.signal,
        onPayload: async () => {
          hookCalled = true;
        },
      },
      mgr,
    ).result();
    assert.equal(res.stopReason, "aborted");
    assert.equal(hookCalled, false);
    assert.equal(mgr.getActiveTurn(), undefined, "expected suspended turn cancelled on pre-abort");
    assert.equal(turn.suspendedCalls.size, 0, "expected suspended MCP calls cleared on pre-abort");
  } finally {
    await mgr.shutdown();
  }
}

// 5b-2. Abort while onPayload stays pending on continuation cancels the suspended turn promptly
{
  const { mgr, continuationCtx, turn } = await startSuspendedTurn();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const abortAc = new AbortController();
    let rejectPending!: (err: Error) => void;
    const pendingHook = new Promise<void>((_resolve, reject) => {
      rejectPending = reject;
    });
    const stream = streamAntigravityAcp(
      mockModel,
      continuationCtx,
      {
        signal: abortAc.signal,
        onPayload: () => pendingHook,
      },
      mgr,
    );
    setTimeout(() => abortAc.abort(), 15);
    const res = await withTimeout(stream.result(), "abort pending onPayload on continuation");
    assert.equal(res.stopReason, "aborted");
    assert.equal(mgr.getActiveTurn(), undefined, "expected suspended turn cancelled during hook");
    assert.equal(turn.suspendedCalls.size, 0, "expected suspended MCP calls cleared during hook");
    rejectPending(new Error("late continuation hook error"));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, "expected no unhandledRejection after continuation abort");
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
    await mgr.shutdown();
  }
}

// 5b-3a. Abort-aware onPayload rejecting asynchronously on abort cancels the suspended turn
{
  const { mgr, continuationCtx, turn } = await startSuspendedTurn();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const abortAc = new AbortController();
    const stream = streamAntigravityAcp(
      mockModel,
      continuationCtx,
      {
        signal: abortAc.signal,
        onPayload: () =>
          new Promise<void>((_resolve, reject) => {
            abortAc.signal.addEventListener(
              "abort",
              () => reject(new Error("limiter cancelled")),
              { once: true },
            );
          }),
      },
      mgr,
    );
    setTimeout(() => abortAc.abort(), 15);
    const res = await withTimeout(stream.result(), "abort-aware onPayload rejecting on abort");
    assert.equal(res.stopReason, "aborted");
    assert.equal(res.errorMessage, "Antigravity ACP request aborted");
    assert.equal(mgr.getActiveTurn(), undefined);
    assert.equal(turn.suspendedCalls.size, 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled.length, 0);
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
    await mgr.shutdown();
  }
}

// 5b-3b. Abort-aware onPayload that aborts and throws immediately routes through local catch to cancel
{
  const { mgr, continuationCtx, turn } = await startSuspendedTurn();
  try {
    const abortAc = new AbortController();
    const res = await streamAntigravityAcp(
      mockModel,
      continuationCtx,
      {
        signal: abortAc.signal,
        onPayload: async () => {
          abortAc.abort();
          throw new Error("limiter cancelled");
        },
      },
      mgr,
    ).result();
    assert.equal(res.stopReason, "aborted");
    assert.equal(res.errorMessage, "Antigravity ACP request aborted");
    assert.equal(mgr.getActiveTurn(), undefined);
    assert.equal(turn.suspendedCalls.size, 0);
  } finally {
    await mgr.shutdown();
  }
}

// 5b-4. Negative case: non-aborted onPayload rejection leaves continuation turn active & resumable
{
  const { mgr, continuationCtx, turn } = await startSuspendedTurn();
  try {
    const signalAc = new AbortController();
    const errRes = await streamAntigravityAcp(
      mockModel,
      continuationCtx,
      {
        signal: signalAc.signal,
        onPayload: async () => {
          throw new Error("rate limiter unavailable");
        },
      },
      mgr,
    ).result();
    assert.equal(errRes.stopReason, "error");
    assert.equal(errRes.errorMessage, "rate limiter unavailable");
    assert.equal(
      getEventListeners(signalAc.signal, "abort").length,
      0,
      "expected temporary abort listener removed after async hook rejection",
    );
    assert.equal(mgr.getActiveTurn(), turn, "expected non-aborted hook error to keep turn active");
    assert.equal(turn.suspendedCalls.size, 1, "expected suspended MCP call kept for retry");

    // Retry without hook error resumes and completes the suspended turn
    const retryRes = await streamAntigravityAcp(mockModel, continuationCtx, undefined, mgr).result();
    assert.equal(retryRes.stopReason, "stop");
    const retryText = retryRes.content.find((b) => b.type === "text");
    assert.ok(retryText && retryText.type === "text");
    assert.equal(retryText.text, 'hasRead=true;content={"version":"0.16.0"}');
  } finally {
    await mgr.shutdown();
  }
}

console.log("acp stream, ui bridge & Pi MCP tool loop tests: passed");
