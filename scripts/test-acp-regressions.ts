import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isContextOverflow,
  type Api,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type Tool,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  AcpClient,
  AcpSessionManager,
  AcpUiBridge,
  buildHeadlessNativeToolRecoveryPrompt,
  buildPiRulesSystemPromptAppend,
  buildPiToolsSystemPromptAppend,
  buildPriorContextHandoff,
  computeRulesSignature,
  isAgySpillFileRead,
  isInternalPiMcpToolCall,
  resolveBridgedPiToolForNativeCall,
  streamAntigravityAcp,
} from "../src/acp/index.js";
import registerExtension, { inspectPersistedAcpSession } from "../src/index.js";
import { ANTIGRAVITY_API, type AntigravityStreamOptions } from "../src/types/types.js";

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 4000): Promise<T> {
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

async function waitForThinkingStart(stream: AssistantMessageEventStream, marker: string) {
  const waitForEvent = async () => {
    for await (const event of stream) {
      if (event.type === "thinking_start") return;
    }
    throw new Error(`${marker}: stream ended before thinking_start`);
  };
  await withTimeout(waitForEvent(), `${marker} thinking_start`, 2000);
}

const pricedModel: Model<Api> = {
  id: "gemini-4-neon",
  name: "Gemini 4 Neon",
  api: ANTIGRAVITY_API,
  provider: "antigravity",
  baseUrl: "https://antigravity.google",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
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
    name: "write",
    description: "Write a file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
];

// --- #182: Tool bridge IDs, inline schemas, spill-file hiding, hardened approval ---
const SPILL_FILE_PATH =
  "/home/u/.gemini/antigravity-cli/brain/conv-1/.system_generated/steps/31/output.txt";
assert.equal(
  isInternalPiMcpToolCall({ name: "read_file", args: { Path: "mcp/pi/../other/read.json" } }, "pi"),
  false,
);
assert.equal(
  isInternalPiMcpToolCall({ kind: "execute", rawInput: { ServerName: "pi" } }, "pi"),
  false,
);
assert.equal(
  isAgySpillFileRead({
    kind: "read",
    title: "File ../.gemini/antigravity-cli/brain/conv-1/.system_generated/steps/31/output.txt",
    locations: [{ path: SPILL_FILE_PATH }],
  }),
  true,
);
assert.equal(
  isAgySpillFileRead({ name: "read_file", args: { Path: "/home/u/project/src/index.ts" } }),
  false,
);

const schemaPrompt =
  buildPiToolsSystemPromptAppend([
    ...piTools,
    {
      name: "literal_union",
      description: "Union",
      parameters: Type.Object({
        mode: Type.Union([Type.Literal("fast"), Type.Literal("slow")]),
      }),
    },
    {
      name: "web_search",
      description: "Native Pi web search",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    },
  ]) ?? "";
assert.ok(schemaPrompt.includes("- read: { path: string }"));
assert.ok(schemaPrompt.includes('- literal_union: { mode: "fast" | "slow" }'));
assert.ok(schemaPrompt.includes('ALWAYS use Pi\'s `web_search` tool'));

{
  const widgetCalls: Array<string[] | undefined> = [];
  const workingCalls: Array<string | undefined> = [];
  const ui = new AcpUiBridge();
  ui.setContext({
    cwd: process.cwd(),
    hasUI: true,
    ui: {
      setWidget: (_k: string, lines: string[] | undefined) => widgetCalls.push(lines),
      setWorkingMessage: (msg?: string) => workingCalls.push(msg),
      setStatus: () => {},
    },
  } as unknown as ExtensionContext);
  ui.beginTurn();
  assert.equal(workingCalls.length, 0, "leaves Pi's native working/thinking indicator untouched");
  ui.onToolCall({ toolCallId: "tc-hide", title: "Read saved output", status: "in_progress" });
  assert.ok(widgetCalls.at(-1)?.includes("  ● Read saved output"));
  ui.removeToolCall("tc-hide");
  assert.equal(widgetCalls.at(-1), undefined);
  assert.equal(workingCalls.length, 0, "leaves Pi's native working/thinking indicator untouched");
}

// --- #179: Usage normalization + raw billing cost + genuine overflow preservation ---
{
  const USAGE_AND_MCP_SERVER = `
let buf = "";
let piServer = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
async function callPiMcp(method, params, id) {
  const headers = { "Content-Type": "application/json" };
  for (const h of piServer.headers || []) headers[h.name] = h.value;
  const res = await fetch(piServer.url, {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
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
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "usage-s1", configOptions: [] } });
    } else if (msg.method === "session/close" || msg.method === "session/set_model") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      (async () => {
        const sid = msg.params.sessionId;
        const promptText = (msg.params.prompt || []).map((p) => p.text || "").join("\\n");
        if (promptText === "MISSING_USAGE") {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 54321, size: 1048576 } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          return;
        }
        if (promptText === "PARTIAL_USAGE") {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 54321, size: 1048576 } } });
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { outputTokens: 100 } } });
          return;
        }
        if (promptText === "OVERFLOW") {
          const callRes = await callPiMcp("tools/call", { name: "read", arguments: { path: "x" } }, 2);
          void callRes;
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 215000, size: 200000 } } });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 20000, cachedReadTokens: 600000, cachedWriteTokens: 300000, outputTokens: 40000 } } });
          return;
        }
        const callRes = await callPiMcp("tools/call", { name: "read", arguments: { path: "package.json" } }, 2);
        const toolText = (callRes.result?.content || [])
          .map((c) => c.type === "image" ? "[image:" + c.mimeType + ":" + c.data + "]" : (c.text || ""))
          .join("");
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "content=" + toolText } } } });
        if (!promptText.includes("NO_USAGE_UPDATE")) {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 280000, size: 1048576 } } });
        }
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 136000, cachedReadTokens: 3400000, outputTokens: 20000, thoughtTokens: 320000, totalTokens: 3876000 } } });
      })().catch((err) => send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err) } }));
    }
  }
});
`;
  const mgr = new AcpSessionManager({
    clientOptions: { binary: process.execPath, args: ["-e", USAGE_AND_MCP_SERVER] },
  });
  try {
    const t1Ctx: Context = {
      tools: piTools,
      messages: [{ role: "user", content: "Read package.json", timestamp: 1 }],
    };
    const t1 = await streamAntigravityAcp(pricedModel, t1Ctx, undefined, mgr).result();
    const tc = t1.content.find((b) => b.type === "toolCall");
    assert.ok(tc && tc.type === "toolCall");
    assert.match(tc.id, /^pi_acp_[0-9a-f-]{36}$/);

    // Also test #180 mid-turn steering (text + image)
    const steeringImg = { type: "image", data: "aGVsbG8=", mimeType: "image/png" } as const;
    const steeringContents: UserMessage["content"][] = [
      [{ type: "text", text: "Focus on deps" }, steeringImg],
    ];
    const t2 = await streamAntigravityAcp(
      pricedModel,
      {
        tools: piTools,
        messages: [
          ...t1Ctx.messages,
          t1,
          {
            role: "toolResult",
            toolCallId: tc.id,
            toolName: "read",
            content: [{ type: "text", text: "pkg" }],
            isError: false,
            timestamp: 2,
          },
          { role: "user", content: steeringContents[0], timestamp: 3 },
        ],
      },
      undefined,
      mgr,
    ).result();
    assert.equal(t2.stopReason, "stop");
    assert.equal(t2.usage.totalTokens, 280_000);
    assert.ok(t2.usage.input + t2.usage.cacheRead <= 280_000);
    assert.equal(isContextOverflow(t2, 1_048_576), false);
    const expectedCost = (136000 * 2 + 3400000 * 0.2 + 340000 * 12) / 1_000_000;
    assert.ok(Math.abs(t2.usage.cost.total - expectedCost) < 1e-6);
    const textBlock = t2.content.find((b) => b.type === "text");
    assert.ok(textBlock?.type === "text" && textBlock.text.includes("Focus on deps"));
    assert.ok(textBlock?.type === "text" && textBlock.text.includes("[image:image/png:aGVsbG8=]"));

    // Genuine overflow stays signaled
    const overflowModel = { ...pricedModel, contextWindow: 200_000 };
    const o1 = await streamAntigravityAcp(
      overflowModel,
      { tools: piTools, messages: [{ role: "user", content: "OVERFLOW", timestamp: 4 }] },
      undefined,
      mgr,
    ).result();
    const otc = o1.content.find((b) => b.type === "toolCall");
    assert.ok(otc && otc.type === "toolCall");
    const o2 = await streamAntigravityAcp(
      overflowModel,
      {
        tools: piTools,
        messages: [
          { role: "user", content: "OVERFLOW", timestamp: 4 },
          o1,
          {
            role: "toolResult",
            toolCallId: otc.id,
            toolName: "read",
            content: [{ type: "text", text: "ok" }],
            isError: false,
            timestamp: 5,
          },
        ],
      },
      undefined,
      mgr,
    ).result();
    assert.equal(isContextOverflow(o2, 200_000), true);

    // Missing and partial usage keep live context occupancy
    const missing = await streamAntigravityAcp(
      pricedModel,
      { messages: [{ role: "user", content: "MISSING_USAGE", timestamp: 6 }] },
      undefined,
      mgr,
    ).result();
    assert.equal(missing.usage.totalTokens, 54_321);
    assert.equal(missing.usage.cost.total, 0);

    const partial = await streamAntigravityAcp(
      pricedModel,
      { messages: [{ role: "user", content: "PARTIAL_USAGE", timestamp: 7 }] },
      undefined,
      mgr,
    ).result();
    assert.equal(partial.usage.totalTokens, 54_321);
    assert.equal(partial.usage.output, 100);
  } finally {
    await mgr.shutdown();
  }
}

// --- #180 + #183 + #188: cancellation barrier, retry, onPayload, idle watchdog ---
{
  const CANCEL_WATCHDOG_SERVER = `
let buf = "";
let pendingPromptId = null;
let retries = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sendChunk = (sessionId, sessionUpdate, text) => send({
  jsonrpc: "2.0", method: "session/update",
  params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } },
});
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
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cw-s1", configOptions: [] } });
    } else if (msg.method === "session/close" || msg.method === "session/set_model") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/cancel") {
      const idToFinish = pendingPromptId;
      if (idToFinish !== null) {
        setTimeout(() => {
          send({ jsonrpc: "2.0", id: idToFinish, result: { stopReason: "cancelled" } });
          pendingPromptId = null;
        }, 50);
      }
    } else if (msg.method === "session/prompt") {
      if (pendingPromptId !== null) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "PREMATURE_PROMPT_BEFORE_SETTLE" } });
        continue;
      }
      const sid = msg.params.sessionId;
      const text = (msg.params.prompt || []).map((p) => p.text || "").join(" | ");
      if (text.includes("HOLD_OPEN")) {
        pendingPromptId = msg.id;
        sendChunk(sid, "agent_thought_chunk", "holding");
        continue;
      }
      if (text.includes("TRIGGER_STALL")) {
        pendingPromptId = msg.id;
        continue;
      }
      if (text.includes("SLOW_PERMISSION")) {
        send({
          jsonrpc: "2.0", id: "perm-slow", method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc-p", title: "Slow op", kind: "execute" },
            options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
          },
        });
        globalThis.__slowPerm = { id: msg.id, sid };
        continue;
      }
      if (text.includes("RETRY_TRANSIENT_CANCEL") && ++retries === 1) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "the running prompt is being cancelled" } });
        continue;
      }
      sendChunk(sid, "agent_message_chunk", "echo:" + text);
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id === "perm-slow" && globalThis.__slowPerm) {
      const p = globalThis.__slowPerm;
      globalThis.__slowPerm = null;
      sendChunk(p.sid, "agent_message_chunk", "perm-ok");
      send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  const mgr = new AcpSessionManager({
    clientOptions: { binary: process.execPath, args: ["-e", CANCEL_WATCHDOG_SERVER] },
    autoApprove: false,
  });
  mgr.ui.setContext({
    cwd: process.cwd(),
    hasUI: true,
    ui: {
      setWidget: () => {},
      setWorkingMessage: () => {},
      setStatus: () => {},
      select: async (_title: string, opts: string[]) => {
        await new Promise((r) => setTimeout(r, 140));
        return opts[0];
      },
    },
  } as unknown as ExtensionContext);

  try {
    // Multiple consecutive trailing user messages forwarded together
    const multi = await streamAntigravityAcp(
      pricedModel,
      {
        messages: [
          { role: "user", content: "First", timestamp: 1 },
          { role: "user", content: "Second", timestamp: 2 },
        ],
      },
      undefined,
      mgr,
    ).result();
    assert.equal(multi.content.find((b) => b.type === "text")?.text, "echo:First | Second");

    // Wait for cancellation barrier on abort before next turn
    const holdAc = new AbortController();
    const holdStream = streamAntigravityAcp(
      pricedModel,
      { messages: [multi, { role: "user", content: "HOLD_OPEN", timestamp: 3 }] },
      { signal: holdAc.signal },
      mgr,
    );
    await waitForThinkingStart(holdStream, "HOLD_OPEN");
    holdAc.abort();
    assert.equal((await holdStream.result()).stopReason, "aborted");

    const afterCancel = await streamAntigravityAcp(
      pricedModel,
      { messages: [{ role: "user", content: "AFTER_CANCEL", timestamp: 4 }] },
      undefined,
      mgr,
    ).result();
    assert.equal(afterCancel.stopReason, "stop");
    assert.equal(afterCancel.content.find((b) => b.type === "text")?.text, "echo:AFTER_CANCEL");

    // Transient cancel error retries cleanly
    const retried = await streamAntigravityAcp(
      pricedModel,
      {
        messages: [
          { role: "user", content: "u1", timestamp: 1 },
          { role: "user", content: "RETRY_TRANSIENT_CANCEL", timestamp: 5 },
        ],
      },
      undefined,
      mgr,
    ).result();
    assert.equal(retried.stopReason, "stop");

    // onPayload awaited + abort while pending does not leak unhandledRejection
    let hookCalled = 0;
    const hookAc = new AbortController();
    const hookRes = await streamAntigravityAcp(
      pricedModel,
      {
        messages: [
          { role: "user", content: "u1", timestamp: 1 },
          { role: "user", content: "u2", timestamp: 2 },
          { role: "user", content: "HOOK_OK", timestamp: 6 },
        ],
      },
      {
        signal: hookAc.signal,
        onPayload: async (p) => {
          hookCalled += 1;
          assert.equal(p, undefined);
          await new Promise((r) => setTimeout(r, 10));
        },
      },
      mgr,
    ).result();
    assert.equal(hookRes.stopReason, "stop");
    assert.equal(hookCalled, 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(getEventListeners(hookAc.signal, "abort").length, 0);

    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const pendingAc = new AbortController();
      let rejectHook!: (e: Error) => void;
      const pendingStream = streamAntigravityAcp(
        pricedModel,
        { messages: [{ role: "user", content: "PENDING_HOOK", timestamp: 7 }] },
        {
          signal: pendingAc.signal,
          onPayload: () => new Promise<void>((_res, rej) => (rejectHook = rej)),
        },
        mgr,
      );
      setTimeout(() => pendingAc.abort(), 15);
      const pendingRes = await withTimeout(pendingStream.result(), "pending onPayload abort");
      assert.equal(pendingRes.stopReason, "aborted");
      rejectHook(new Error("late failure"));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }

    // Idle watchdog aborts stall and pauses during interactive permission prompt
    process.env.ANTIGRAVITY_ACP_IDLE_TIMEOUT_MS = "80";
    try {
      const permRes = await streamAntigravityAcp(
        pricedModel,
        {
          messages: [
            { role: "user", content: "u1", timestamp: 1 },
            { role: "user", content: "SLOW_PERMISSION", timestamp: 8 },
          ],
        },
        undefined,
        mgr,
      ).result();
      assert.equal(permRes.stopReason, "stop", "watchdog must pause during interactive ui.select");
      assert.equal(permRes.content.find((b) => b.type === "text")?.text, "perm-ok");

      const stallRes = await streamAntigravityAcp(
        pricedModel,
        {
          messages: [
            { role: "user", content: "u1", timestamp: 1 },
            { role: "user", content: "u2", timestamp: 2 },
            { role: "user", content: "TRIGGER_STALL", timestamp: 9 },
          ],
        },
        undefined,
        mgr,
      ).result();
      assert.equal(stallRes.stopReason, "error");
      assert.match(stallRes.errorMessage ?? "", /Antigravity ACP stalled: no activity for 80ms/);

      const afterStall = await streamAntigravityAcp(
        pricedModel,
        {
          messages: [
            { role: "user", content: "u1", timestamp: 1 },
            { role: "user", content: "u2", timestamp: 2 },
            { role: "user", content: "u3", timestamp: 3 },
            { role: "user", content: "RECOVERED", timestamp: 10 },
          ],
        },
        undefined,
        mgr,
      ).result();
      assert.equal(afterStall.stopReason, "stop");
    } finally {
      delete process.env.ANTIGRAVITY_ACP_IDLE_TIMEOUT_MS;
    }
  } finally {
    await mgr.shutdown();
  }
}

// --- #184 + #185: compaction reset, handoff pinning, session_compact hook ---
{
  const summary = "COMPACTION_SUMMARY_PINNED: " + "s".repeat(10_000) + " SUMMARY_END";
  const handoff = buildPriorContextHandoff(
    [
      { role: "user", content: summary, timestamp: 1 },
      { role: "user", content: "R1: " + "a".repeat(20_000), timestamp: 2 },
      { role: "user", content: "R2: " + "b".repeat(20_000), timestamp: 3 },
      { role: "user", content: "R3: " + "c".repeat(20_000), timestamp: 4 },
      { role: "user", content: "current", timestamp: 5 },
    ],
    4,
  );
  assert.ok(handoff?.includes("COMPACTION_SUMMARY_PINNED:") && handoff.includes("SUMMARY_END"));
  assert.ok(handoff?.includes("R3:"));
  assert.ok(!handoff?.includes("R1:"));

  const ctx = (entries: unknown[]) =>
    ({ cwd: "/repo", sessionManager: { getEntries: () => entries } }) as unknown as ExtensionContext;
  assert.deepEqual(
    inspectPersistedAcpSession(
      ctx([
        { type: "custom", customType: "antigravity-acp-session", data: { sessionId: "s-old", cwd: "/repo" } },
        { type: "compaction" },
      ]),
    ),
    { persisted: undefined, compactedSinceLastSession: true },
  );

  const dir = mkdtempSync(join(tmpdir(), "pi-agy-185-"));
  const mockBin = join(dir, "mock-agy");
  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
let buf = ""; let n = 0; const loaded = new Set();
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", (c) => {
  buf += c.toString("utf8"); const ls = buf.split("\\n"); buf = ls.pop() || "";
  for (const l of ls) {
    if (!l.trim()) continue; const m = JSON.parse(l);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "f-" + (++n), configOptions: [] } });
    else if (m.method === "session/load") { loaded.add(m.params.sessionId); send({ jsonrpc: "2.0", id: m.id, result: { sessionId: m.params.sessionId, configOptions: [] } }); }
    else if (m.method === "session/close" || m.method === "session/set_model" || m.method === "session/set_mode") send({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "session/prompt") {
      const sid = m.params.sessionId;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sid=" + sid + ";loaded=" + loaded.has(sid) } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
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
  const handlers = new Map<string, (e: unknown, c: ExtensionContext) => unknown>();
  const commands = new Map<string, (a: string, c: ExtensionCommandContext) => Promise<void>>();
  let streamSimple:
    | ((m: Model<Api>, c: Context, o?: AntigravityStreamOptions) => AssistantMessageEventStream)
    | undefined;
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "antigravity-acp-session",
      data: { sessionId: "s-old", cwd: dir, firstMessageKey: "user:4:same:same" },
    },
  ];
  const fakePi = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "on") return (ev: string, fn: (e: unknown, c: ExtensionContext) => unknown) => handlers.set(ev, fn);
        if (prop === "registerProvider") return (_id: string, cfg: { streamSimple?: typeof streamSimple }) => (streamSimple = cfg.streamSimple);
        if (prop === "registerCommand") return (name: string, cfg: { handler: (a: string, c: ExtensionCommandContext) => Promise<void> }) => commands.set(name, cfg.handler);
        if (prop === "appendEntry") return (customType: string, data: unknown) => entries.push({ type: "custom", customType, data });
        return () => undefined;
      },
    },
  );
  registerExtension(fakePi as unknown as Parameters<typeof registerExtension>[0]);
  const extCtx = {
    cwd: dir,
    hasUI: false,
    sessionManager: { getEntries: () => entries },
    ui: { notify: () => {}, setWidget: () => {}, setWorkingMessage: () => {}, setStatus: () => {} },
  } as unknown as ExtensionCommandContext;
  try {
    await handlers.get("session_start")?.({}, extCtx);
    await handlers.get("session_compact")?.({}, extCtx);
    handlers.get("turn_start")?.({}, extCtx);
    const afterCompact = await streamSimple!(pricedModel, {
      messages: [{ role: "user", content: "same", timestamp: 1 }],
    }).result();
    handlers.get("turn_end")?.({}, extCtx);
    assert.equal(afterCompact.content.find((b) => b.type === "text")?.text, "sid=f-1;loaded=false");
  } finally {
    await handlers.get("session_shutdown")?.({}, extCtx);
    if (prevBin === undefined) delete process.env.ANTIGRAVITY_ACP_BIN;
    else process.env.ANTIGRAVITY_ACP_BIN = prevBin;
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- #181: SIGKILL exit confirmation ---
{
  const dir = mkdtempSync(join(tmpdir(), "pi-agy-181-"));
  const fakeAgy = join(dir, "fake-agy.mjs");
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
writeFileSync(join(${JSON.stringify(dir)}, "pid-" + process.pid), String(process.pid));
let buf = "";
process.stdin.on("data", (c) => {
  buf += c.toString("utf8"); const ls = buf.split("\\n"); buf = ls.pop() || "";
  for (const l of ls) {
    if (!l.trim()) continue; const m = JSON.parse(l);
    if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }) + "\\n");
  }
});
`,
  );
  chmodSync(fakeAgy, 0o755);
  const client = new AcpClient({ binary: fakeAgy, cwd: dir });
  try {
    await withTimeout(client.start(), "sigterm-resistant start");
    const marker = readdirSync(dir).find((f) => f.startsWith("pid-"));
    assert.ok(marker);
    const pid = Number(marker.slice(4));
    const results = await Promise.all([client.stop(), client.stop()]);
    assert.deepEqual(results, ["exited", "exited"]);
    assert.throws(() => process.kill(pid, 0));
  } finally {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- #191: Headless native-tool permission denial recovery + review fixes ---
{
  assert.equal(resolveBridgedPiToolForNativeCall({ name: "write_file" }, new Set(["write"])), "write");
  assert.equal(resolveBridgedPiToolForNativeCall({ name: "run_command" }, new Set(["read"])), undefined);
  const prompt = buildHeadlessNativeToolRecoveryPrompt([{ name: "write_file" }], ["read", "write"]);
  assert.ok(prompt.includes('ToolName="write"'));

  const RECOVERY_SERVER = `
let buf = ""; let attempts = 0; let alwaysDeny = false;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", (c) => {
  buf += c.toString("utf8"); const ls = buf.split("\\n"); buf = ls.pop() || "";
  for (const l of ls) {
    if (!l.trim()) continue; const m = JSON.parse(l);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "rec-s1", configOptions: [] } });
    else if (m.method === "session/close" || m.method === "session/set_model") send({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "session/prompt") {
      const text = (m.params.prompt || []).map((p) => p.text || "").join("\\n");
      const isRecovery = text.includes("blocked because Pi manages tools");
      if (text.includes("ALWAYS_DENY")) alwaysDeny = true;
      if (text.includes("MAX_TOKENS_DENY")) {
        globalThis.__rp = { id: m.id, sid: m.params.sessionId, stopReason: "max_tokens" };
        send({ jsonrpc: "2.0", id: "p-rec", method: "session/request_permission", params: { sessionId: m.params.sessionId, toolCall: { name: "write_file" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
        continue;
      }
      if (alwaysDeny || (!isRecovery && text.includes("RECOVER_ONCE"))) {
        attempts += 1;
        globalThis.__rp = { id: m.id, sid: m.params.sessionId, stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } };
        send({ jsonrpc: "2.0", id: "p-rec", method: "session/request_permission", params: { sessionId: m.params.sessionId, toolCall: { name: "write_file" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
        continue;
      }
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RECOVERY_OK:" + attempts } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 10 } } });
    } else if (m.id === "p-rec" && globalThis.__rp) {
      const p = globalThis.__rp; globalThis.__rp = null;
      send({ jsonrpc: "2.0", id: p.id, result: { stopReason: p.stopReason, usage: p.usage } });
    }
  }
});
`;
  const recMgr = new AcpSessionManager({
    clientOptions: { binary: process.execPath, args: ["-e", RECOVERY_SERVER] },
    autoApprove: false,
  });
  recMgr.ui.setContext({ cwd: process.cwd(), hasUI: false } as unknown as ExtensionContext);
  try {
    const recovered = await streamAntigravityAcp(
      pricedModel,
      { tools: piTools, messages: [{ role: "user", content: "RECOVER_ONCE", timestamp: 1 }] },
      undefined,
      recMgr,
    ).result();
    assert.equal(recovered.stopReason, "stop");
    assert.equal(recovered.content.find((b) => b.type === "text")?.text, "RECOVERY_OK:1");
    assert.equal(recovered.usage.input, 150);

    const maxTok = await streamAntigravityAcp(
      pricedModel,
      {
        tools: piTools,
        messages: [
          { role: "user", content: "u1", timestamp: 1 },
          { role: "user", content: "MAX_TOKENS_DENY", timestamp: 2 },
        ],
      },
      undefined,
      recMgr,
    ).result();
    assert.equal(maxTok.stopReason, "length", "max_tokens must NOT trigger denial recovery");

    const exhausted = await streamAntigravityAcp(
      pricedModel,
      {
        tools: piTools,
        messages: [
          { role: "user", content: "u1", timestamp: 1 },
          { role: "user", content: "u2", timestamp: 2 },
          { role: "user", content: "ALWAYS_DENY", timestamp: 3 },
        ],
      },
      undefined,
      recMgr,
    ).result();
    assert.equal(exhausted.stopReason, "error");
    assert.match(exhausted.errorMessage ?? "", /headless permission denial.*write_file/i);
    assert.ok(exhausted.usage.totalTokens > 0, "exhausted recovery preserves accumulated usage");
  } finally {
    await recMgr.shutdown();
  }
}

// --- #192: Forward Pi global AGENTS.md / custom systemPrompt sections ---
{
  const dir = mkdtempSync(join(tmpdir(), "pi-agy-192-"));
  try {
    const globalPath = join(dir, "global-AGENTS.md");
    const projectDir = join(dir, "repo");
    const projectAgentsPath = join(projectDir, "AGENTS.md");
    writeFileSync(globalPath, "GLOBAL RULE: Always prefer minimal diffs.");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(projectAgentsPath, "PROJECT RULE: Use yarn check.");

    assert.equal(
      buildPiRulesSystemPromptAppend({
        mode: "off",
        systemPrompt: "GLOBAL RULE: Always prefer minimal diffs.",
        globalRulesPath: globalPath,
      }),
      undefined,
    );

    const included = buildPiRulesSystemPromptAppend({
      mode: "global",
      systemPrompt: "Base prompt\n\nGLOBAL RULE: Always prefer minimal diffs.\n\nPROJECT RULE: Use yarn check.",
      globalRulesPath: globalPath,
    });
    assert.ok(included?.includes("GLOBAL RULE: Always prefer minimal diffs."));
    assert.ok(!included?.includes("PROJECT RULE:"));

    // Isolated subagent worker without global rules must NOT receive them
    const subagent = buildPiRulesSystemPromptAppend({
      mode: "global",
      systemPrompt: "Isolated worker prompt only.",
      globalRulesPath: globalPath,
    });
    assert.equal(subagent, undefined);

    // System mode deduplicates project AGENTS.md discovered by agy acp
    const systemDedup = buildPiRulesSystemPromptAppend({
      mode: "system",
      cwd: projectDir,
      systemPrompt: "Custom policy: never push force.\n\nPROJECT RULE: Use yarn check.",
    });
    assert.ok(systemDedup?.includes("Custom policy: never push force."));
    assert.ok(!systemDedup?.includes("PROJECT RULE: Use yarn check."));
    assert.notEqual(computeRulesSignature(included), computeRulesSignature(subagent));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- Session replacement (/new, /resume, /fork) preserves shared AcpHost ---
{
  const dir = mkdtempSync(join(tmpdir(), "pi-agy-session-reuse-"));
  const fakeAgy = join(dir, "fake-agy.mjs");
  const startsLog = join(dir, "starts.log");
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[2] !== "acp") process.exit(0);
appendFileSync(${JSON.stringify(startsLog)}, "start\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } }) + "\\n");
  } else if (msg.method === "session/resume") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "reuse-sid-1" } }) + "\\n");
  }
});
`,
    "utf8",
  );
  chmodSync(fakeAgy, 0o755);

  const prevBin = process.env.ANTIGRAVITY_ACP_BIN;
  const prevOffline = process.env.PI_OFFLINE;
  const prevWarmup = process.env.ANTIGRAVITY_ACP_WARMUP;
  process.env.ANTIGRAVITY_ACP_BIN = fakeAgy;
  delete process.env.PI_OFFLINE;
  process.env.ANTIGRAVITY_ACP_WARMUP = "always";

  const makeInstance = () => {
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<void> | void>();
    const fakePi = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "on") return (ev: string, fn: (e: unknown, c: unknown) => Promise<void> | void) => handlers.set(ev, fn);
          return () => undefined;
        },
      },
    );
    registerExtension(fakePi as unknown as Parameters<typeof registerExtension>[0]);
    return handlers;
  };

  let refreshCount = 0;
  const extCtx = {
    cwd: dir,
    hasUI: true,
    model: { provider: "antigravity", id: "gemini-4-hydrogen" },
    sessionManager: { getEntries: () => [], getBranch: () => [] },
    modelRegistry: {
      refresh: async () => {
        refreshCount += 1;
      },
    },
    ui: { notify: () => {}, setWidget: () => {}, setWorkingMessage: () => {}, setStatus: () => {} },
  };

  const h1 = makeInstance();
  const h2 = makeInstance();
  try {
    await h1.get("session_start")?.({ type: "session_start", reason: "startup" }, extCtx);
    // Wait for background warm() to spawn fake-agy once
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (existsSync(startsLog)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(readFileSync(startsLog, "utf8").trim().split("\n").length, 1);
    assert.equal(refreshCount, 1);

    // /new shutdown should NOT kill the shared host
    await h1.get("session_shutdown")?.({ type: "session_shutdown", reason: "new" }, extCtx);
    await h2.get("session_start")?.({ type: "session_start", reason: "new" }, extCtx);
    await new Promise((r) => setTimeout(r, 150));

    // Shared host was reused (still 1 start) and redundant catalog refresh was skipped
    assert.equal(readFileSync(startsLog, "utf8").trim().split("\n").length, 1);
    assert.equal(refreshCount, 1);
  } finally {
    // Quit shutdown MUST stop shared hosts cleanly
    await h2.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, extCtx);
    if (prevBin === undefined) delete process.env.ANTIGRAVITY_ACP_BIN;
    else process.env.ANTIGRAVITY_ACP_BIN = prevBin;
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    if (prevWarmup === undefined) delete process.env.ANTIGRAVITY_ACP_WARMUP;
    else process.env.ANTIGRAVITY_ACP_WARMUP = prevWarmup;
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("acp regressions (#179-#185, #188, #191, #192): passed");
