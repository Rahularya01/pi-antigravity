import assert from "node:assert/strict";
import {
  isContextOverflow,
  type Api,
  type Context,
  type Model,
  type Tool,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  AcpSessionManager,
  buildPriorContextHandoff,
  filterPiToolsForAcpBridge,
  isInternalPiMcpToolCall,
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

const overflowCases = {
  OVERFLOW_WITH_CACHE_WRITE: {
    used: 215_000,
    usage: {
      inputTokens: 20_000,
      cachedReadTokens: 600_000,
      cachedWriteTokens: 300_000,
      outputTokens: 40_000,
    },
  },
  OVERFLOW_WITH_LONG_OUTPUT: {
    used: 210_000,
    usage: { inputTokens: 600_000, outputTokens: 240_000 },
  },
};

// 5. End-to-end Pi MCP tool loop bridge:
//    Mock ACP server receives `mcpServers: [{ type: "http", name: "pi", url, headers }]`,
//    calls `tools/call` on Pi's loopback MCP server mid-prompt, Pi executes the tool natively
//    and passes `toolResult` on Turn 2, and ACP resumes to finish the final response!
const MCP_TOOL_SERVER = `
let buf = "";
let piServer = null;
const overflowCases = ${JSON.stringify(overflowCases)};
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
        const promptText = (msg.params.prompt || []).map((p) => p.text || "").join("\\n");
        const overflow = overflowCases[promptText];
        if (!promptText.includes("NO_USAGE_UPDATE")) {
          send({
            jsonrpc: "2.0", method: "session/update",
            params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: overflow?.used ?? 280000, size: overflow ? 200000 : 1048576 } },
          });
        }
        send({
          jsonrpc: "2.0", id: msg.id,
          result: { stopReason: "end_turn", usage: overflow?.usage ?? { inputTokens: 136000, cachedReadTokens: 3400000, outputTokens: 20000, thoughtTokens: 320000, totalTokens: 3876000 } },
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

const pricedModel: Model<Api> = {
  ...mockModel,
  cost: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
};

const bridgeManager = new AcpSessionManager({
  clientOptions: { binary: process.execPath, args: ["-e", MCP_TOOL_SERVER] },
});
try {
  // Turn 1: yields thinking + real Pi toolCall (stopReason: "toolUse")
  const turn1Ctx: Context = {
    tools: piTools,
    messages: [{ role: "user", content: "Read package.json", timestamp: 1 }],
  };
  const turn1Res = await streamAntigravityAcp(pricedModel, turn1Ctx, undefined, bridgeManager).result();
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
  const turn2Res = await streamAntigravityAcp(pricedModel, turn2Ctx, undefined, bridgeManager).result();
  assert.equal(turn2Res.stopReason, "stop");
  assert.equal(turn2Res.content[0]?.type, "thinking");
  const finalText = turn2Res.content.find((b) => b.type === "text");
  assert.ok(finalText && finalText.type === "text");
  assert.equal(finalText.text, 'hasRead=true;content={"version":"0.16.0"}');
  assert.equal(bridgeManager.getSnapshot().piToolsBridged, 1);

  // Cumulative multi-round usage is normalized to live `usage_update.used`,
  // while raw per-turn counts still drive cost calculation.
  assert.equal(turn2Res.usage.totalTokens, 280000);
  assert.ok(turn2Res.usage.input + turn2Res.usage.cacheRead <= 280000);
  assert.equal(isContextOverflow(turn2Res, 1_048_576), false);
  assert.ok(
    turn2Res.usage.cacheRead > turn2Res.usage.input * 10,
    "proportional scaling preserves cache-read dominance",
  );
  const expectedRawCost = (136000 * 2 + 3400000 * 0.2 + 340000 * 12) / 1_000_000;
  assert.ok(
    Math.abs(turn2Res.usage.cost.total - expectedRawCost) < 1e-6,
    `raw per-turn cost is preserved (got ${turn2Res.usage.cost.total}, expected ${expectedRawCost})`,
  );

  // Multi-round fallback when `usage_update` is omitted divides by total rounds.
  const noUpdateTurn1Ctx: Context = {
    tools: piTools,
    messages: [
      ...turn2Ctx.messages,
      turn2Res,
      { role: "user", content: "NO_USAGE_UPDATE read again", timestamp: 3 },
    ],
  };
  const noUpdateTurn1Res = await streamAntigravityAcp(
    pricedModel,
    noUpdateTurn1Ctx,
    undefined,
    bridgeManager,
  ).result();
  const tc2 = noUpdateTurn1Res.content.find((b) => b.type === "toolCall");
  assert.ok(tc2 && tc2.type === "toolCall");
  const noUpdateTurn2Res = await streamAntigravityAcp(
    pricedModel,
    {
      tools: piTools,
      messages: [
        ...noUpdateTurn1Ctx.messages,
        noUpdateTurn1Res,
        {
          role: "toolResult",
          toolCallId: tc2.id,
          toolName: "read",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 4,
        },
      ],
    },
    undefined,
    bridgeManager,
  ).result();
  assert.equal(noUpdateTurn2Res.usage.totalTokens, Math.round(3876000 / 2));

  // Two-round usage above the window still signals overflow, even when cache
  // writes or long output leave the normalized input + cache read below it.
  const overflowModel = { ...pricedModel, contextWindow: 200_000 };
  for (const [prompt, { used }] of Object.entries(overflowCases)) {
    const ctx: Context = {
      tools: piTools,
      messages: [{ role: "user", content: prompt, timestamp: 1 }],
    };
    const toolRound = await streamAntigravityAcp(
      overflowModel,
      ctx,
      undefined,
      bridgeManager,
    ).result();
    const toolCall = toolRound.content.find((b) => b.type === "toolCall");
    assert.ok(toolCall && toolCall.type === "toolCall");
    const res = await streamAntigravityAcp(
      overflowModel,
      {
        ...ctx,
        messages: [
          ...ctx.messages,
          toolRound,
          {
            role: "toolResult",
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content: [{ type: "text", text: "ok" }],
            isError: false,
            timestamp: 2,
          },
        ],
      },
      undefined,
      bridgeManager,
    ).result();
    const promptTokens = res.usage.input + res.usage.cacheRead;
    assert.equal(res.usage.totalTokens, used, prompt);
    assert.ok(promptTokens > overflowModel.contextWindow && promptTokens <= used, prompt);
    assert.equal(isContextOverflow(res, overflowModel.contextWindow), true, prompt);
  }
} finally {
  await bridgeManager.shutdown();
}

// 6. Zero-Pi-round built-in tool turn (e.g. search_web) with cumulative usage > usage_update.used
const BUILTIN_TOOL_USAGE_SERVER = `
let buf = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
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
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "builtin-s1", configOptions: [] } });
    } else if (msg.method === "session/close" || msg.method === "session/set_model") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      const sid = msg.params.sessionId;
      const promptText = (msg.params.prompt || []).map((p) => p.text || "").join("\\n");
      let used = 233540;
      let usage = {
        inputTokens: 150000,
        cachedReadTokens: 9600000,
        outputTokens: 30000,
        thoughtTokens: 60000,
        totalTokens: 9840000,
      };
      if (promptText === "MISSING_USAGE") {
        used = 54_321;
        usage = undefined;
      } else if (promptText === "PARTIAL_USAGE") {
        used = 54_321;
        usage = { outputTokens: 100 };
      } else if (promptText === "SINGLE_ROUND_USAGE") {
        used = 100_000;
        usage = {
          inputTokens: 10_000,
          cachedReadTokens: 80_000,
          outputTokens: 10_000,
          thoughtTokens: 20_000,
          totalTokens: 120_000,
        };
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "usage_update", used, size: 1048576 } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Searched with built-in tools." } } },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage },
      });
    }
  }
});
`;

const builtinUsageManager = new AcpSessionManager({
  clientOptions: { binary: process.execPath, args: ["-e", BUILTIN_TOOL_USAGE_SERVER] },
});
try {
  const builtinRes = await streamAntigravityAcp(
    pricedModel,
    { messages: [{ role: "user", content: "Search for docs", timestamp: 1 }] },
    undefined,
    builtinUsageManager,
  ).result();
  assert.equal(builtinRes.stopReason, "stop");
  assert.equal(builtinRes.usage.totalTokens, 233540);
  assert.ok(builtinRes.usage.input + builtinRes.usage.cacheRead <= 233540);
  assert.ok(builtinRes.usage.cacheRead > 200000);
  const expectedBuiltinCost = (150000 * 2 + 9600000 * 0.2 + 90000 * 12) / 1_000_000;
  assert.ok(Math.abs(builtinRes.usage.cost.total - expectedBuiltinCost) < 1e-6);

  const missingUsageRes = await streamAntigravityAcp(
    pricedModel,
    { messages: [{ role: "user", content: "MISSING_USAGE", timestamp: 1 }] },
    undefined,
    builtinUsageManager,
  ).result();
  assert.deepEqual(missingUsageRes.usage, {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 54_321,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  assert.equal(isContextOverflow(missingUsageRes, pricedModel.contextWindow), false);

  const partialUsageRes = await streamAntigravityAcp(
    pricedModel,
    { messages: [{ role: "user", content: "PARTIAL_USAGE", timestamp: 1 }] },
    undefined,
    builtinUsageManager,
  ).result();
  assert.equal(partialUsageRes.usage.totalTokens, 54_321);
  assert.equal(partialUsageRes.usage.input, 0);
  assert.equal(partialUsageRes.usage.cacheRead, 0);
  assert.equal(partialUsageRes.usage.cacheWrite, 0);
  assert.equal(partialUsageRes.usage.output, 100);
  const expectedPartialCost = (100 * 12) / 1_000_000;
  assert.ok(Math.abs(partialUsageRes.usage.cost.total - expectedPartialCost) < 1e-6);

  const singleRoundRes = await streamAntigravityAcp(
    pricedModel,
    { messages: [{ role: "user", content: "SINGLE_ROUND_USAGE", timestamp: 1 }] },
    undefined,
    builtinUsageManager,
  ).result();
  assert.equal(singleRoundRes.usage.totalTokens, 100_000);
  assert.equal(singleRoundRes.usage.input, 10_000);
  assert.equal(singleRoundRes.usage.cacheRead, 80_000);
  assert.equal(singleRoundRes.usage.output, 30_000);
  const expectedSingleRoundCost = (10_000 * 2 + 80_000 * 0.2 + 30_000 * 12) / 1_000_000;
  assert.ok(Math.abs(singleRoundRes.usage.cost.total - expectedSingleRoundCost) < 1e-6);
} finally {
  await builtinUsageManager.shutdown();
}

console.log("acp stream, ui bridge & Pi MCP tool loop tests: passed");
