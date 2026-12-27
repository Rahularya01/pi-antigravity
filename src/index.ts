import type {
  Api,
  AssistantMessageEventStream,
  Context,
  Model,
  OAuthCredentials,
  OAuthLoginCallbacks,
  RefreshModelsContext,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

// Namespace import: Oh My Pi rewrites this specifier onto bundled pi-ai, which
// does not export registerApiProvider. A static named import fails plugin load.
import * as piAiCompat from "@earendil-works/pi-ai/compat";
import {
  ACP_AUTH_SENTINEL,
  ACP_MODES,
  AcpSessionManager,
  describeAntigravityTransport,
  discoverAcpModels,
  exceedsContextGuardLimit,
  getContextGuardLimitTokens,
  executeAcpSearch,
  executeSafeWebFetch,
  extractPiTools,
  fetchAcpUsage,
  formatAcpModelsList,
  generateAcpImage,
  getAgyCreditsStatus,
  isValidAcpMode,
  parseFetchCommandArgs,
  parseImageCommandArgs,
  parseSearchCommandArgs,
  runAgyLogin,
  setAgyCreditsEnabled,
  shutdownScopedAcpHelper,
  streamAntigravityAcp,
} from "./acp/index.ts";
import { getLastDiagnostics } from "./diagnostics/index.ts";
import {
  ANTIGRAVITY_SIDE_TURN_CACHE,
  applyAntigravityCatalog,
  getCurrentAntigravityCatalog,
  PROVIDER_ID,
  PROVIDER_NAME,
  resolvedCatalog,
  stampSideTurnCache,
} from "./models/index.ts";
import { ANTIGRAVITY_API, type AntigravityStreamOptions } from "./types/types.ts";
import { isRecord, redactSecrets } from "./utils/index.ts";

const ACP_SESSION_ENTRY_TYPE = "antigravity-acp-session";
const ACP_BASE_URL = "https://antigravity.google";

type StreamHandler = (
  model: Model<Api>,
  context: Context,
  options?: AntigravityStreamOptions,
) => AssistantMessageEventStream;

/**
 * Pi's interactive `notify` writes into the chat transcript. `console.log` in that
 * mode prints to the raw terminal and paints over the TUI. Use one channel only.
 */
function emitCommandOutput(
  ctx: ExtensionCommandContext,
  text: string,
  type: "info" | "warning" | "error" = "info",
): void {
  if (ctx.hasUI) {
    ctx.ui.notify(text, type);
    return;
  }
  if (type === "warning" || type === "error") console.error(text);
  else console.log(text);
}

export type PersistedAcpSession = {
  sessionId: string;
  firstMessageKey?: string;
};

export function inspectPersistedAcpSession(ctx: ExtensionContext | undefined): {
  persisted?: PersistedAcpSession;
  compactedSinceLastSession: boolean;
} {
  const entries =
    typeof ctx?.sessionManager?.getEntries === "function" ? ctx.sessionManager.getEntries() : [];
  let sawNewerCompaction = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: string; customType?: string; data?: unknown };
    // Never resume an older ACP session across a newer Pi compaction or branch summary.
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      sawNewerCompaction = true;
      continue;
    }
    if (entry.type !== "custom" || entry.customType !== ACP_SESSION_ENTRY_TYPE) continue;
    if (!isRecord(entry.data)) continue;
    const sessionId = typeof entry.data.sessionId === "string" ? entry.data.sessionId : undefined;
    const cwd = typeof entry.data.cwd === "string" ? entry.data.cwd : undefined;
    if (!sessionId || (cwd && ctx?.cwd && cwd !== ctx.cwd)) continue;
    if (sawNewerCompaction) {
      return { persisted: undefined, compactedSinceLastSession: true };
    }
    const firstMessageKey =
      typeof entry.data.firstMessageKey === "string" ? entry.data.firstMessageKey : undefined;
    return {
      persisted: { sessionId, firstMessageKey },
      compactedSinceLastSession: false,
    };
  }
  return { persisted: undefined, compactedSinceLastSession: false };
}

const ACP_MARKER_CREDENTIALS: OAuthCredentials = {
  access: ACP_AUTH_SENTINEL,
  refresh: ACP_AUTH_SENTINEL,
  expires: Number.MAX_SAFE_INTEGER,
};

