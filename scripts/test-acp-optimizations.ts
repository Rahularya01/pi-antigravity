import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Message, Model, Tool } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  AcpHost,
  AcpSessionManager,
  PiMcpToolBridge,
  buildTurnCheckpoints,
  classifyImageFailure,
  computeBridgeServerName,
  decidePiSessionSync,
  enforcePromptAttachmentLimits,
  escapeLeadingSlash,
  explainAcpError,
  extractUserFacingArtifactText,
  findBrainGeneratedImage,
  formatAgyUsageOutput,
  generateAcpImage,
  isInternalPiMcpToolCall,
  parseAgyAccountHash,
  shortMcpToolName,
  streamAntigravityAcp,
  type AcpPromptBlock,
} from "../src/acp/index.js";
import { inspectPersistedAcpSession } from "../src/index.js";
import { getCurrentAntigravityCatalog } from "../src/models/index.js";
import { ANTIGRAVITY_API } from "../src/types/types.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
  "base64",
);

const testModel: Model<Api> = {
  id: "gemini-3.8-flash",
  name: "Gemini 3.8 Flash",
  api: ANTIGRAVITY_API,
  provider: "antigravity",
  baseUrl: "https://antigravity.google",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },
  contextWindow: 1_048_576,
  maxTokens: 65_536,
};

const piTools: Tool[] = [
  {
    name: "read",
    description: "Read a file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "very_long_custom_extension_tool_name_that_exceeds_sixty_four_characters_total",
    description: "Long tool name",
    parameters: { type: "object", properties: { value: { type: "string" } } },
  },
];

