import assert from "node:assert/strict";
import type { Api, Context, Model, Tool } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  AcpSessionManager,
  buildHeadlessNativeToolRecoveryPrompt,
  buildPriorContextHandoff,
  filterPiToolsForAcpBridge,
  isInternalPiMcpToolCall,
  resolveBridgedPiToolForNativeCall,
  streamAntigravityAcp,
} from "../src/acp/index.js";
import { ANTIGRAVITY_API } from "../src/types/types.js";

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

// 6. Pure helpers for headless native-tool denial recovery
assert.equal(
  resolveBridgedPiToolForNativeCall({ name: "edit_file", kind: "edit" }, new Set(["read", "edit"])),
  "edit",
);
assert.equal(
  resolveBridgedPiToolForNativeCall(
    { name: "write_file", kind: "edit" },
    new Set(["read", "write"]),
  ),
  "write",
);
assert.equal(
  resolveBridgedPiToolForNativeCall(
    { name: "run_command", kind: "execute" },
    new Set(["read", "edit"]),
  ),
  undefined,
);
const recPrompt = buildHeadlessNativeToolRecoveryPrompt(
  [
    { name: "edit_file", kind: "edit" },
    { name: "run_command", kind: "execute" },
  ],
  ["read", "edit"],
  "pi",
);
assert.match(recPrompt, /ToolName="edit"/);
assert.match(recPrompt, /run_command.*not allowed/);

// 7. Headless native-tool denial in-session recovery:
//    Mock ACP server calls Pi MCP `read`, then attempts built-in `edit_file` (which triggers
//    headless auto-cancel -> silent empty `end_turn`). `pi-antigravity` recovers in the SAME
//    sessionId so prompt cache stays warm, steering the model to call Pi MCP `edit` instead.
const HEADLESS_RECOVERY_SERVER = `
let buf = "";
let piServer = null;
let pendingPerm = null;
let promptCount = 0;
let sessionCount = 0;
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
      sessionCount += 1;
      piServer = (msg.params.mcpServers || []).find((s) => s.name === "pi");
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "rec-s-" + sessionCount, configOptions: [] } });
    } else if (msg.method === "session/close" || msg.method === "session/set_model") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      promptCount += 1;
      const sid = msg.params.sessionId;
      const text = (msg.params.prompt || []).map((b) => b.text || "").join("\\n");
      if (text.includes("ALWAYS_DENY")) {
        pendingPerm = { promptId: msg.id, sid, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
        send({
          jsonrpc: "2.0",
          id: "perm-" + promptCount,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "native-w-" + promptCount, name: "write_file", kind: "edit" },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        continue;
      }
      if (promptCount === 1) {
        (async () => {
          await callPiMcp("tools/call", { name: "read", arguments: { path: "kernel.cpp" } }, 10);
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Ready to edit." } } },
          });
          pendingPerm = { promptId: msg.id, sid, usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, totalTokens: 160 } };
          send({
            jsonrpc: "2.0",
            id: "perm-1",
            method: "session/request_permission",
            params: {
              sessionId: sid,
              toolCall: { toolCallId: "native-e-1", name: "edit_file", kind: "edit" },
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "deny", name: "Deny", kind: "reject_once" },
              ],
            },
          });
        })().catch((err) => send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err) } }));
      } else if (text.includes('ToolName="edit"')) {
        (async () => {
          const editRes = await callPiMcp("tools/call", { name: "edit", arguments: { path: "kernel.cpp", patch: "ok" } }, 11);
          const editText = editRes.result?.content?.[0]?.text || "";
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "recovered:sessions=" + sessionCount + ";prompts=" + promptCount + ";edit=" + editText },
              },
            },
          });
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 10, cachedReadTokens: 120, totalTokens: 160 } },
          });
        })().catch((err) => send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err) } }));
      } else {
        // Fallback for ALWAYS_DENY recovery prompts: keep attempting native write_file -> empty end_turn
        pendingPerm = { promptId: msg.id, sid, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
        send({
          jsonrpc: "2.0",
          id: "perm-" + promptCount,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "native-w-" + promptCount, name: "write_file", kind: "edit" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        });
      }
    } else if (pendingPerm && typeof msg.id === "string" && msg.id.startsWith("perm-")) {
      const p = pendingPerm;
      pendingPerm = null;
      // Mirror real agy acp behavior: immediately finish with empty end_turn after permission cancel/deny.
      send({ jsonrpc: "2.0", id: p.promptId, result: { stopReason: "end_turn", usage: p.usage } });
    }
  }
});
`;

