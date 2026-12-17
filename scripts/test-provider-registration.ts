import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessageEventStream, Context, Model } from "@earendil-works/pi-ai";
import {
  ACP_AUTH_SENTINEL,
  AcpClient,
  AcpSessionManager,
  streamAntigravityAcp,
} from "../src/acp/index.js";
import registerImage from "../src/features/generate-image.js";
import registerSearch from "../src/features/google-search.js";
import registerFetch from "../src/features/read-url-content.js";
import register from "../src/index.js";
import { ANTIGRAVITY_API } from "../src/types/types.js";

type RegisteredConfig = {
  apiKey?: string;
  oauth?: { isSubscription?: boolean };
  streamSimple?: (model: Model<Api>, context: Context) => AssistantMessageEventStream;
};

let registered: { id: string; config: RegisteredConfig } | undefined;
const commands: string[] = [];
const tools: string[] = [];
let onStart:
  | ((
      event: unknown,
      ctx: { hasUI: boolean; modelRegistry: { refresh: () => Promise<void> } },
    ) => Promise<void>)
  | undefined;

const pi = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === "on") {
        return (event: string, handler: typeof onStart) => {
          if (event === "session_start") onStart = handler;
        };
      }
      if (prop === "registerProvider") {
        return (id: string, config: RegisteredConfig) => {
          registered = { id, config };
        };
      }
      if (prop === "registerCommand") {
        return (name: string) => {
          commands.push(name);
        };
      }
      if (prop === "registerTool") {
        return (tool: { name: string }) => {
          tools.push(tool.name);
        };
      }
      return () => undefined;
    },
  },
);
const api = pi as Parameters<typeof register>[0];
register(api);
registerSearch(api);
registerFetch(api);
registerImage(api);

assert.equal(registered?.id, "antigravity");
assert.equal(
  registered?.config.apiKey,
  ACP_AUTH_SENTINEL,
  "Antigravity provider is strictly configured for ACP transport",
);
assert.equal(
  registered?.config.oauth?.isSubscription,
  true,
  "Antigravity OAuth is marked subscription-backed so Pi shows the (sub) marker",
);
assert.deepEqual(
  commands.sort(),
  [
    "antigravity.acp",
    "antigravity.credits",
    "antigravity.doctor",
    "antigravity.fetch",
    "antigravity.image",
    "antigravity.models",
    "antigravity.refresh",
    "antigravity.search",
    "antigravity.usage",
  ],
  "all ACP commands are registered",
);
assert.deepEqual(
  tools.sort(),
  ["generate_image", "google_search", "read_url_content"],
  "all ACP/ban-free model-facing tools are registered",
);

console.log("provider registration: strict ACP-only registration and tools passed");