// --- 1. Wave 1: Eager MCP tools (`alwaysLoad`), short names, toolSummary strip, Origin CSRF block, ping ---
{
  const bridge = new PiMcpToolBridge("pi");
  bridge.setTools(piTools);
  const url = await bridge.start();
  try {
    await bridge.check();

    const acpServer = bridge.toAcpMcpServer();
    assert.ok(acpServer && "url" in acpServer);
    const authHeader = acpServer.headers[0]?.value ?? "";

    // Origin header must be rejected with 403 (browser CSRF / DNS-rebinding guard)
    const originRes = await fetch(url, {
      method: "POST",
      headers: { Authorization: authHeader, Origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(originRes.status, 403);

    // tools/list returns _meta["antigravity/alwaysLoad"]: true and safe <= 64-char names
    const listRes = await fetch(url, {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const listBody = (await listRes.json()) as {
      result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
    };
    assert.equal(listBody.result.tools.length, 2);
    for (const tool of listBody.result.tools) {
      assert.equal(tool._meta?.["antigravity/alwaysLoad"], true);
      assert.ok(`mcp_pi_${tool.name}`.length <= 64);
    }

    // Shortened tool name maps back to original Pi tool name and strips undeclared toolSummary
    const longShortName = shortMcpToolName(piTools[1].name, "pi");
    assert.ok(longShortName.length <= 57);
    let capturedName = "";
    let capturedArgs: Record<string, unknown> = {};
    bridge.setToolCallHandler((call) => {
      capturedName = call.name;
      capturedArgs = call.arguments;
      call.resolve({ content: [{ type: "text", text: "ok" }] });
    });
    const callRes = await fetch(url, {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: longShortName,
          arguments: { value: "hello", toolSummary: "synthetic summary" },
        },
      }),
    });
    assert.equal(callRes.status, 200);
    assert.equal(capturedName, piTools[1].name);
    assert.deepEqual(capturedArgs, { value: "hello" });

    assert.equal(isInternalPiMcpToolCall({ name: "mcp_pi_read" }, "pi"), true);
    assert.equal(isInternalPiMcpToolCall({ name: "mcp_other_read" }, "pi"), false);
    assert.equal(computeBridgeServerName("pi", "a,b", "a,b"), "pi");
    assert.match(computeBridgeServerName("pi", "a,b,c", "a,b"), /^pi_[0-9a-f]{8}$/);
  } finally {
    await bridge.stop();
  }
}

// --- 2. Wave 1: Prompt safety guards, attachment limits, artifact extraction, error explainer ---
{
  const escaped = escapeLeadingSlash([{ type: "text", text: "/etc/hosts check" }]);
  assert.equal(escaped[0].type, "text");
  assert.equal(escaped[0].text, "User message: /etc/hosts check");

  const allowedSlash = escapeLeadingSlash([{ type: "text", text: "/plan refactor" }], true);
  assert.equal(allowedSlash[0].type, "text");
  assert.equal(allowedSlash[0].text, "/plan refactor");

  const huge = Buffer.alloc(128, 1).toString("base64");
  const blocks: AcpPromptBlock[] = [
    { type: "image", mimeType: "image/png", data: huge },
    { type: "text", text: "middle" },
    { type: "image", mimeType: "image/png", data: huge },
  ];
  const capped = enforcePromptAttachmentLimits(blocks, 200, 150);
  assert.equal(capped[0].type, "text", "oldest attachment is dropped first when total exceeds cap");
  assert.equal(capped[2].type, "image", "newest attachment is preserved");

  const overSingle = enforcePromptAttachmentLimits(blocks, 50, 500);
  assert.equal(overSingle[0].type, "text");
  assert.match(overSingle[0].text, /20 MiB/);

  assert.equal(
    extractUserFacingArtifactText({
      rawInput: {
        ArtifactMetadata: { UserFacing: true },
        Content: "# Plan\n- Step 1",
      },
    }),
    "# Plan\n- Step 1",
  );
  assert.equal(
    extractUserFacingArtifactText({
      rawInput: { ArtifactMetadata: { UserFacing: false }, Content: "internal" },
    }),
    undefined,
  );

  assert.match(explainAcpError(new Error("429 RESOURCE_EXHAUSTED")).message, /\/antigravity-usage/);
  assert.match(explainAcpError(new Error("401 unauthenticated")).message, /agy login/);
  assert.match(
    explainAcpError(new Error("stalled: no activity")).message,
    /\/antigravity-acp restart/,
  );
  assert.match(explainAcpError(new Error("CLI not found on PATH")).message, /\/antigravity-doctor/);
}

// --- 3. Wave 1: 165s tool-park turn splitting + plan artifact surfacing + observed context window ---
{
  const PARK_AND_ARTIFACT_SERVER = `
let buf = "";
let sid = "";
let piServer = null;
let promptCount = 0;
let activeCancel = null;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

async function callPiMcp(method, params, id) {
  const res = await fetch(piServer.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...Object.fromEntries(piServer.headers.map((h) => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return res.json();
}

process.stdin.on("data", (d) => {
  buf += d.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = JSON.parse(l);
    if (m.method === "initialize") {
      send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } } } });
    } else if (m.method === "session/new") {
      sid = "s-park-1";
      piServer = (m.params.mcpServers || []).find((s) => s.name === "pi");
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid, configOptions: [] } });
    } else if (m.method === "session/cancel") {
      if (activeCancel) { activeCancel(); activeCancel = null; }
    } else if (m.method === "session/close" || m.method === "session/set_model" || m.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    } else if (m.method === "session/prompt") {
      promptCount += 1;
      const text = (m.params.prompt || []).map((b) => b.text || "").join("\\n");
      if (promptCount === 1) {
        activeCancel = () => send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "cancelled" } });
        void callPiMcp("tools/call", { name: "read", arguments: { path: "slow.txt" } }, 1).catch(() => {});
      } else {
        // Continuation prompt after park timeout: surface plan artifact + live context window
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "plan-art-1",
              name: "write_file",
              rawInput: { ArtifactMetadata: { UserFacing: true }, Content: "## Implementation Plan\\nDone." },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 12000, size: 777777 } },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg-after-park",
              content: { type: "text", text: "CONTINUATION_OK:" + (text.includes("slow-result-payload") ? "got-result" : "missing") },
            },
          },
        });
        send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
      }
    }
  }
});
`;
  const parkMgr = new AcpSessionManager({
    clientOptions: { binary: process.execPath, args: ["-e", PARK_AND_ARTIFACT_SERVER] },
  });
  try {
    const t1 = await streamAntigravityAcp(
      testModel,
      { tools: piTools, messages: [{ role: "user", content: "Run slow read", timestamp: 1 }] },
      undefined,
      parkMgr,
      { toolParkMs: 60 },
    ).result();
    assert.equal(t1.stopReason, "toolUse");
    const tc = t1.content.find((b) => b.type === "toolCall");
    assert.ok(tc && tc.type === "toolCall");
    const sidBefore = parkMgr.getSnapshot().sessionId;
    assert.equal(sidBefore, "s-park-1");

    // Wait past toolParkMs so the park timer cancels the ACP prompt before 180s
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(parkMgr.getActiveTurn(), undefined);
    assert.ok(parkMgr.getParkedContinuation()?.callIds.has(tc.id));

    // Pi now returns the slow tool result -> continues seamlessly on the SAME sessionId
    const t2 = await streamAntigravityAcp(
      testModel,
      {
        tools: piTools,
        messages: [
          { role: "user", content: "Run slow read", timestamp: 1 },
          t1,
          {
            role: "toolResult",
            toolCallId: tc.id,
            toolName: "read",
            content: [{ type: "text", text: "slow-result-payload" }],
            isError: false,
            timestamp: 2,
          },
        ],
      },
      undefined,
      parkMgr,
    ).result();
    assert.equal(t2.stopReason, "stop");
    assert.equal(parkMgr.getSnapshot().sessionId, "s-park-1", "same ACP session reused after park split");
    const combinedText = t2.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    assert.ok(combinedText.includes("## Implementation Plan"), "UserFacing plan artifact surfaced");
    assert.ok(combinedText.includes("CONTINUATION_OK:got-result"), "parked tool result delivered");
    const updatedModel = getCurrentAntigravityCatalog().models.find((m) => m.id === testModel.id);
    assert.equal(updatedModel?.contextWindow, 777777, "observed usage_update.size updates catalog");
  } finally {
    await parkMgr.shutdown();
  }
}

// --- 4. Wave 2: Shared warm AcpHost multiplexing + warm() + recycle() draining ---
{
  const MULTIPLEX_SERVER = `
let buf = "";
let count = 0;
let warmed = false;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", (d) => {
  buf += d.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = JSON.parse(l);
    if (m.method === "initialize") {
      send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } } } });
    } else if (m.method === "session/resume") {
      if (m.params.sessionId === "00000000-0000-4000-8000-000000000000") {
        warmed = true;
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "not found" } });
      } else {
        send({ jsonrpc: "2.0", id: m.id, result: { sessionId: m.params.sessionId, configOptions: [] } });
      }
    } else if (m.method === "session/new") {
      count += 1;
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "mux-" + count + "-pid-" + process.pid, configOptions: [] } });
    } else if (m.method === "session/close" || m.method === "session/set_model" || m.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    } else if (m.method === "session/prompt") {
      const sid = m.params.sessionId;
      const text = (m.params.prompt || []).map((b) => b.text || "").join("");
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + sid + ":" + text + ":warm=" + warmed } } },
        });
        send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      }, 20);
    }
  }
});
`;
  const host = new AcpHost({
    cwd: process.cwd(),
    clientOptions: { binary: process.execPath, args: ["-e", MULTIPLEX_SERVER] },
  });
  const mgrA = new AcpSessionManager({ host, enablePiToolsBridge: false });
  const mgrB = new AcpSessionManager({ host, enablePiToolsBridge: false });
  try {
    await host.warm();
    assert.equal(host.getStats().starts, 1);

    const [resA, resB] = await Promise.all([
      streamAntigravityAcp(
        testModel,
        { messages: [{ role: "user", content: "alpha", timestamp: 1 }] },
        undefined,
        mgrA,
      ).result(),
      streamAntigravityAcp(
        testModel,
        { messages: [{ role: "user", content: "beta", timestamp: 1 }] },
        undefined,
        mgrB,
      ).result(),
    ]);
    assert.equal(host.getStats().starts, 1, "two concurrent sessions multiplexed on ONE agy process");
    const txtA = resA.content.find((b) => b.type === "text")?.text ?? "";
    const txtB = resB.content.find((b) => b.type === "text")?.text ?? "";
    assert.ok(txtA.includes("alpha:warm=true"));
    assert.ok(txtB.includes("beta:warm=true"));
    assert.ok(!txtA.includes("beta") && !txtB.includes("alpha"), "strict sessionId routing isolation");

    // Recycle starts a fresh process while draining old
    await host.recycle();
    const mgrC = new AcpSessionManager({ host, enablePiToolsBridge: false });
    const resC = await streamAntigravityAcp(
      testModel,
      { messages: [{ role: "user", content: "gamma", timestamp: 1 }] },
      undefined,
      mgrC,
    ).result();
    assert.equal(host.getStats().starts, 2, "recycle launched a fresh process");
    assert.ok((resC.content.find((b) => b.type === "text")?.text ?? "").includes("gamma"));
    await mgrC.shutdown();
  } finally {
    await mgrA.shutdown();
    await mgrB.shutdown();
    await host.stop();
  }
}

// --- 5. Wave 2: Native session/fork + checkpoints + fatal resume error propagation ---
{
  const FORK_SERVER = `
let buf = "";
let forkSeen = null;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", (d) => {
  buf += d.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = JSON.parse(l);
    if (m.method === "initialize") {
      send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } } } });
    } else if (m.method === "session/new") {
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "orig-1", configOptions: [] } });
    } else if (m.method === "session/resume") {
      if (m.params.sessionId === "quota-fail-sid") {
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "RESOURCE_EXHAUSTED quota exceeded" } });
      } else {
        send({ jsonrpc: "2.0", id: m.id, result: { sessionId: m.params.sessionId, configOptions: [] } });
      }
    } else if (m.method === "session/fork") {
      forkSeen = m.params._meta?.jetbrains?.air?.fork?.messageId || null;
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "forked-2", configOptions: [] } });
    } else if (m.method === "session/close" || m.method === "session/set_model" || m.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    } else if (m.method === "session/prompt") {
      const sid = m.params.sessionId;
      const msgId = sid === "orig-1" ? "msg-turn-1" : "msg-turn-fork";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: msgId, content: { type: "text", text: "sid=" + sid + ";forkMsg=" + forkSeen } } },
      });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const forkMgr = new AcpSessionManager({
    clientOptions: { binary: process.execPath, args: ["-e", FORK_SERVER] },
    enablePiToolsBridge: false,
  });
  try {
    const u1: Message = { role: "user", content: "Turn 1 prompt", timestamp: 1 };
    const r1 = await streamAntigravityAcp(testModel, { messages: [u1] }, undefined, forkMgr).result();
    assert.equal(r1.stopReason, "stop");
    const savedCheckpoints = [...forkMgr.getCheckpoints()];
    assert.equal(savedCheckpoints.length, 2);
    assert.equal(savedCheckpoints[1].messageId, "msg-turn-1");

    // Branch from Turn 1 -> calls session/fork with messageId = "msg-turn-1"
    const u2Branch: Message = { role: "user", content: "Alternate branch turn 2", timestamp: 2 };
    const rFork = await streamAntigravityAcp(
      testModel,
      { messages: [u1, r1, u2Branch] },
      undefined,
      forkMgr,
      { forkCandidate: { sessionId: "orig-1", checkpoints: savedCheckpoints } },
    ).result();
    assert.equal(rFork.stopReason, "stop");
    assert.equal(forkMgr.getSnapshot().sessionId, "forked-2");
    assert.equal(forkMgr.getSnapshot().forks, 1);
    assert.equal(
      rFork.content.find((b) => b.type === "text")?.text,
      "sid=forked-2;forkMsg=msg-turn-1",
    );

    // Fatal quota error during resume must NOT be swallowed into session/new
    await assert.rejects(
      forkMgr.ensureSession({ resumeSessionId: "quota-fail-sid" }),
      /RESOURCE_EXHAUSTED/i,
    );
  } finally {
    await forkMgr.shutdown();
  }

  // Checkpoint boundary never stops mid-tool-call
  const midToolMsgs: Message[] = [
    { role: "user", content: "u1", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } }],
      api: ANTIGRAVITY_API,
      provider: "antigravity",
      model: testModel.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 2,
    },
  ];
  const cps = buildTurnCheckpoints({ messages: [midToolMsgs[0]], reply: midToolMsgs[1], messageId: "m-incomplete" });
  const dec = decidePiSessionSync(
    [...midToolMsgs, { role: "user", content: "diverged", timestamp: 3 }],
    cps,
    true,
  );
  assert.equal(dec.kind, "fresh", "cannot fork at an incomplete tool-call boundary");
}

// --- 6. Wave 2: Native ACP mid-turn steering (second session/prompt handover before MCP resolve) ---
{
  const NATIVE_STEER_SERVER = `
let buf = "";
let sid = "";
let piServer = null;
let firstPromptId = null;
let steerText = "";
let mcpResultText = "";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

async function callPiMcp(method, params, id) {
  const res = await fetch(piServer.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...Object.fromEntries(piServer.headers.map((h) => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return res.json();
}

process.stdin.on("data", (d) => {
  buf += d.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = JSON.parse(l);
    if (m.method === "initialize") {
      send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } } } });
    } else if (m.method === "session/new") {
      sid = "s-steer-1";
      piServer = (m.params.mcpServers || []).find((s) => s.name === "pi");
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid, configOptions: [] } });
    } else if (m.method === "session/close" || m.method === "session/set_model" || m.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    } else if (m.method === "session/prompt") {
      const text = (m.params.prompt || []).map((b) => b.text || "").join("\\n");
      if (!firstPromptId) {
        firstPromptId = m.id;
        void callPiMcp("tools/call", { name: "read", arguments: { path: "a.ts" } }, 1).then((res) => {
          mcpResultText = (res.result?.content || []).map((c) => c.text || "").join("");
          if (globalThis.__secondPromptId) {
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "steered=" + steerText + "|mcp=" + mcpResultText } } },
            });
            send({ jsonrpc: "2.0", id: globalThis.__secondPromptId, result: { stopReason: "end_turn" } });
          }
        });
      } else {
        // Handover: settle first prompt immediately, then continue on second prompt
        steerText = text;
        globalThis.__secondPromptId = m.id;
        send({ jsonrpc: "2.0", id: firstPromptId, result: { stopReason: "cancelled" } });
      }
    }
  }
});
`;
  const steerMgr = new AcpSessionManager({
    clientOptions: { binary: process.execPath, args: ["-e", NATIVE_STEER_SERVER] },
  });
  try {
    const t1 = await streamAntigravityAcp(
      testModel,
      { tools: piTools, messages: [{ role: "user", content: "Read a.ts", timestamp: 1 }] },
      undefined,
      steerMgr,
    ).result();
    const tc = t1.content.find((b) => b.type === "toolCall");
    assert.ok(tc && tc.type === "toolCall");

    const t2 = await streamAntigravityAcp(
      testModel,
      {
        tools: piTools,
        messages: [
          { role: "user", content: "Read a.ts", timestamp: 1 },
          t1,
          {
            role: "toolResult",
            toolCallId: tc.id,
            toolName: "read",
            content: [{ type: "text", text: "file-body" }],
            isError: false,
            timestamp: 2,
          },
          { role: "user", content: "Actually check exports only", timestamp: 3 },
        ],
      },
      undefined,
      steerMgr,
    ).result();
    assert.equal(t2.stopReason, "stop");
    const txt = t2.content.find((b) => b.type === "text")?.text ?? "";
    assert.equal(txt, "steered=Actually check exports only|mcp=file-body");
    assert.ok(!txt.includes("<user_steering_message>"), "native steering did not pollute MCP toolResult");
  } finally {
    await steerMgr.shutdown();
  }
}

// --- 7. Wave 3: Brain-dir image scan, image reference blocks, quota warning, account hash isolation ---
{
  const dir = mkdtempSync(join(tmpdir(), "pi-agy-opt-"));
  try {
    // Brain-dir image discovery picks newest top-level image and skips .user_uploaded
    const brainRoot = join(dir, "brain");
    const sidDir = join(brainRoot, "img-sess-1");
    mkdirSync(join(sidDir, ".user_uploaded"), { recursive: true });
    writeFileSync(join(sidDir, ".user_uploaded", "ref.png"), TINY_PNG);
    const older = join(sidDir, "old.png");
    const newer = join(sidDir, "new.png");
    writeFileSync(older, TINY_PNG);
    writeFileSync(newer, TINY_PNG);
    const now = Date.now() / 1000;
    utimesSync(older, now - 10, now - 10);
    utimesSync(newer, now, now);
    const found = findBrainGeneratedImage(sidDir);
    assert.equal(found?.file, newer);
    assert.equal(found?.mimeType, "image/png");

    // generateAcpImage sends reference image as real ACP `image` block and discovers from brain dir
    const refFile = join(dir, "ref.png");
    writeFileSync(refFile, TINY_PNG);
    const BRAIN_IMG_SERVER = `