async function loginViaAgy(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
  await runAgyLogin({
    signal: callbacks.signal,
    onProgress: (msg) => callbacks.onProgress?.(msg),
  });
  return { ...ACP_MARKER_CREDENTIALS };
}

async function refreshViaAgy(): Promise<OAuthCredentials> {
  return { ...ACP_MARKER_CREDENTIALS };
}

function getAcpApiKey(): string {
  return ACP_AUTH_SENTINEL;
}

type CompatApiProviderRegistrar = (provider: {
  api: typeof ANTIGRAVITY_API;
  stream: StreamHandler;
  streamSimple: StreamHandler;
}) => void;

/**
 * Pi dispatches custom APIs through the compat registry. Oh My Pi does not
 * export `registerApiProvider` and registers the stream inside `registerProvider`.
 */
function registerCompatApiProvider(streamHandler: StreamHandler): void {
  const register = (piAiCompat as { registerApiProvider?: CompatApiProviderRegistrar })
    .registerApiProvider;
  if (typeof register === "function") {
    register({
      api: ANTIGRAVITY_API,
      stream: streamHandler,
      streamSimple: streamHandler,
    });
  }
}

export default function (pi: ExtensionAPI): void {
  const acpManager = new AcpSessionManager();
  const helperAcpManager = new AcpSessionManager({ enablePiToolsBridge: false });
  const activeOneShotDisposers = new Set<() => Promise<void>>();
  let helperBusy = false;
  let sessionLifecycleActive = false;
  let inMainTurn = false;
  let persistedAcpSession: PersistedAcpSession | undefined;
  let resumeSuppressed = false;
  let contextCompacting = false;
  let contextGuardFailures = 0;

  if (typeof pi.getMcpServers === "function") {
    acpManager.setMcpServersProvider(() => pi.getMcpServers());
  }
  acpManager.setSessionPersistenceCallback((sessionId, cwd, firstMessageKey) => {
    persistedAcpSession = { sessionId, firstMessageKey };
    if (typeof pi.appendEntry !== "function") return;
    try {
      pi.appendEntry(ACP_SESSION_ENTRY_TYPE, { sessionId, cwd, firstMessageKey });
      resumeSuppressed = false;
    } catch {
      // Session persistence is best-effort (e.g. in-memory print mode).
    }
  });
  acpManager.setSessionResetCallback(() => {
    persistedAcpSession = undefined;
    resumeSuppressed = true;
  });

  const isOutOfBandHelperCall = (context: Context): boolean => {
    if (!sessionLifecycleActive) return false;
    if (!inMainTurn) return true;
    const activeTools = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : undefined;
    const sessionHasTools = Array.isArray(activeTools) && activeTools.length > 0;
    const callHasTools = extractPiTools(context).length > 0;
    if (sessionHasTools && !callHasTools) return true;
    const activeTurn = acpManager.getActiveTurn();
    if (activeTurn) {
      const messages = context.messages ?? [];
      const matchesSuspended =
        activeTurn.suspendedCalls.size > 0 &&
        messages.some(
          (m) => m.role === "toolResult" && activeTurn.suspendedCalls.has(m.toolCallId),
        );
      if (!matchesSuspended && !callHasTools) {
        return true;
      }
    }
    return false;
  };

  const streamAcpOnly: StreamHandler = (model, context, options) => {
    if (isOutOfBandHelperCall(context)) {
      const cwd = acpManager.ui.context?.cwd;
      const helperOptions: AntigravityStreamOptions = options?.reasoning
        ? options
        : { ...options, reasoning: "low" };
      if (!helperBusy) {
        helperBusy = true;
        const s = streamAntigravityAcp(model, context, helperOptions, helperAcpManager, {
          forceFreshSession: true,
          cwd,
        });
        void s
          .result()
          .catch(() => {})
          .finally(() => {
            helperBusy = false;
          });
        return s;
      }
      const oneShot = new AcpSessionManager({ enablePiToolsBridge: false });
      let closing: Promise<void> | undefined;
      const disposeOneShot = (): Promise<void> =>
        (closing ??= oneShot
          .shutdown()
          .catch(() => {})
          .finally(() => {
            activeOneShotDisposers.delete(disposeOneShot);
          }));
      activeOneShotDisposers.add(disposeOneShot);
      const s = streamAntigravityAcp(model, context, helperOptions, oneShot, { cwd });
      void s
        .result()
        .catch(() => {})
        .finally(() => {
          void disposeOneShot();
        });
      return s;
    }

    const liveCtx = acpManager.ui.context;
    const hasLiveEntries = typeof liveCtx?.sessionManager?.getEntries === "function";
    const inspected =
      !resumeSuppressed && hasLiveEntries
        ? inspectPersistedAcpSession(liveCtx)
        : { persisted: persistedAcpSession, compactedSinceLastSession: false };
    if (!resumeSuppressed && hasLiveEntries) {
      persistedAcpSession = inspected.persisted;
    }
    return streamAntigravityAcp(model, context, options, acpManager, {
      resumeSessionId: inspected.persisted?.sessionId,
      resumeFirstMessageKey: inspected.persisted?.firstMessageKey,
      compactedSinceLastSession: inspected.compactedSinceLastSession,
      cwd: liveCtx?.cwd,
    });
  };

  registerCompatApiProvider(streamAcpOnly);

  // Refresh the catalog from `agy models` on session start so newly enabled models
  // are available in both interactive and headless print modes.
  pi.on("session_start", async (_event, ctx) => {
    sessionLifecycleActive = true;
    inMainTurn = false;
    acpManager.ui.setContext(ctx);
    resumeSuppressed = false;
    persistedAcpSession = inspectPersistedAcpSession(ctx).persisted;
    if (process.env.PI_OFFLINE !== undefined) return;
    if (typeof ctx.modelRegistry?.refresh !== "function") return;
    try {
      const refresh = ctx.modelRegistry.refresh({ providers: [PROVIDER_ID] });
      if (ctx.hasUI) void refresh.catch(() => {});
      else await refresh;
    } catch {
      // Last-known-good catalog stays in place. Forced refreshes report via /antigravity.refresh.
    }
  });

  pi.on("before_agent_start", (_event, ctx) => {
    sessionLifecycleActive = true;
    acpManager.ui.setContext(ctx);
  });

  pi.on("turn_start", () => {
    inMainTurn = true;
  });

  pi.on("turn_end", () => {
    inMainTurn = false;
  });

  pi.on("agent_end", () => {
    inMainTurn = false;
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (contextCompacting || contextGuardFailures >= 2) return;
    const model = ctx.model;
    if (!model || model.provider !== PROVIDER_ID) return;
    const limitTokens = getContextGuardLimitTokens(model);
    if (limitTokens <= 0) return;
    const sessionManager = ctx.sessionManager;
    const entries =
      typeof sessionManager.buildContextEntries === "function"
        ? sessionManager.buildContextEntries()
        : typeof sessionManager.getBranch === "function"
          ? sessionManager.getBranch()
          : [];
    if (!exceedsContextGuardLimit(entries, limitTokens)) return;
    contextCompacting = true;
    ctx.compact({
      customInstructions: "Keep current work state, open tasks, blockers and next actions concise.",
      onComplete: () => {
        contextCompacting = false;
        contextGuardFailures = 0;
      },
      onError: (error) => {
        contextCompacting = false;
        contextGuardFailures += 1;
        if (contextGuardFailures < 2 && ctx.hasUI) {
          ctx.ui.notify(
            `Antigravity context guard compaction failed: ${redactSecrets(error.message)}`,
            "warning",
          );
        }
      },
    });
  });

  pi.on("model_select", async (event, ctx) => {
    acpManager.ui.setContext(ctx);
    if (event.model.provider !== PROVIDER_ID) return;
    if (!acpManager.getSnapshot().alive) return;
    try {
      await acpManager.syncModelAndThinking({
        modelId: event.model.id,
        thinkingLevel: ctx.thinkingLevel,
      });
    } catch {
      // Next prompt will re-sync cleanly.
    }
  });

  pi.on("thinking_level_select", async (event, ctx) => {
    acpManager.ui.setContext(ctx);
    if (ctx.model?.provider !== PROVIDER_ID) return;
    if (!acpManager.getSnapshot().alive) return;
    try {
      await acpManager.syncModelAndThinking({
        modelId: ctx.model.id,
        thinkingLevel: event.level,
      });
    } catch {
      // Next prompt will re-sync cleanly.
    }
  });

  pi.on("session_before_switch", async () => {
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    await acpManager.resetSession();
  });

  pi.on("session_before_fork", async () => {
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    await acpManager.resetSession();
  });

  pi.on("session_tree", async () => {
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    await acpManager.resetSession();
  });

  pi.on("session_compact", async () => {
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    await acpManager.resetSession();
  });

  pi.on("session_shutdown", async () => {
    sessionLifecycleActive = false;
    inMainTurn = false;
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    await Promise.allSettled([
      acpManager.shutdown(),
      helperAcpManager.shutdown(),
      shutdownScopedAcpHelper(),
      ...Array.from(activeOneShotDisposers, (dispose) => dispose()),
    ]);
  });

  const initialCatalog = getCurrentAntigravityCatalog();

  const refreshModelsHandler = async (context: RefreshModelsContext) => {
    if (!context.allowNetwork || context.signal?.aborted) {
      if (context.stored?.models?.length) {
        return context.stored.models.map((model) => ({
          ...model,
          sideTurnCache: ANTIGRAVITY_SIDE_TURN_CACHE,
        }));
      }
      return stampSideTurnCache(getCurrentAntigravityCatalog().models);
    }
    const discovered = await discoverAcpModels({
      cwd: acpManager.ui.context?.cwd,
      signal: context.signal,
    });
    const next = resolvedCatalog(discovered.catalog, getCurrentAntigravityCatalog());
    const nextModels = stampSideTurnCache(next.models);
    if (discovered.catalog.models.length > 0) {
      applyAntigravityCatalog({ ...next, models: nextModels });
      if (typeof context.publish === "function") {
        await context.publish({
          persist: {
            models: nextModels.map((m) => ({
              ...m,
              type: "chat" as const,
              api: ANTIGRAVITY_API,
              provider: PROVIDER_ID,
              baseUrl: ACP_BASE_URL,
            })),
            checkedAt: Date.now(),
          },
        });
      }
    }
    return nextModels;
  };

  const providerConfig = {
    name: PROVIDER_NAME,
    baseUrl: ACP_BASE_URL,
    api: ANTIGRAVITY_API,
    apiKey: ACP_AUTH_SENTINEL,
    models: stampSideTurnCache(initialCatalog.models),
    refreshModels: refreshModelsHandler,
    oauth: {
      name: PROVIDER_NAME,
      // Antigravity access is quota-backed by the user's official `agy` CLI account.
      isSubscription: true,
      login: loginViaAgy,
      refreshToken: refreshViaAgy,
      getApiKey: getAcpApiKey,
    },
    streamSimple: streamAcpOnly,
  };

  pi.registerProvider(
    PROVIDER_ID,
    providerConfig as unknown as Parameters<typeof pi.registerProvider>[1],
  );

  pi.registerCommand("antigravity.acp", {
    description:
      "Inspect or configure Antigravity ACP (status | mode <default|accept-edits|auto|plan> | auto-approve [on|off] | reset | login)",
    handler: async (args, ctx) => {
      acpManager.ui.setContext(ctx);
      const tokens = (args || "").trim().split(/\s+/).filter(Boolean);
      const sub = (tokens[0] || "status").toLowerCase();

      try {
        if (sub === "mode") {
          const requested = (tokens[1] || "").toLowerCase();
          if (!requested || !isValidAcpMode(requested)) {
            emitCommandOutput(
              ctx,
              `Current ACP mode: ${acpManager.currentMode}\nUsage: /antigravity.acp mode <${ACP_MODES.join("|")}>`,
              "info",
            );
            return;
          }
          await acpManager.setMode(requested);
          emitCommandOutput(ctx, `Antigravity ACP mode set to: ${requested}`, "info");
          return;
        }

        if (sub === "auto-approve" || sub === "autoapprove") {
          const flag = (tokens[1] || "").toLowerCase();
          if (flag === "on" || flag === "true" || flag === "1") {
            acpManager.setAutoApprove(true);
            emitCommandOutput(
              ctx,
              "Antigravity ACP auto-approve: ENABLED. Permission prompts will be approved automatically.",
              "warning",
            );
            return;
          }
          if (flag === "off" || flag === "false" || flag === "0") {
            acpManager.setAutoApprove(false);
            emitCommandOutput(
              ctx,
              "Antigravity ACP auto-approve: DISABLED. Permission prompts will ask in Pi UI.",
              "info",
            );
            return;
          }
          emitCommandOutput(
            ctx,
            `Antigravity ACP auto-approve: ${acpManager.isAutoApprove ? "ENABLED" : "DISABLED"}\nUsage: /antigravity.acp auto-approve <on|off>`,
            "info",
          );
          return;
        }

        if (sub === "reset") {
          persistedAcpSession = undefined;
          resumeSuppressed = true;
          await acpManager.resetSession();
          emitCommandOutput(
            ctx,
            "Antigravity ACP session reset. The next prompt will start a fresh ACP session.",
            "info",
          );
          return;
        }

        if (sub === "login") {
          if (ctx.hasUI) ctx.ui.notify("Launching `agy acp --login`…", "info");
          await runAgyLogin();
          emitCommandOutput(ctx, "Antigravity CLI (`agy`) login completed.", "info");
          return;
        }

        if (sub === "commands") {
          let snap = acpManager.getSnapshot();
          if (!snap.alive) {
            await acpManager.ensureSession({
              cwd: ctx.cwd,
              resumeSessionId: persistedAcpSession?.sessionId,
            });
            snap = acpManager.getSnapshot();
          }
          if (snap.availableCommands.length === 0) {
            emitCommandOutput(ctx, "No slash commands reported by Antigravity ACP yet.", "info");
            return;
          }
          const cmdLines = [
            `Antigravity ACP commands & skills (${snap.availableCommands.length}):`,
            "",
            ...snap.availableCommands.map(
              (c) => `  /${c.name}${c.description ? ` — ${c.description.split("\n")[0]}` : ""}`,
            ),
            "",
            "Run any Antigravity command directly with: /antigravity.acp run /<command> [args]",
          ];
          emitCommandOutput(ctx, cmdLines.join("\n"), "info");
          return;
        }

        if (sub === "run") {
          const forward = (args || "")
            .trim()
            .replace(/^run\s+/i, "")
            .trim();
          if (!forward) {
            emitCommandOutput(
              ctx,
              "Usage: /antigravity.acp run /<agy-command> [args]  (e.g. /antigravity.acp run /plan refactor auth)",
              "warning",
            );
            return;
          }
          const payload = forward.startsWith("/") ? forward : `/${forward}`;
          if (typeof pi.sendUserMessage === "function") {
            pi.sendUserMessage(payload, { expandPromptTemplates: false });
          } else {
            emitCommandOutput(ctx, `Send this prompt in chat: ${payload}`, "info");
          }
          return;
        }

        const snap = acpManager.getSnapshot();
        const lines = [
          "Antigravity ACP",
          `transport=${describeAntigravityTransport()}`,
          `serverAlive=${snap.alive}`,
          `agentVersion=${snap.agentVersion || "not-started"}`,
          `tier=${snap.tierName || "unknown"}`,
          `sessionId=${snap.sessionId || persistedAcpSession?.sessionId || "none"}`,
          `mode=${snap.mode}`,
          `autoApprove=${snap.autoApprove ? "enabled" : "disabled"}`,
          `piToolsBridged=${snap.piToolsBridged}`,
          `activeModel=${snap.modelId || "default"}${snap.thoughtLevel ? ` (${snap.thoughtLevel})` : ""}`,
          "",
          "Usage:",
          `  /antigravity.acp mode <${ACP_MODES.join("|")}>`,
          "  /antigravity.acp auto-approve <on|off>",
          "  /antigravity.acp commands",
          "  /antigravity.acp run /<command> [args]",
          "  /antigravity.acp reset",
          "  /antigravity.acp login",
        ];
        emitCommandOutput(ctx, lines.join("\n"), "info");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emitCommandOutput(ctx, `Antigravity ACP command failed: ${redactSecrets(msg)}`, "error");
      }
    },
  });

  pi.registerCommand("antigravity.usage", {
    description: "Show Antigravity quota pools via the official `agy usage` CLI",
    handler: async (_args, ctx) => {
      try {
        if (ctx.hasUI) ctx.ui.notify("Fetching Antigravity usage via `agy usage`…", "info");
        const summary = await fetchAcpUsage();
        emitCommandOutput(ctx, summary, "info");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emitCommandOutput(ctx, `Antigravity usage failed: ${redactSecrets(msg)}`, "warning");
      }
    },
  });

  pi.registerCommand("antigravity.models", {
    description: "List Antigravity models advertised by the official `agy` CLI",
    handler: async (_args, ctx) => {
      try {
        const snap = acpManager.getSnapshot();
        let models = snap.availableModels;
        if (models.length === 0) {
          if (ctx.hasUI) ctx.ui.notify("Fetching Antigravity models via `agy models`…", "info");
          const discovered = await discoverAcpModels({ cwd: ctx.cwd });
          models = discovered.rawModels;
        }
        emitCommandOutput(ctx, formatAcpModelsList(models), "info");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emitCommandOutput(ctx, `Antigravity models failed: ${redactSecrets(msg)}`, "warning");
      }
    },
  });

  pi.registerCommand("antigravity.credits", {
    description: "Check or toggle `useG1Credits` in official `agy` CLI settings",
    handler: async (args, ctx) => {
      const mode = (args || "").trim().toLowerCase();
      try {
        if (mode === "on" || mode === "enable" || mode === "true" || mode === "1") {
          await setAgyCreditsEnabled(true);
          emitCommandOutput(
            ctx,
            "Antigravity AI credit overages (`useG1Credits`): ENABLED in official `agy` settings.",
            "info",
          );
          return;
        }
        if (mode === "off" || mode === "disable" || mode === "false" || mode === "0") {
          await setAgyCreditsEnabled(false);
          emitCommandOutput(
            ctx,
            "Antigravity AI credit overages (`useG1Credits`): DISABLED in official `agy` settings.",
            "info",
          );
          return;
        }
        const status = getAgyCreditsStatus();
        const lines = [
          `AI Credit Overages (agy settings): ${status.enabled ? "ENABLED" : "DISABLED"}`,
          `Settings file: ${status.settingsPath}`,
          "",
          "Usage:",
          "  /antigravity.credits on   - Enable `useG1Credits` in agy settings",
          "  /antigravity.credits off  - Disable `useG1Credits` in agy settings",
        ];
        emitCommandOutput(ctx, lines.join("\n"), "info");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emitCommandOutput(ctx, `Failed to update agy credit settings: ${msg}`, "error");
      }
    },
  });

  pi.registerCommand("antigravity.refresh", {
    description: "Force refresh Antigravity models from the official `agy` CLI",
    handler: async (_args, ctx) => {
      if (ctx.hasUI) ctx.ui.notify("Refreshing Antigravity models via `agy`…", "info");
      try {
        if (typeof ctx.modelRegistry?.refresh === "function") {
          const result = await ctx.modelRegistry.refresh({
            force: true,
            providers: [PROVIDER_ID],
          });
          if (result?.errors?.has(PROVIDER_ID)) {
            throw result.errors.get(PROVIDER_ID)!;
          }
        } else {
          const discovered = await discoverAcpModels({ cwd: ctx.cwd });
          const next = resolvedCatalog(discovered.catalog, getCurrentAntigravityCatalog());
          if (discovered.catalog.models.length > 0) {
            applyAntigravityCatalog(next);
          }
        }
        const catalog = getCurrentAntigravityCatalog();
        const count = catalog.models.length;
        const sample = catalog.models
          .slice(0, 4)
          .map((m) => m.name || m.id)
          .join(", ");
        emitCommandOutput(
          ctx,
          `Antigravity models refreshed (${count} available: ${sample}${count > 4 ? ", …" : ""})`,
          "info",
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emitCommandOutput(ctx, `Antigravity model refresh failed: ${redactSecrets(msg)}`, "error");
      }
    },
  });

  pi.registerCommand("antigravity.image", {
    description:
      "Generate an image via official `agy acp` (usage: /antigravity.image [--ratio 16:9] [--path file.png] <prompt>)",
    handler: async (args, ctx) => {
      const parsed = parseImageCommandArgs(args || "");
      if (!parsed.prompt) {
        emitCommandOutput(
          ctx,
          "Usage: /antigravity.image [--ratio 16:9] [--path file.png] <prompt>",
          "warning",
        );
        return;
      }
      try {
        if (ctx.hasUI) ctx.ui.notify("Generating image via Antigravity ACP…", "info");
        const result = await generateAcpImage({
          prompt: parsed.prompt,
          cwd: ctx.cwd,
          aspectRatio: parsed.aspectRatio,
          path: parsed.path,
        });
        emitCommandOutput(ctx, `Saved image to ${result.savedPath}`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emitCommandOutput(ctx, `Antigravity image failed: ${redactSecrets(msg)}`, "warning");
      }
    },
  });

  pi.registerCommand("antigravity.search", {
    description:
      "Search the web via official `agy acp` (usage: /antigravity.search [--thinking] [--url <url>] <query>)",
    handler: async (args, ctx) => {
      const parsed = parseSearchCommandArgs(args || "");
      if (!parsed.query) {
        emitCommandOutput(
          ctx,
          "Usage: /antigravity.search [--thinking] [--url <url>] <query>",
          "warning",
        );
        return;
      }
      try {
        if (ctx.hasUI) ctx.ui.notify("Searching web via Antigravity ACP…", "info");
        const result = await executeAcpSearch({
          query: parsed.query,
          urls: parsed.urls,
          thinking: parsed.thinking,
          cwd: ctx.cwd,
        });
        emitCommandOutput(ctx, result);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emitCommandOutput(ctx, `Antigravity search failed: ${redactSecrets(msg)}`, "warning");
      }
    },
  });

  pi.registerCommand("antigravity.fetch", {
    description: "Read a public web page as Markdown (usage: /antigravity.fetch [--raw] <url>)",
    handler: async (args, ctx) => {
      const parsed = parseFetchCommandArgs(args || "");
      if (!parsed.url) {
        emitCommandOutput(ctx, "Usage: /antigravity.fetch [--raw] <url>", "warning");
        return;
      }
      try {
        if (ctx.hasUI) ctx.ui.notify(`Reading ${redactSecrets(parsed.url)}…`, "info");
        const result = await executeSafeWebFetch({
          url: parsed.url,
          raw: parsed.raw,
        });
        emitCommandOutput(ctx, result.content);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emitCommandOutput(ctx, `Web fetch failed: ${redactSecrets(msg)}`, "warning");
      }
    },
  });

  pi.registerCommand("antigravity.doctor", {
    description: "Show sanitized Antigravity ACP provider diagnostics",
    handler: async (_args, ctx) => {
      const d = getLastDiagnostics();
      const acpSnap = acpManager.getSnapshot();
      const credits = getAgyCreditsStatus();
      const lines = [
        `provider=${PROVIDER_ID}`,
        `transport=${describeAntigravityTransport()}`,
        `runtimeCli=${acpSnap.binaryPath || "agy"}`,
        `acpServerAlive=${acpSnap.alive}`,
        `acpAgentVersion=${acpSnap.agentVersion || "not-started"}`,
        `acpSessionId=${acpSnap.sessionId || persistedAcpSession?.sessionId || "none"}`,
        `acpMode=${acpSnap.mode}`,
        `acpAutoApprove=${acpSnap.autoApprove ? "enabled" : "disabled"}`,
        `piToolsBridged=${acpSnap.piToolsBridged}`,
        `aiCreditOverages=${credits.enabled ? "enabled" : "disabled"}`,
        ...(acpSnap.tierName ? [`acpTier=${acpSnap.tierName}`] : []),
        `lastResolvedRuntimeModel=${d.resolvedRuntimeModel || "none"}`,
        `lastEndpoint=${d.endpoint || "none"}`,
        `lastStatus=${d.status ?? "none"}`,
        ...(d.latencyMs !== undefined ? [`lastLatencyMs=${d.latencyMs}`] : []),
        `lastError=${d.error ? redactSecrets(d.error) : "none"}`,
        "commands=/antigravity.acp /antigravity.usage /antigravity.models /antigravity.credits /antigravity.refresh /antigravity.doctor /antigravity.image /antigravity.search /antigravity.fetch",
      ];
      emitCommandOutput(ctx, `Antigravity doctor\n${lines.join("\n")}`);
    },
  });
}
