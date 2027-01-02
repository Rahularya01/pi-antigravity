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
  DEFAULT_AGY_PROFILE,
  cleanAgyConversation,
  describeAntigravityTransport,
  discoverAcpModels,
  exceedsContextGuardLimit,
  executeAcpSearch,
  executeSafeWebFetch,
  extractPiTools,
  fetchAcpUsage,
  generateAcpImage,
  getActiveAgyProfile,
  getAgyCreditsStatus,
  getAgyLoginStatus,
  getContextGuardLimitTokens,
  isValidAcpMode,
  isValidCheckpointsArray,
  listAgyProfiles,
  loginAgyProfile,
  parseFetchCommandArgs,
  parseImageCommandArgs,
  parseSearchCommandArgs,
  removeAgyProfile,
  resolveAcpWarmupMode,
  resolveAgyBinary,
  runAgyLogin,
  setActiveAgyProfile,
  setAgyCreditsEnabled,
  shutdownAllSharedAcpHosts,
  shutdownScopedAcpHelper,
  snapshotActiveAgyProfile,
  streamAntigravityAcp,
  supportsMultiAccountProfiles,
  type AcpTurnCheckpoint,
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
  checkpoints?: AcpTurnCheckpoint[];
  accountHash?: string;
};

export function inspectPersistedAcpSession(
  ctx: ExtensionContext | undefined,
  expectedAccountHash?: string,
): {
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
    const accountHash =
      typeof entry.data.accountHash === "string" ? entry.data.accountHash : undefined;
    if (expectedAccountHash && accountHash && accountHash !== expectedAccountHash) continue;
    if (sawNewerCompaction) {
      return { persisted: undefined, compactedSinceLastSession: true };
    }
    const firstMessageKey =
      typeof entry.data.firstMessageKey === "string" ? entry.data.firstMessageKey : undefined;
    const checkpoints = isValidCheckpointsArray(entry.data.checkpoints)
      ? entry.data.checkpoints
      : undefined;
    return {
      persisted: { sessionId, firstMessageKey, checkpoints, accountHash },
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

const SESSION_CACHE_SYMBOL = Symbol.for("pi-antigravity.sessionCache.v1");
const CATALOG_REFRESH_TTL_MS = 5 * 60_000;
const ACCOUNT_IDENTITY_TTL_MS = 60_000;

type SessionProcessCache = {
  lastCatalogRefreshAt?: number;
  lastAccountIdentityAt?: number;
  lastAccountHash?: string;
};

function getSessionProcessCache(): SessionProcessCache {
  const store = globalThis as Record<PropertyKey, unknown>;
  let cache = store[SESSION_CACHE_SYMBOL] as SessionProcessCache | undefined;
  if (!cache || typeof cache !== "object") {
    cache = {};
    store[SESSION_CACHE_SYMBOL] = cache;
  }
  return cache;
}

function isSessionReplacementReason(reason?: string): boolean {
  return reason === "new" || reason === "resume" || reason === "fork";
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
  const acpManager = new AcpSessionManager({ useSharedHost: true });
  const activeHelperDisposers = new Set<() => Promise<void>>();
  let sessionLifecycleActive = false;
  let inMainTurn = false;
  let persistedAcpSession: PersistedAcpSession | undefined;
  let pendingForkCandidate:
    { sessionId: string; checkpoints: readonly AcpTurnCheckpoint[] } | undefined;
  let activeAccountHash: string | undefined;
  let resumeSuppressed = false;
  let nextAllowSlashCommand = false;
  let contextCompacting = false;
  let contextGuardFailures = 0;

  const refreshAccountIdentity = async (cwd?: string) => {
    const cache = getSessionProcessCache();
    const status = await getAgyLoginStatus();
    if (!status.signedIn) return;
    cache.lastAccountIdentityAt = Date.now();
    if (activeAccountHash && status.accountHash && status.accountHash !== activeAccountHash) {
      activeAccountHash = status.accountHash;
      cache.lastAccountHash = activeAccountHash;
      acpManager.setAccountHash(activeAccountHash);
      persistedAcpSession = undefined;
      pendingForkCandidate = undefined;
      resumeSuppressed = true;
      await acpManager.recycle(cwd);
      return;
    }
    if (status.accountHash) {
      activeAccountHash = status.accountHash;
      cache.lastAccountHash = activeAccountHash;
      acpManager.setAccountHash(activeAccountHash);
    }
  };

  if (typeof pi.getMcpServers === "function") {
    acpManager.setMcpServersProvider(() => pi.getMcpServers());
  }
  acpManager.setSessionPersistenceCallback(
    (sessionId, cwd, firstMessageKey, checkpoints, accountHash) => {
      const resolvedAccount = accountHash ?? activeAccountHash;
      persistedAcpSession = {
        sessionId,
        firstMessageKey,
        checkpoints: checkpoints ? [...checkpoints] : undefined,
        accountHash: resolvedAccount,
      };
      if (typeof pi.appendEntry !== "function") return;
      try {
        pi.appendEntry(ACP_SESSION_ENTRY_TYPE, {
          sessionId,
          cwd,
          firstMessageKey,
          ...(checkpoints && checkpoints.length > 0 ? { checkpoints } : {}),
          ...(resolvedAccount ? { accountHash: resolvedAccount } : {}),
        });
        resumeSuppressed = false;
      } catch {
        // Session persistence is best-effort (e.g. in-memory print mode).
      }
    },
  );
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
      // Multiplex ephemeral helper sessions onto the workspace's shared warm AcpHost
      // (zero extra ~260 MB process) and clean up the throwaway conversation afterward
      // using the snapshotted profile so mid-turn switches clean the right profile.
      const helperProfileSnap = snapshotActiveAgyProfile();
      const ephemeral = new AcpSessionManager({
        useSharedHost: true,
        enablePiToolsBridge: false,
      });
      let closing: Promise<void> | undefined;
      const disposeHelper = (): Promise<void> =>
        (closing ??= (async () => {
          const helperSid = ephemeral.getSnapshot().sessionId;
          await ephemeral.shutdown().catch(() => {});
          if (helperSid) {
            await cleanAgyConversation(helperSid, { profileSnapshot: helperProfileSnap }).catch(
              () => {},
            );
          }
        })().finally(() => {
          activeHelperDisposers.delete(disposeHelper);
        }));
      activeHelperDisposers.add(disposeHelper);
      const s = streamAntigravityAcp(model, context, helperOptions, ephemeral, {
        forceFreshSession: true,
        cwd,
      });
      void s
        .result()
        .catch(() => {})
        .finally(() => {
          void disposeHelper();
        });
      return s;
    }

    const liveCtx = acpManager.ui.context;
    const hasLiveEntries = typeof liveCtx?.sessionManager?.getEntries === "function";
    const inspected =
      !resumeSuppressed && hasLiveEntries
        ? inspectPersistedAcpSession(liveCtx, activeAccountHash)
        : { persisted: persistedAcpSession, compactedSinceLastSession: false };
    if (!resumeSuppressed && hasLiveEntries) {
      persistedAcpSession = inspected.persisted;
    }
    const forkCandidate = pendingForkCandidate;
    pendingForkCandidate = undefined;
    const allowSlashCommand = nextAllowSlashCommand;
    nextAllowSlashCommand = false;
    return streamAntigravityAcp(model, context, options, acpManager, {
      resumeSessionId: inspected.persisted?.sessionId,
      resumeFirstMessageKey: inspected.persisted?.firstMessageKey,
      resumeCheckpoints: inspected.persisted?.checkpoints,
      forkCandidate,
      compactedSinceLastSession: inspected.compactedSinceLastSession,
      allowSlashCommand,
      cwd: liveCtx?.cwd,
    });
  };

  registerCompatApiProvider(streamAcpOnly);

  // Refresh the catalog from `agy models` on session start so newly enabled models
  // are available in both interactive and headless print modes.
  pi.on("session_start", async (event, ctx) => {
    const cache = getSessionProcessCache();
    const reason = (event as { reason?: string } | undefined)?.reason;
    const isSessionReplacement = isSessionReplacementReason(reason);
    if (reason === "reload") {
      cache.lastCatalogRefreshAt = undefined;
      cache.lastAccountIdentityAt = undefined;
    }
    if (isSessionReplacement && !activeAccountHash && cache.lastAccountHash) {
      activeAccountHash = cache.lastAccountHash;
      acpManager.setAccountHash(activeAccountHash);
    }
    sessionLifecycleActive = true;
    inMainTurn = false;
    acpManager.ui.setContext(ctx);
    resumeSuppressed = false;
    pendingForkCandidate = undefined;
    persistedAcpSession = inspectPersistedAcpSession(ctx, activeAccountHash).persisted;
    if (process.env.PI_OFFLINE !== undefined) return;
    const now = Date.now();
    if (ctx.hasUI && ctx.cwd) {
      if (
        !isSessionReplacement ||
        now - (cache.lastAccountIdentityAt ?? 0) > ACCOUNT_IDENTITY_TTL_MS
      ) {
        void refreshAccountIdentity(ctx.cwd).catch(() => {});
      }
      const warmup = resolveAcpWarmupMode();
      if (warmup === "always" || (warmup === "adaptive" && ctx.model?.provider === PROVIDER_ID)) {
        void acpManager.warm(ctx.cwd).catch(() => {});
      }
    }
    if (typeof ctx.modelRegistry?.refresh !== "function") return;
    if (isSessionReplacement && now - (cache.lastCatalogRefreshAt ?? 0) <= CATALOG_REFRESH_TTL_MS) {
      return;
    }
    try {
      const refresh = ctx.modelRegistry.refresh({ providers: [PROVIDER_ID] }).then(() => {
        cache.lastCatalogRefreshAt = Date.now();
      });
      if (ctx.hasUI) void refresh.catch(() => {});
      else await refresh;
    } catch {
      // Last-known-good catalog stays in place. Re-run /login antigravity or /reload to refresh.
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
    if (!acpManager.getSnapshot().alive) {
      if (process.env.PI_OFFLINE === undefined && resolveAcpWarmupMode() !== "off") {
        void acpManager.warm(ctx.cwd).catch(() => {});
      }
      return;
    }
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

  const captureForkCandidate = () => {
    const sid = acpManager.getSnapshot().sessionId ?? persistedAcpSession?.sessionId;
    const cps =
      acpManager.getCheckpoints().length > 0
        ? [...acpManager.getCheckpoints()]
        : persistedAcpSession?.checkpoints
          ? [...persistedAcpSession.checkpoints]
          : [];
    pendingForkCandidate = sid && cps.length > 0 ? { sessionId: sid, checkpoints: cps } : undefined;
  };

  pi.on("session_before_switch", async () => {
    pendingForkCandidate = undefined;
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    await acpManager.resetSession();
  });

  pi.on("session_before_fork", async () => {
    captureForkCandidate();
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    await acpManager.resetSession();
  });

  pi.on("session_tree", async () => {
    captureForkCandidate();
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    await acpManager.resetSession();
  });

  pi.on("session_compact", async () => {
    pendingForkCandidate = undefined;
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    await acpManager.resetSession();
  });

  pi.on("session_shutdown", async (event) => {
    const reason = (event as { reason?: string } | undefined)?.reason;
    const isSessionReplacement = isSessionReplacementReason(reason);
    sessionLifecycleActive = false;
    inMainTurn = false;
    pendingForkCandidate = undefined;
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    const tasks: Array<Promise<unknown>> = [
      acpManager.shutdown(),
      ...Array.from(activeHelperDisposers, (dispose) => dispose()),
    ];
    if (!isSessionReplacement) {
      tasks.push(shutdownScopedAcpHelper(), shutdownAllSharedAcpHosts());
    }
    await Promise.allSettled(tasks);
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

  const applySwitchedProfile = async (targetProfile: string, cwd?: string) => {
    const cache = getSessionProcessCache();
    cache.lastCatalogRefreshAt = undefined;
    cache.lastAccountIdentityAt = undefined;
    const snap = setActiveAgyProfile(targetProfile);
    pendingForkCandidate = undefined;
    persistedAcpSession = undefined;
    resumeSuppressed = true;
    await acpManager.recycle(cwd);
    const login = await getAgyLoginStatus({ profileSnapshot: snap });
    if (login.accountHash) {
      activeAccountHash = login.accountHash;
      cache.lastAccountHash = activeAccountHash;
      cache.lastAccountIdentityAt = Date.now();
      acpManager.setAccountHash(activeAccountHash);
    } else {
      activeAccountHash = undefined;
      cache.lastAccountHash = undefined;
      acpManager.setAccountHash(undefined);
    }
    if (
      login.signedIn &&
      cwd &&
      process.env.PI_OFFLINE === undefined &&
      resolveAcpWarmupMode() !== "off"
    ) {
      void acpManager.warm(cwd).catch(() => {});
    }
    return { snap, login };
  };

  const loginViaAgy = async (callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> => {
    const cwd = acpManager.ui.context?.cwd;
    const runProfileLogin = async (profile?: string) => {
      const res = await loginAgyProfile({
        profile,
        signal: callbacks.signal,
        suppressBrowserLaunch: typeof callbacks.onAuth === "function",
        onAuthUrl: (url) => {
          callbacks.onAuth?.({
            url,
            instructions:
              "Choose your Google account in the browser on this computer, then return to Pi.",
          });
        },
        onProgress: (msg) => callbacks.onProgress?.(msg),
      });
      await applySwitchedProfile(res.profile, cwd);
    };

    if (!supportsMultiAccountProfiles()) {
      await runAgyLogin({
        profile: getActiveAgyProfile(),
        signal: callbacks.signal,
        onProgress: (msg) => callbacks.onProgress?.(msg),
      });
      await refreshAccountIdentity(cwd);
      return { ...ACP_MARKER_CREDENTIALS };
    }

    if (typeof callbacks.onSelect !== "function") {
      await runProfileLogin(getActiveAgyProfile());
      return { ...ACP_MARKER_CREDENTIALS };
    }

    const ADD_NEW_ID = "__add_new__";
    const REMOVE_ID = "__remove__";
    const BACK_ID = "__back__";

    while (true) {
      callbacks.signal?.throwIfAborted();
      callbacks.onProgress?.("Checking Antigravity accounts…");
      const active = getActiveAgyProfile();
      const profiles = listAgyProfiles();
      const statuses = await Promise.all(
        profiles.map(async (p) => ({
          ...p,
          login: await getAgyLoginStatus({ profile: p.name, signal: callbacks.signal }),
        })),
      );
      const options = statuses.map((item) => {
        const marker = item.name === active ? " (active)" : "";
        const state = item.login.signedIn ? item.login.email || "signed in" : "signed out";
        return {
          id: `profile:${item.name}`,
          label: `${item.name}${marker} — ${state}`,
        };
      });
      options.push({ id: ADD_NEW_ID, label: "+ Sign in with Google (new account)" });
      const removable = statuses.filter((s) => s.name !== DEFAULT_AGY_PROFILE);
      if (removable.length > 0) {
        options.push({ id: REMOVE_ID, label: "Remove an account…" });
      }

      const choice = await callbacks.onSelect({
        message: "Select Antigravity account:",
        options,
      });
      if (!choice) {
        throw new Error("Login cancelled");
      }

      if (choice === ADD_NEW_ID) {
        await runProfileLogin(undefined);
        return { ...ACP_MARKER_CREDENTIALS };
      }

      if (choice === REMOVE_ID) {
        const target = await callbacks.onSelect({
          message: "Remove which Antigravity account?",
          options: [
            ...removable.map((item) => ({
              id: item.name,
              label: `${item.name} — ${item.login.signedIn ? item.login.email || "signed in" : "signed out"}`,
            })),
            { id: BACK_ID, label: "← Back" },
          ],
        });
        if (!target || target === BACK_ID) continue;
        const wasActive = getActiveAgyProfile() === target;
        if (wasActive) {
          await acpManager.recycle(cwd);
        }
        await removeAgyProfile(target);
        if (wasActive) {
          await applySwitchedProfile(DEFAULT_AGY_PROFILE, cwd);
        }
        callbacks.onProgress?.(`Removed Antigravity account "${target}".`);
        continue;
      }

      if (choice.startsWith("profile:")) {
        const targetName = choice.slice("profile:".length);
        const picked = statuses.find((s) => s.name === targetName);
        if (!picked) continue;
        if (picked.login.signedIn) {
          await applySwitchedProfile(picked.name, cwd);
          return { ...ACP_MARKER_CREDENTIALS };
        }
        await runProfileLogin(picked.name);
        return { ...ACP_MARKER_CREDENTIALS };
      }
    }
  };

  const providerConfig = {
    name: PROVIDER_NAME,
    baseUrl: ACP_BASE_URL,
    api: ANTIGRAVITY_API,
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

  pi.registerCommand("antigravity-acp", {
    description:
      "Inspect or configure Antigravity ACP (status | mode <default|accept-edits|auto|plan> | auto-approve [on|off] | restart | clean | debug [on|off] | reset)",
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
              `Current ACP mode: ${acpManager.currentMode}\nUsage: /antigravity-acp mode <${ACP_MODES.join("|")}>`,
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
            `Antigravity ACP auto-approve: ${acpManager.isAutoApprove ? "ENABLED" : "DISABLED"}\nUsage: /antigravity-acp auto-approve <on|off>`,
            "info",
          );
          return;
        }

        if (sub === "debug") {
          const flag = (tokens[1] || "").toLowerCase();
          let enabled: boolean;
          if (flag === "on" || flag === "true" || flag === "1") {
            acpManager.setDebugEnabled(true);
            enabled = true;
          } else if (flag === "off" || flag === "false" || flag === "0") {
            acpManager.setDebugEnabled(false);
            enabled = false;
          } else {
            enabled = acpManager.toggleDebug();
          }
          emitCommandOutput(
            ctx,
            enabled
              ? "Antigravity ACP local timing/count logs: ENABLED (prompts and tool arguments are excluded)."
              : "Antigravity ACP local timing/count logs: DISABLED.",
            "info",
          );
          return;
        }

        if (sub === "restart") {
          await acpManager.recycle(ctx.cwd);
          await refreshAccountIdentity(ctx.cwd);
          if (process.env.PI_OFFLINE === undefined && resolveAcpWarmupMode() !== "off") {
            await acpManager.warm(ctx.cwd);
          }
          emitCommandOutput(
            ctx,
            "Antigravity ACP host restarted. In-flight turns drain on the previous process; new turns use the fresh process.",
            "info",
          );
          return;
        }

        if (sub === "clean") {
          if (acpManager.getActiveTurn()) {
            emitCommandOutput(
              ctx,
              "Wait for the active Antigravity turn to finish before running `/antigravity-acp clean`.",
              "warning",
            );
            return;
          }
          const targetId = acpManager.getSnapshot().sessionId || persistedAcpSession?.sessionId;
          if (!targetId) {
            emitCommandOutput(ctx, "No linked Antigravity conversation to clean.", "info");
            return;
          }
          pendingForkCandidate = undefined;
          persistedAcpSession = undefined;
          resumeSuppressed = true;
          await acpManager.resetSession();
          const cleaned = await cleanAgyConversation(targetId);
          emitCommandOutput(
            ctx,
            cleaned
              ? `Deleted Antigravity conversation copy (${targetId}). Pi kept its local chat transcript.`
              : `Could not delete Antigravity conversation (${targetId}). Run \`agy conversations clean --yes ${targetId}\` manually if needed.`,
            cleaned ? "info" : "warning",
          );
          return;
        }

        if (sub === "reset") {
          pendingForkCandidate = undefined;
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
            "Run any Antigravity command directly with: /antigravity-acp run /<command> [args]",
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
              "Usage: /antigravity-acp run /<agy-command> [args]  (e.g. /antigravity-acp run /plan refactor auth)",
              "warning",
            );
            return;
          }
          const payload = forward.startsWith("/") ? forward : `/${forward}`;
          if (typeof pi.sendUserMessage === "function") {
            nextAllowSlashCommand = true;
            pi.sendUserMessage(payload, { expandPromptTemplates: false });
          } else {
            emitCommandOutput(ctx, `Send this prompt in chat: ${payload}`, "info");
          }
          return;
        }

        const snap = acpManager.getSnapshot();
        const hs = snap.hostStats;
        const m = snap.lastMetrics;
        const lines = [
          "Antigravity ACP",
          `transport=${describeAntigravityTransport()}`,
          `profile=${snap.profile || DEFAULT_AGY_PROFILE}`,
          `serverAlive=${snap.alive}`,
          `agentVersion=${snap.agentVersion || "not-started"}`,
          `tier=${snap.tierName || "unknown"}`,
          `sessionId=${snap.sessionId || persistedAcpSession?.sessionId || "none"}`,
          `mode=${snap.mode}`,
          `autoApprove=${snap.autoApprove ? "enabled" : "disabled"}`,
          `piToolsBridged=${snap.piToolsBridged} (server=${snap.bridgeServerName || "pi"})`,
          `activeModel=${snap.modelId || "default"}${snap.thoughtLevel ? ` (${snap.thoughtLevel})` : ""}`,
          ...(hs
            ? [
                `host=starts:${hs.starts} startupMs:${hs.startupMs} activeSessions:${hs.activeSessions} draining:${hs.draining}`,
              ]
            : []),
          `sessionStats=forks:${snap.forks ?? 0} rebuilds:${snap.rebuilds ?? 0} debug:${snap.debug ? "on" : "off"}`,
          ...(m
            ? [
                `lastTurn=${m.model} (${m.thinkingLevel ?? "default"}) mode=${m.mode} source=${m.source} firstTokenMs=${m.firstTokenMs ?? "-"} elapsedMs=${m.elapsedMs ?? "-"} tools=${m.bridgedTools} (${m.toolsMs}ms) native=${m.nativeTools}`,
              ]
            : []),
          "",
          "Usage:",
          `  /antigravity-acp mode <${ACP_MODES.join("|")}>`,
          "  /antigravity-acp auto-approve <on|off>",
          "  /antigravity-acp commands",
          "  /antigravity-acp run /<command> [args]",
          "  /antigravity-acp restart",
          "  /antigravity-acp clean",
          "  /antigravity-acp debug [on|off]",
          "  /antigravity-acp reset",
          "",
          "Accounts & models: use native /login antigravity and /model.",
        ];
        emitCommandOutput(ctx, lines.join("\n"), "info");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emitCommandOutput(ctx, `Antigravity ACP command failed: ${redactSecrets(msg)}`, "error");
      }
    },
  });

  pi.registerCommand("antigravity-usage", {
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

  pi.registerCommand("antigravity-credits", {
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
          "  /antigravity-credits on   - Enable `useG1Credits` in agy settings",
          "  /antigravity-credits off  - Disable `useG1Credits` in agy settings",
        ];
        emitCommandOutput(ctx, lines.join("\n"), "info");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        emitCommandOutput(ctx, `Failed to update agy credit settings: ${msg}`, "error");
      }
    },
  });

  pi.registerCommand("antigravity-image", {
    description:
      "Generate an image via official `agy acp` (usage: /antigravity-image [--ratio 16:9] [--path file.png] <prompt>)",
    handler: async (args, ctx) => {
      const parsed = parseImageCommandArgs(args || "");
      if (!parsed.prompt) {
        emitCommandOutput(
          ctx,
          "Usage: /antigravity-image [--ratio 16:9] [--path file.png] <prompt>",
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

  pi.registerCommand("antigravity-search", {
    description:
      "Search the web via official `agy acp` (usage: /antigravity-search [--thinking] [--url <url>] <query>)",
    handler: async (args, ctx) => {
      const parsed = parseSearchCommandArgs(args || "");
      if (!parsed.query) {
        emitCommandOutput(
          ctx,
          "Usage: /antigravity-search [--thinking] [--url <url>] <query>",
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

  pi.registerCommand("antigravity-fetch", {
    description: "Read a public web page as Markdown (usage: /antigravity-fetch [--raw] <url>)",
    handler: async (args, ctx) => {
      const parsed = parseFetchCommandArgs(args || "");
      if (!parsed.url) {
        emitCommandOutput(ctx, "Usage: /antigravity-fetch [--raw] <url>", "warning");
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

  pi.registerCommand("antigravity-doctor", {
    description: "Run active Antigravity ACP connectivity, sign-in, and loopback MCP diagnostics",
    handler: async (_args, ctx) => {
      const d = getLastDiagnostics();
      const credits = getAgyCreditsStatus();
      const checks: string[] = [];
      const bin = resolveAgyBinary();
      checks.push(
        bin
          ? `cliCheck=ok (${bin})`
          : "cliCheck=MISSING (install `agy` or set ANTIGRAVITY_ACP_BIN)",
      );

      if (bin) {
        const login = await getAgyLoginStatus({ binary: bin });
        checks.push(
          login.signedIn
            ? `authCheck=ok (profile=${login.profile}, account=${login.accountHash ? login.accountHash.slice(0, 12) : "signed-in"})`
            : `authCheck=FAILED (profile=${login.profile}, ${login.error || "run `agy login`"})`,
        );
        if (login.signedIn) {
          try {
            const health = await acpManager.checkHealth(ctx.cwd);
            checks.push(
              `acpCheck=ok (version=${health.agentVersion || "unknown"}, startupMs=${health.startupMs})`,
            );
            checks.push(`mcpLoopbackPing=${health.mcpPingOk ? "ok" : "skipped"}`);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            checks.push(`acpCheck=FAILED (${redactSecrets(msg)})`);
          }
        }
      }

      const acpSnap = acpManager.getSnapshot();
      const hs = acpSnap.hostStats;
      const m = acpSnap.lastMetrics;
      const lines = [
        `provider=${PROVIDER_ID}`,
        `transport=${describeAntigravityTransport()}`,
        ...checks,
        `acpServerAlive=${acpSnap.alive}`,
        `acpAgentVersion=${acpSnap.agentVersion || "not-started"}`,
        `acpSessionId=${acpSnap.sessionId || persistedAcpSession?.sessionId || "none"}`,
        `acpMode=${acpSnap.mode}${acpSnap.mode === "auto" || acpSnap.mode === "accept-edits" ? " (warning: some native calls skip Pi approval)" : ""}`,
        `acpAutoApprove=${acpSnap.autoApprove ? "enabled" : "disabled"}`,
        `piToolsBridged=${acpSnap.piToolsBridged} (server=${acpSnap.bridgeServerName || "pi"})`,
        `aiCreditOverages=${credits.enabled ? "enabled" : "disabled"}`,
        ...(acpSnap.tierName ? [`acpTier=${acpSnap.tierName}`] : []),
        ...(hs
          ? [
              `hostStats=starts:${hs.starts} startupMs:${hs.startupMs} activeSessions:${hs.activeSessions} draining:${hs.draining}`,
            ]
          : []),
        ...(m
          ? [
              `lastTurnMetrics=model:${m.model} source:${m.source} firstTokenMs:${m.firstTokenMs ?? "-"} elapsedMs:${m.elapsedMs ?? "-"} bridgedTools:${m.bridgedTools}(${m.toolsMs}ms) nativeTools:${m.nativeTools}`,
            ]
          : []),
        `lastResolvedRuntimeModel=${d.resolvedRuntimeModel || "none"}`,
        `lastEndpoint=${d.endpoint || "none"}`,
        `lastStatus=${d.status ?? "none"}`,
        ...(d.latencyMs !== undefined ? [`lastLatencyMs=${d.latencyMs}`] : []),
        `lastError=${d.error ? redactSecrets(d.error) : "none"}`,
        "commands=/antigravity-acp /antigravity-usage /antigravity-credits /antigravity-doctor /antigravity-image /antigravity-search /antigravity-fetch",
      ];
      emitCommandOutput(ctx, `Antigravity doctor\n${lines.join("\n")}`);
    },
  });
}