const editTools: Tool[] = [
  {
    name: "read",
    description: "Read a file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "edit",
    description: "Edit a file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, patch: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "write",
    description: "Write a file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
];

const recoveryManager = new AcpSessionManager({
  clientOptions: { binary: process.execPath, args: ["-e", HEADLESS_RECOVERY_SERVER] },
  autoApprove: false,
});
recoveryManager.ui.setContext({ ...mockCtx, hasUI: false });
try {
  // Turn 1: Pi receives `read` tool call
  const rCtx1: Context = {
    tools: editTools,
    messages: [{ role: "user", content: "Patch kernel.cpp", timestamp: 1 }],
  };
  const rRes1 = await streamAntigravityAcp(mockModel, rCtx1, undefined, recoveryManager).result();
  assert.equal(rRes1.stopReason, "toolUse");
  const readCall = rRes1.content.find((b) => b.type === "toolCall");
  assert.ok(readCall && readCall.type === "toolCall" && readCall.name === "read");

  // Turn 2: Pi returns `read` toolResult -> server tries built-in `edit_file` (headless denied ->
  // silent empty end_turn) -> pi-antigravity recovers in-session -> server calls Pi MCP `edit`!
  const rCtx2: Context = {
    tools: editTools,
    messages: [
      ...rCtx1.messages,
      rRes1,
      {
        role: "toolResult",
        toolCallId: readCall.id,
        toolName: "read",
        content: [{ type: "text", text: "int x = 1;" }],
        isError: false,
        timestamp: 2,
      },
    ],
  };
  const rRes2 = await streamAntigravityAcp(mockModel, rCtx2, undefined, recoveryManager).result();
  assert.equal(rRes2.stopReason, "toolUse", "headless denial recovers into Pi MCP edit toolCall");
  const editCall = rRes2.content.find((b) => b.type === "toolCall");
  assert.ok(editCall && editCall.type === "toolCall" && editCall.name === "edit");
  assert.equal(recoveryManager.getSnapshot().sessionId, "rec-s-1", "reuses same ACP sessionId");

  // Turn 3: Pi returns `edit` toolResult -> ACP finishes cleanly with summed usage
  const rCtx3: Context = {
    tools: editTools,
    messages: [
      ...rCtx2.messages,
      rRes2,
      {
        role: "toolResult",
        toolCallId: editCall.id,
        toolName: "edit",
        content: [{ type: "text", text: "applied" }],
        isError: false,
        timestamp: 3,
      },
    ],
  };
  const rRes3 = await streamAntigravityAcp(mockModel, rCtx3, undefined, recoveryManager).result();
  assert.equal(rRes3.stopReason, "stop");
  const rText = rRes3.content.find((b) => b.type === "text");
  assert.ok(rText && rText.type === "text");
  assert.equal(rText.text, "recovered:sessions=1;prompts=2;edit=applied");
  assert.equal(rRes3.usage.input, 130);
  assert.equal(rRes3.usage.output, 30);
  assert.equal(rRes3.usage.cacheRead, 160);

  // 8. Exhausted recovery retries surface explicit error instead of silent empty stop
  const rCtx4: Context = {
    tools: editTools,
    messages: [...rCtx3.messages, rRes3, { role: "user", content: "ALWAYS_DENY", timestamp: 4 }],
  };
  const rRes4 = await streamAntigravityAcp(mockModel, rCtx4, undefined, recoveryManager).result();
  assert.equal(rRes4.stopReason, "error");
  assert.match(rRes4.errorMessage ?? "", /headless permission denial.*write_file/i);
} finally {
  await recoveryManager.shutdown();
}

// 9. Interactive user cancellation must NOT trigger automatic headless recovery
const interactiveCancelManager = new AcpSessionManager({
  clientOptions: { binary: process.execPath, args: ["-e", HEADLESS_RECOVERY_SERVER] },
  autoApprove: false,
});
interactiveCancelManager.ui.setContext({
  ...mockCtx,
  hasUI: true,
  ui: {
    ...mockCtx.ui,
    select: async () => undefined,
  },
});
try {
  const iCtx: Context = {
    tools: editTools,
    messages: [{ role: "user", content: "ALWAYS_DENY", timestamp: 1 }],
  };
  const iRes = await streamAntigravityAcp(mockModel, iCtx, undefined, interactiveCancelManager).result();
  assert.equal(iRes.stopReason, "stop", "interactive user cancellation is respected without recovery");
} finally {
  await interactiveCancelManager.shutdown();
}

console.log("acp stream, ui bridge & Pi MCP tool loop tests: passed");