let buf = "";
let sawImageBlock = false;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", (d) => {
  buf += d.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = JSON.parse(l);
    if (m.method === "initialize") {
      send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    } else if (m.method === "session/new") {
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "img-sess-1", configOptions: [] } });
    } else if (m.method === "session/close" || m.method === "session/set_model" || m.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    } else if (m.method === "session/prompt") {
      sawImageBlock = (m.params.prompt || []).some((b) => b.type === "image" && b.mimeType === "image/png");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done sawRef=" + sawImageBlock } } },
      });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
    const imgRes = await generateAcpImage({
      prompt: "restyle reference",
      cwd: dir,
      path: "out/styled.png",
      referenceImages: ["ref.png"],
      brainRoot,
      clientOptions: { binary: process.execPath, args: ["-e", BRAIN_IMG_SERVER] },
    });
    assert.equal(imgRes.summaryText, "Done sawRef=true");
    assert.deepEqual(readFileSync(imgRes.savedPath), TINY_PNG);

    assert.match(classifyImageFailure("503 overloaded"), /capacity/i);
    assert.match(classifyImageFailure("RESOURCE_EXHAUSTED"), /quota/i);
    assert.match(classifyImageFailure("blocked by safety policy"), /content policy/i);
    assert.match(classifyImageFailure("unauthenticated"), /signed out/i);

    // Low quota highlighting
    const usageOut = formatAgyUsageOutput(
      "Gemini Models\tFive Hour Limit Remaining\t8%\t\nGemini Models\tWeekly Limit Remaining\t80%\t",
      10,
    );
    assert.match(usageOut, /8% \[LOW QUOTA\]/);
    assert.doesNotMatch(usageOut, /80% \[LOW QUOTA\]/);

    // Account hash isolation
    const hashA = parseAgyAccountHash("Signed in as Alice@Example.com");
    const hashB = parseAgyAccountHash("Signed in as bob@example.com");
    assert.ok(hashA && hashB && hashA !== hashB);
    assert.equal(hashA, parseAgyAccountHash("alice@example.com"));
    const mockCtx = {
      cwd: dir,
      sessionManager: {
        getEntries: () => [
          {
            type: "custom",
            customType: "antigravity-acp-session",
            data: { sessionId: "s-acct-a", cwd: dir, accountHash: hashA },
          },
        ],
      },
    } as unknown as ExtensionContext;
    assert.equal(inspectPersistedAcpSession(mockCtx, hashA).persisted?.sessionId, "s-acct-a");
    assert.equal(inspectPersistedAcpSession(mockCtx, hashB).persisted, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("acp optimization tests (waves 1-3): passed");