// Interactive startup returns while discovery is pending; headless waits for it.
const offline = process.env.PI_OFFLINE;
delete process.env.PI_OFFLINE;
try {
  assert.ok(onStart, "session_start handler registered");
  for (const hasUI of [true, false]) {
    let release!: () => void;
    let finished = false;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = onStart({}, { hasUI, modelRegistry: { refresh: () => pending } }).then(() => {
      finished = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, hasUI);
    release();
    await started;
  }
  await onStart(
    {},
    { hasUI: true, modelRegistry: { refresh: () => Promise.reject(new Error("offline")) } },
  );
  await new Promise((resolve) => setImmediate(resolve));
} finally {
  if (offline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = offline;
}
console.log(
  "provider registration: background interactive refresh and awaited headless refresh passed",
);

// Out-of-band helper calls (e.g. post-turn classifiers during agent_end) run on an
// isolated helper ACP session without overwriting the main chat's persisted ACP session.
{
  const dir = mkdtempSync(join(tmpdir(), "pi-agy-reg-"));
  const fakeAgy = join(dir, "fake-agy.mjs");
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
let buf = "";
let seq = 0;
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
      seq += 1;
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "reg-s-" + process.pid + "-" + seq, configOptions: [] } });
    } else if (msg.method === "session/close" || msg.method === "session/set_model") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      const text = (msg.params.prompt || []).map((b) => b.text || "").join("|");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: msg.params.sessionId + ":" + text } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`,
  );
  chmodSync(fakeAgy, 0o755);

  const prevBin = process.env.ANTIGRAVITY_ACP_BIN;
  const prevOffline = process.env.PI_OFFLINE;
  process.env.ANTIGRAVITY_ACP_BIN = fakeAgy;
  process.env.PI_OFFLINE = "1";

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const appended: Array<{ customType: string; data: unknown }> = [];
  let provConfig: RegisteredConfig | undefined;

  const isolatedPi = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "on") {
          return (ev: string, fn: (...args: unknown[]) => unknown) => {
            handlers.set(ev, fn);
          };
        }
        if (prop === "registerProvider") {
          return (_id: string, cfg: RegisteredConfig) => {
            provConfig = cfg;
          };
        }
        if (prop === "appendEntry") {
          return (customType: string, data: unknown) => {
            appended.push({ customType, data });
          };
        }
        if (prop === "getActiveTools") {
          return () => ["read", "bash"];
        }
        return () => undefined;
      },
    },
  ) as Parameters<typeof register>[0];

  register(isolatedPi);
  const model: Model<Api> = {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    api: ANTIGRAVITY_API,
    provider: "antigravity",
    baseUrl: "https://antigravity.google",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 65536,
  };

  try {
    await handlers.get("session_start")?.({}, { cwd: dir, hasUI: false, sessionManager: { getEntries: () => appended.map((e) => ({ type: "custom", ...e })) } });

    const sampleTools = [
      { name: "read", description: "read file", parameters: { type: "object", properties: {} } },
    ] as unknown as NonNullable<Parameters<NonNullable<RegisteredConfig["streamSimple"]>>[1]["tools"]>;

    handlers.get("turn_start")?.({});
    // Tool-free background helper (e.g. pi-session-namer) firing during turn_start must be isolated
    const namerRes = await provConfig!.streamSimple!(model, {
      messages: [{ role: "user", content: "Generate a short kebab-case session name", timestamp: 0 }],
    }).result();
    assert.equal(
      appended.length,
      0,
      "tool-free helper call during turn_start must not persist antigravity-acp-session",
    );

    const systemToolsMsg = {
      role: "system",
      content: "",
      toolsAdded: sampleTools,
      timestamp: 0,
    } as unknown as Parameters<NonNullable<RegisteredConfig["streamSimple"]>>[1]["messages"][number];

    const main1 = await provConfig!.streamSimple!(model, {
      messages: [systemToolsMsg, { role: "user", content: "main turn 1", timestamp: 1 }],
    }).result();
    handlers.get("turn_end")?.({});

    assert.equal(appended.length, 1);
    const mainSid = (appended[0].data as { sessionId: string }).sessionId;
    assert.ok(
      main1.content[0]?.type === "text" && main1.content[0].text.startsWith(`${mainSid}:`),
    );
    assert.ok(
      namerRes.content[0]?.type === "text" && !namerRes.content[0].text.startsWith(`${mainSid}:`),
      "tool-free helper during turn_start must use an isolated ACP session",
    );

    // Out-of-band classifier call during agent_end (outside turn_start..turn_end)
    const helperRes = await provConfig!.streamSimple!(model, {
      messages: [{ role: "user", content: "classify wait YES/NO", timestamp: 2 }],
    }).result();
    assert.equal(
      appended.length,
      1,
      "out-of-band helper call must not append or overwrite antigravity-acp-session",
    );
    assert.ok(
      helperRes.content[0]?.type === "text" && !helperRes.content[0].text.startsWith(`${mainSid}:`),
      "helper call must use an isolated ACP session",
    );

    // Main turn 2 still reuses the intact main ACP session when tools are
    // declared in a system transcript message instead of context.tools (Pi's runtime format).
    handlers.get("turn_start")?.({});
    const main2 = await provConfig!.streamSimple!(model, {
      messages: [
        systemToolsMsg,
        { role: "user", content: "main turn 1", timestamp: 1 },
        main1,
        { role: "user", content: "main turn 2", timestamp: 3 },
      ],
    }).result();
    handlers.get("turn_end")?.({});
    assert.equal(appended.length, 1);
    assert.ok(
      main2.content[0]?.type === "text" && main2.content[0].text.startsWith(`${mainSid}:`),
      `expected main turn 2 to stay on ${mainSid}, got ${JSON.stringify(main2.content)}`,
    );
  } finally {
    await handlers.get("session_shutdown")?.({});
    if (prevBin === undefined) delete process.env.ANTIGRAVITY_ACP_BIN;
    else process.env.ANTIGRAVITY_ACP_BIN = prevBin;
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log("provider registration: out-of-band helper call isolation passed");

// Overlapping helper calls that spawn one-shot ACP managers must be torn down on
// session_shutdown even when their prompt is stalled without an AbortSignal, and
// a one-shot already mid-shutdown must be awaited before session_shutdown returns.
{
  const dir = mkdtempSync(join(tmpdir(), "pi-agy-oneshot-"));
  const fakeAgy = join(dir, "fake-agy-stall.mjs");
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
let buf = "";
let seq = 0;
let slowClose = false;
const dir = ${JSON.stringify(dir)};
if (process.argv.includes("--ignore-sigterm")) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  writeFileSync(join(dir, "marker-resistant-" + process.pid), String(process.pid));
}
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
      seq += 1;
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "os-" + process.pid + "-" + seq, configOptions: [] } });
    } else if (msg.method === "session/set_model") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/close") {
      if (slowClose) {
        writeFileSync(join(dir, "marker-closing-" + process.pid), String(process.pid));
        setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: {} }), 1000);
      } else {
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    } else if (msg.method === "session/prompt") {
      const text = (msg.params.prompt || []).map((b) => b.text || "").join("|");
      const stall = text.match(/STALL_(\\d)/);
      if (stall) {
        writeFileSync(join(dir, "marker-stall" + stall[1] + "-" + process.pid), String(process.pid));
        // Deliberately stall until shutdown.
      } else {
        slowClose = text.includes("NORMAL_ONE_SHOT");
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + process.pid } } },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    }
  }
});
`,
  );
  chmodSync(fakeAgy, 0o755);

  const prevBin = process.env.ANTIGRAVITY_ACP_BIN;
  const prevOffline = process.env.PI_OFFLINE;
  process.env.ANTIGRAVITY_ACP_BIN = fakeAgy;
  process.env.PI_OFFLINE = "1";

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  let provConfig: RegisteredConfig | undefined;
  const trackedPids = new Set<number>();

  const waitForMarkerPid = async (prefix: string, expectedPid?: number): Promise<number> => {
    const exactMarker = expectedPid === undefined ? undefined : `${prefix}${expectedPid}`;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const match = readdirSync(dir).find((name) =>
        exactMarker ? name === exactMarker : name.startsWith(prefix),
      );
      if (match) {
        const pid = Number(match.slice(prefix.length));
        if (Number.isInteger(pid) && pid > 0) {
          trackedPids.add(pid);
          return pid;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for marker ${prefix}`);
  };

  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const waitForPidExit = async (pid: number, timeoutMs = 3000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(isPidAlive(pid), false, `expected ACP process ${pid} to exit on session_shutdown`);
  };

  const raceTimeout = async <T>(promise: Promise<T>, label: string, ms = 5000): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const shutdownPi = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "on") {
          return (ev: string, fn: (...args: unknown[]) => unknown) => {
            handlers.set(ev, fn);
          };
        }
        if (prop === "registerProvider") {
          return (_id: string, cfg: RegisteredConfig) => {
            provConfig = cfg;
          };
        }
        if (prop === "getActiveTools") {
          return () => ["read", "bash"];
        }
        return () => undefined;
      },
    },
  ) as Parameters<typeof register>[0];

  register(shutdownPi);
  const model: Model<Api> = {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    api: ANTIGRAVITY_API,
    provider: "antigravity",
    baseUrl: "https://antigravity.google",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 65536,
  };

  try {
    await handlers.get("session_start")?.({}, { cwd: dir, hasUI: false });

    // Hold helperAcpManager busy with a stalled first helper call.
    const stall1Stream = provConfig!.streamSimple!(model, {
      messages: [{ role: "user", content: "STALL_1", timestamp: 1 }],
    });
    const helperPid = await waitForMarkerPid("marker-stall1-");

    // Overlapping second helper call creates a one-shot manager and stalls without an abort signal.
    const stall2Stream = provConfig!.streamSimple!(model, {
      messages: [{ role: "user", content: "STALL_2", timestamp: 2 }],
    });
    const oneShotStallPid = await waitForMarkerPid("marker-stall2-");
    assert.notEqual(
      oneShotStallPid,
      helperPid,
      "overlapping helper call must spawn a separate one-shot ACP process",
    );

    // A third overlapping one-shot completes normally and starts a slow shutdown right before quit.
    const normalOneShotRes = await raceTimeout(
      provConfig!.streamSimple!(model, {
        messages: [{ role: "user", content: "NORMAL_ONE_SHOT", timestamp: 3 }],
      }).result(),
      "normal one-shot helper",
    );
    const normalText =
      normalOneShotRes.content[0]?.type === "text" ? normalOneShotRes.content[0].text : "";
    const normalPid = Number(normalText.replace(/^ok:/, ""));
    assert.ok(Number.isInteger(normalPid) && normalPid > 0, `unexpected reply: ${normalText}`);
    trackedPids.add(normalPid);
    assert.notEqual(normalPid, helperPid);

    await waitForMarkerPid("marker-closing-", normalPid);
    assert.equal(isPidAlive(normalPid), true, "normal one-shot must still be closing");
    await raceTimeout(
      Promise.resolve(handlers.get("session_shutdown")?.({})),
      "session_shutdown",
    );
    assert.equal(isPidAlive(normalPid), false, "normal one-shot must exit before shutdown returns");

    const stall2Result = await raceTimeout(stall2Stream.result(), "stalled one-shot result");
    assert.equal(stall2Result.stopReason, "aborted");
    await raceTimeout(stall1Stream.result(), "stalled helper result");

    await waitForPidExit(oneShotStallPid);
    await waitForPidExit(helperPid);
    console.log("provider registration: one-shot helper shutdown tracking passed");

    // Hold a forced-fresh reset in closeSession until the manager has shut down.
    let factoryCalls = 0;
    let signalCloseStarted!: () => void;
    const closeStarted = new Promise<void>((resolve) => {
      signalCloseStarted = resolve;
    });
    let releaseClose!: () => void;
    const pendingClose = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const manager = new AcpSessionManager({
      clientOptions: { binary: fakeAgy, args: [] },
      clientFactory: (options) => {
        const client = new AcpClient(options);
        if (++factoryCalls === 1) {
          client.closeSession = () => {
            signalCloseStarted();
            return pendingClose;
          };
        }
        return client;
      },
    });
    const call = (forceFreshSession = false) =>
      streamAntigravityAcp(
        model,
        { messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
        undefined,
        manager,
        { cwd: dir, forceFreshSession },
      ).result();

    try {
      assert.equal((await raceTimeout(call(), "initial manager call")).stopReason, "stop");
      assert.equal(factoryCalls, 1);

      const freshResult = call(true);
      await raceTimeout(closeStarted, "forced-fresh session close");
      const [aborted] = await raceTimeout(
        Promise.all([freshResult, manager.shutdown().finally(releaseClose)]),
        "forced-fresh shutdown",
      );
      assert.equal(aborted.stopReason, "aborted");
      assert.equal(factoryCalls, 1, "the pending reset must not spawn a new process after shutdown");
      assert.equal(manager.getSnapshot().alive, false);

      assert.equal((await raceTimeout(call(), "post-shutdown manager call")).stopReason, "stop");
      assert.equal(factoryCalls, 2, "a later call must be able to start a new process");
    } finally {
      releaseClose();
      await manager.shutdown();
    }
    console.log("provider registration: forced-fresh shutdown generation passed");

    // SIGTERM cannot stop this child; both callers must wait for SIGKILL exit confirmation.
    const client = new AcpClient({ binary: fakeAgy, args: ["--ignore-sigterm"], cwd: dir });
    try {
      await raceTimeout(client.start(), "SIGTERM-resistant child start");
      const pid = await waitForMarkerPid("marker-resistant-");
      await Promise.all(
        [client.stop(), client.stop()].map(async (stopResult) => {
          assert.equal(await stopResult, "exited");
          assert.equal(isPidAlive(pid), false, "stop must wait for the child to exit after SIGKILL");
        }),
      );
    } finally {
      await client.stop();
    }
    console.log("ACP process: concurrent stop waits for SIGKILL exit confirmation");
  } finally {
    for (const pid of trackedPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
    if (prevBin === undefined) delete process.env.ANTIGRAVITY_ACP_BIN;
    else process.env.ANTIGRAVITY_ACP_BIN = prevBin;
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    rmSync(dir, { recursive: true, force: true });
  }
}
