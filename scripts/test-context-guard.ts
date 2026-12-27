import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  estimatePiContextTokens,
  exceedsContextGuardLimit,
  getContextGuardLimitTokens,
} from "../src/acp/index.js";
import antigravityExtension from "../src/index.js";
import { ANTIGRAVITY_API } from "../src/types/types.js";

const mockModel: Model<Api> = {
  id: "gemini-4-neon",
  name: "Gemini 4 Neon",
  api: ANTIGRAVITY_API,
  provider: "antigravity",
  baseUrl: "https://daily-cloudcode-pa.googleapis.com",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_048_576,
  maxTokens: 65_536,
};

// Token estimation mirrors Pi's chars / 3.5 heuristic and image constant.
assert.equal(
  estimatePiContextTokens([
    { type: "message", message: { role: "user", content: "a".repeat(35) } },
  ]),
  10,
);
assert.equal(
  estimatePiContextTokens([
    {
      type: "message",
      message: {
        role: "user",
        content: [{ type: "image", data: "x".repeat(500_000), mimeType: "image/png" }],
      },
    },
  ]),
  Math.ceil(4_800 / 3.5),
);
assert.equal(
  estimatePiContextTokens([
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "1234" },
          { type: "thinking", thinking: "abcd" },
          { type: "toolCall", name: "read", arguments: { path: "x" } },
        ],
      },
    },
  ]),
  Math.ceil((4 + 4 + 4 + JSON.stringify({ path: "x" }).length) / 3.5),
);
assert.equal(
  estimatePiContextTokens([
    { type: "custom_message", content: "1234567" },
    { type: "compaction", summary: "1234567" },
    { type: "custom", data: { ignored: "x".repeat(10_000) } },
  ]),
  4,
);

// Threshold checks and env override.
const bigEntry = {
  type: "message",
  message: { role: "user", content: "a".repeat(350) },
};
assert.equal(exceedsContextGuardLimit([bigEntry], 100), true);
assert.equal(exceedsContextGuardLimit([bigEntry], 101), false);
assert.equal(exceedsContextGuardLimit([bigEntry], 0), false);

delete process.env.ANTIGRAVITY_CONTEXT_GUARD_TOKENS;
delete process.env.NOAGY_CONTEXT_GUARD_TOKENS;
assert.equal(
  getContextGuardLimitTokens({ contextWindow: 1_048_576 }),
  Math.floor(1_048_576 * 0.8),
);
assert.equal(getContextGuardLimitTokens({ contextWindow: 0 }), 0);
process.env.ANTIGRAVITY_CONTEXT_GUARD_TOKENS = "1234";
assert.equal(getContextGuardLimitTokens(mockModel), 1234);
process.env.ANTIGRAVITY_CONTEXT_GUARD_TOKENS = "0";
assert.equal(getContextGuardLimitTokens(mockModel), 0);
process.env.ANTIGRAVITY_CONTEXT_GUARD_TOKENS = "not-a-number";
assert.equal(
  getContextGuardLimitTokens(mockModel),
  Math.floor(mockModel.contextWindow * 0.8),
);
delete process.env.ANTIGRAVITY_CONTEXT_GUARD_TOKENS;
process.env.NOAGY_CONTEXT_GUARD_TOKENS = "4321";
assert.equal(getContextGuardLimitTokens(mockModel), 4321);
delete process.env.NOAGY_CONTEXT_GUARD_TOKENS;

// Extension registration: compacts on large Antigravity transcripts only.
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
const handlers = new Map<string, Handler[]>();
const fakePi = {
  on: (event: string, handler: Handler) => {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
  },
  registerProvider: () => {},
  registerCommand: () => {},
  appendEntry: () => {},
  getMcpServers: () => [],
  sendUserMessage: () => {},
} as unknown as ExtensionAPI;
antigravityExtension(fakePi);

const settledHandler = handlers.get("agent_settled")?.[0];
assert.ok(settledHandler, "agent_settled handler registered");

function makeContext(options: {
  provider?: string;
  entries: unknown[];
  onCompact: (opts?: { onComplete?: (result: never) => void; onError?: (error: Error) => void }) => void;
  onNotify?: (message: string, level: string) => void;
}): ExtensionContext {
  return {
    model: { ...mockModel, provider: options.provider ?? "antigravity" },
    sessionManager: {
      buildContextEntries: () => options.entries,
      getBranch: () => options.entries,
    },
    compact: options.onCompact,
    hasUI: Boolean(options.onNotify),
    ui: { notify: options.onNotify ?? (() => {}) },
  } as unknown as ExtensionContext;
}

process.env.ANTIGRAVITY_CONTEXT_GUARD_TOKENS = "100";
let compactCalls = 0;
let failures = 0;
let notifications = 0;
try {
  const okCtx = makeContext({
    entries: [bigEntry],
    onCompact: (opts) => {
      compactCalls += 1;
      opts?.onComplete?.({} as never);
    },
  });
  await settledHandler({}, okCtx);
  assert.equal(compactCalls, 1);

  // Wrong provider and small transcripts do not trigger compaction.
  await settledHandler(
    {},
    makeContext({
      provider: "openai",
      entries: [bigEntry],
      onCompact: () => {
        compactCalls += 1;
      },
    }),
  );
  assert.equal(compactCalls, 1);

  await settledHandler(
    {},
    makeContext({
      entries: [{ type: "message", message: { role: "user", content: "small" } }],
      onCompact: () => {
        compactCalls += 1;
      },
    }),
  );
  assert.equal(compactCalls, 1);

  // Two consecutive compaction failures stop further automatic attempts.
  const failCtx = makeContext({
    entries: [bigEntry],
    onNotify: () => {
      notifications += 1;
    },
    onCompact: (opts) => {
      failures += 1;
      opts?.onError?.(new Error("summarization failed"));
    },
  });
  await settledHandler({}, failCtx);
  await settledHandler({}, failCtx);
  await settledHandler({}, failCtx);
  assert.equal(failures, 2);
  assert.equal(notifications, 1);

  // A successful compaction resets the consecutive failure counter.
  const freshHandlers = new Map<string, Handler[]>();
  antigravityExtension({
    on: (event: string, handler: Handler) => {
      const list = freshHandlers.get(event) ?? [];
      list.push(handler);
      freshHandlers.set(event, list);
    },
    registerProvider: () => {},
    registerCommand: () => {},
    appendEntry: () => {},
    getMcpServers: () => [],
    sendUserMessage: () => {},
  } as unknown as ExtensionAPI);
  const freshSettled = freshHandlers.get("agent_settled")?.[0];
  assert.ok(freshSettled);
  let seqStep = 0;
  let seqCalls = 0;
  const resetCtx = makeContext({
    entries: [bigEntry],
    onCompact: (opts) => {
      seqCalls += 1;
      seqStep += 1;
      if (seqStep === 2) opts?.onComplete?.({} as never);
      else opts?.onError?.(new Error("transient failure"));
    },
  });
  await freshSettled({}, resetCtx); // failure 1
  await freshSettled({}, resetCtx); // success -> resets counter to 0
  await freshSettled({}, resetCtx); // failure 1 again (still allowed)
  await freshSettled({}, resetCtx); // failure 2 -> stops
  await freshSettled({}, resetCtx); // skipped
  assert.equal(seqCalls, 4);
} finally {
  delete process.env.ANTIGRAVITY_CONTEXT_GUARD_TOKENS;
}

console.log("context guard tests: passed");
