import type { Tool } from "@earendil-works/pi-ai";
import type { RegisteredMcpServer } from "@earendil-works/pi-coding-agent";
import { getAntigravityRequestModelId } from "../models/models.ts";
import { isRecord } from "../utils/util.ts";
import type { AcpTurnCheckpoint } from "./checkpoints.ts";
import {
  AcpHost,
  getSharedAcpHost,
  type AcpHostBackend,
  type AcpHostListener,
  type AcpHostStats,
} from "./host.ts";
import {
  PiMcpToolBridge,
  buildPiToolsSystemPromptAppend,
  computeBridgeServerName,
  filterPiToolsForAcpBridge,
  mcpToolPrefix,
  type IncomingPiToolCall,
} from "./mcp-bridge.ts";
import type { AcpTurnMetrics, AcpTurnMetricsSnapshot, AcpTurnSource } from "./metrics.ts";
import type { AcpClient, AcpClientOptions, AcpSessionUpdateHandler } from "./process.ts";
import { getActiveAgyProfile } from "./profiles.ts";
import {
  AcpRpcError,
  type AcpConfigOption,
  type AcpMcpServer,
  type AcpModelInfo,
  type AcpPromptBlock,
  type AcpPromptUsage,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionUpdateNotification,
} from "./protocol.ts";
import { computeRulesSignature } from "./rules.ts";
import { isAcpAutoApproveEnabled, resolveAcpInitialMode, type AcpMode } from "./transport.ts";
import { AcpUiBridge } from "./ui.ts";

export type AcpAvailableCommand = {
  name: string;
  description?: string;
};

export type AcpSessionSnapshot = {
  alive: boolean;
  binaryPath?: string;
  agentVersion?: string;
  sessionId?: string;
  cwd?: string;
  mode: AcpMode;
  autoApprove: boolean;
  modelId?: string;
  thoughtLevel?: string;
  tierName?: string;
  availableModels: AcpModelInfo[];
  availableCommands: AcpAvailableCommand[];
  piToolsBridged: number;
  bridgeServerName?: string;
  profile?: string;
  rebuilds?: number;
  forks?: number;
  debug?: boolean;
  hostStats?: AcpHostStats;
  lastMetrics?: AcpTurnMetricsSnapshot;
};

export type HeadlessDeniedNativeTool = {
  name: string;
  kind?: string;
  title?: string;
};

/**
 * In-flight ACP `session/prompt` turn that may span multiple Pi `streamSimple`
 * invocations as `agy acp` calls Pi tools via the local `pi` MCP bridge.
 */
export type ActiveAcpTurnController = {
  sessionId: string;
  suspendedCalls: Map<string, IncomingPiToolCall>;
  toolRounds: number;
  lastContextUsed?: number;
  lastContextSize?: number;
  lastMessageId?: string;
  lastTurnUsage?: AcpPromptUsage;
  parkedTimedOut?: boolean;
  parkedCallIds?: Set<string>;
  supportsNativeSteering?: boolean;
  metrics?: AcpTurnMetrics;
  settledPromise?: Promise<void>;
  cancel: (reason?: string) => void;
  attachSink: (sink: ActiveAcpTurnSink) => void;
  detachSink: () => void;
  armParkTimer?: (ms: number) => void;
  clearParkTimer?: () => void;
  steer?: (blocks: AcpPromptBlock[], signal?: AbortSignal) => Promise<void>;
  recordHeadlessDeniedNativeTool?: (tool: HeadlessDeniedNativeTool) => void;
  pauseWatchdog?: () => void;
  resumeWatchdog?: () => void;
};

export type ActiveAcpTurnSink = {
  onThinking: (delta: string) => void;
  onText: (delta: string) => void;
  onToolBatch: (calls: IncomingPiToolCall[]) => void;
  onPromptDone: (result: { stopReason?: string; usage?: AcpPromptUsage }) => void;
  onPromptError: (error: Error, aborted: boolean, usage?: AcpPromptUsage) => void;
  onActivity?: () => void;
  onPauseWatchdog?: () => void;
  onResumeWatchdog?: () => void;
};

/**
 * Convert Pi registered MCP servers to the ACP `mcpServers` schema supported by `agy acp`.
 */
export function convertPiMcpServersToAcp(
  servers: readonly RegisteredMcpServer[] | undefined,
): AcpMcpServer[] {
  if (!servers || servers.length === 0) return [];
  const result: AcpMcpServer[] = [];
  for (const server of servers) {
    const name = server.name;
    const cfg: unknown = server.config;
    if (!isRecord(cfg)) continue;
    if (typeof cfg.command === "string" && cfg.command.trim()) {
      const args = Array.isArray(cfg.args)
        ? cfg.args.filter((a): a is string => typeof a === "string")
        : [];
      const envObj = isRecord(cfg.env) ? cfg.env : {};
      const env = Object.entries(envObj)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string")
        .map(([k, v]) => ({ name: k, value: v }));
      result.push({ name, command: cfg.command, args, env });
      continue;
    }
    if (typeof cfg.url === "string" && /^https?:\/\//i.test(cfg.url)) {
      const headerObj = isRecord(cfg.headers) ? cfg.headers : {};
      const headers = Object.entries(headerObj)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string")
        .map(([k, v]) => ({ name: k, value: v }));
      result.push({ type: "http", name, url: cfg.url, headers });
    }
  }
  return result;
}

function mapThinkingLevelToAcp(
  level: string | undefined,
  availableValues: readonly string[],
): string | undefined {
  if (!level || availableValues.length === 0) return undefined;
  const normalized = level.toLowerCase();
  if (availableValues.includes(normalized)) return normalized;
  const fallbackOrder: Record<string, string[]> = {
    off: ["low", "minimal", "medium"],
    minimal: ["low", "medium"],
    low: ["low", "medium"],
    medium: ["medium", "low", "high"],
    high: ["high", "medium", "xhigh"],
    xhigh: ["xhigh", "high", "medium"],
    max: ["xhigh", "high", "medium"],
  };
  const candidates = fallbackOrder[normalized] ?? [];
  return candidates.find((c) => availableValues.includes(c));
}

function stripThinkingSuffix(modelId: string): string {
  return modelId.replace(/-(?:extra-low|extra-high|xhigh|thinking|minimal|medium|high|low)$/, "");
}

function extractTierName(meta: unknown): string | undefined {
  if (!isRecord(meta)) return undefined;
  const agy = meta.antigravity;
  if (!isRecord(agy)) return undefined;
  const tier = agy.tier;
  if (!isRecord(tier)) return undefined;
  return typeof tier.name === "string" ? tier.name : undefined;
}

function pickAllowPermission(params: AcpRequestPermissionParams): AcpRequestPermissionResult {
  const options = params.options ?? [];
  const allow =
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => /\ballow\b|\bapprove\b|\byes\b/i.test(o.name));
  return allow
    ? { outcome: { outcome: "selected", optionId: allow.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

function isFatalResumeError(error: unknown): boolean {
  if (!(error instanceof AcpRpcError)) return true;
  return /quota|unauthenticated|unauthorized|rate.?limit|credential|resource.?exhausted/i.test(
    error.message,
  );
}

type AcpToolCall = NonNullable<AcpRequestPermissionParams["toolCall"]>;

function getToolCallInput(toolCall: AcpToolCall): Record<string, unknown> | undefined {
  if (isRecord(toolCall.args)) return toolCall.args;
  if (isRecord(toolCall.rawInput)) return toolCall.rawInput;
  return undefined;
}

function getToolCallFilePath(toolCall: AcpToolCall): string | undefined {
  const input = getToolCallInput(toolCall);
  if (typeof input?.Path === "string") return input.Path;
  if (typeof input?.path === "string") return input.path;
  const path = toolCall.locations?.[0]?.path;
  return typeof path === "string" ? path : undefined;
}

/** Internal bridge steps that can bypass ACP approval; Pi handles its own tool permissions. */
export function isInternalPiMcpToolCall(
  toolCall: AcpToolCall | undefined,
  bridgeServerName: string,
): boolean {
  if (!toolCall) return false;
  const rawName = toolCall.name;
  if (rawName && rawName.startsWith(mcpToolPrefix(bridgeServerName))) {
    return true;
  }
  const name = rawName?.toLowerCase();
  if (name === "call_mcp_tool") {
    const input = getToolCallInput(toolCall);
    const serverName = typeof input?.ServerName === "string" ? input.ServerName : input?.serverName;
    return serverName === bridgeServerName;
  }
  if (name !== "read_file") return false;

  const path = getToolCallFilePath(toolCall);
  if (!path) return false;
  const segments = path.split(/[/\\]+/);
  return (
    !segments.includes("..") &&
    segments.some(
      (segment, i) =>
        segment === "mcp" && segments[i + 1] === bridgeServerName && !!segments[i + 2],
    )
  );
}

/** Hide agy's offloaded tool output reads in the widget, without bypassing approval. */
export function isAgySpillFileRead(toolCall: AcpToolCall | undefined): boolean {
  if (!toolCall) return false;
  const name = toolCall.name?.toLowerCase();
  const isReadTool =
    name === "read_file" ||
    (!name && (toolCall.kind?.toLowerCase() === "read" || /^file\s/i.test(toolCall.title || "")));
  if (!isReadTool) return false;
  const path = getToolCallFilePath(toolCall);
  return !!path && /(?:^|[/\\])brain[/\\][^/\\]+[/\\]\.system_generated[/\\]steps[/\\]/i.test(path);
}

export type SessionPersistencePayload = {
  sessionId: string;
  cwd: string;
  firstMessageKey?: string;
  checkpoints?: readonly AcpTurnCheckpoint[];
  accountHash?: string;
};

/**
 * Coordinates the persistent `agy acp` process (backed by a shared or isolated
 * `AcpHost`), local Pi MCP tool bridge, ACP session state, model/thinking/mode
 * synchronization, checkpoints/forking, metrics, and Pi UI callbacks.
 */
export class AcpSessionManager {
  readonly ui = new AcpUiBridge();
  readonly mcpBridge = new PiMcpToolBridge("pi");
  private readonly clientFactory?: (options: AcpClientOptions) => AcpClient;
  private readonly clientOptions: AcpClientOptions;
  private readonly enablePiToolsBridge: boolean;
  private readonly useSharedHost: boolean;
  private readonly externalHost?: AcpHost;
  private ownedHost?: AcpHost;
  private activeHost?: AcpHost;
  private backend?: AcpHostBackend;
  private listenerSessionId?: string;
  private shutdownGeneration = 0;
  private sessionId?: string;
  private sessionCwd?: string;
  private initialToolsSignature?: string;
  private bridgedToolsSignature = "";
  private forwardedRulesSignature = "";
  private mode: AcpMode;
  private autoApprove: boolean;
  private availableModels: AcpModelInfo[] = [];
  private availableCommands: AcpAvailableCommand[] = [];
  private configOptions: AcpConfigOption[] = [];
  private currentModelId?: string;
  private currentThoughtLevel?: string;
  private tierName?: string;
  private syncedUserTurns = 0;
  private syncedFirstMessageKey: string | undefined;
  private checkpoints: AcpTurnCheckpoint[] = [];
  private accountHash?: string;
  private lastKnownContextUsed: number | undefined;
  private pendingCancellation: Promise<void> | undefined;
  private activeTurnAbortSignal?: AbortSignal;
  private activeTurn?: ActiveAcpTurnController;
  private parkedContinuation?: {
    sessionId: string;
    callIds: Set<string>;
    settledPromise?: Promise<void>;
  };
  private readonly externalUpdateListeners = new Set<AcpSessionUpdateHandler>();
  private getMcpServersFn?: () => readonly RegisteredMcpServer[];
  private onSessionIdChanged?: (
    sessionId: string,
    cwd: string,
    firstMessageKey?: string,
    checkpoints?: readonly AcpTurnCheckpoint[],
    accountHash?: string,
  ) => void;
  private onSessionReset?: () => void;
  private rebuilds = 0;
  private forks = 0;
  private debugLogging = false;
  private lastMetrics?: AcpTurnMetricsSnapshot;

  constructor(options?: {
    clientOptions?: AcpClientOptions;
    clientFactory?: (options: AcpClientOptions) => AcpClient;
    host?: AcpHost;
    useSharedHost?: boolean;
    mode?: AcpMode;
    autoApprove?: boolean;
    enablePiToolsBridge?: boolean;
  }) {
    this.clientOptions = options?.clientOptions ?? {};
    this.clientFactory = options?.clientFactory;
    this.externalHost = options?.host;
    // Share the workspace AcpHost only when explicitly opted in and no custom test clientOptions/factory is supplied.
    this.useSharedHost = Boolean(
      options?.useSharedHost &&
      !options?.clientOptions &&
      !options?.clientFactory &&
      !options?.host,
    );
    this.mode = options?.mode ?? resolveAcpInitialMode();
    this.autoApprove = options?.autoApprove ?? isAcpAutoApproveEnabled();
    this.enablePiToolsBridge = options?.enablePiToolsBridge ?? true;
  }

  setMcpServersProvider(fn: () => readonly RegisteredMcpServer[]): void {
    this.getMcpServersFn = fn;
  }

  setSessionPersistenceCallback(
    cb: (
      sessionId: string,
      cwd: string,
      firstMessageKey?: string,
      checkpoints?: readonly AcpTurnCheckpoint[],
      accountHash?: string,
    ) => void,
  ): void {
    this.onSessionIdChanged = cb;
  }

  setSessionResetCallback(cb: () => void): void {
    this.onSessionReset = cb;
  }

  setActiveTurnSignal(signal: AbortSignal | undefined): void {
    this.activeTurnAbortSignal = signal;
  }

  getActiveTurn(): ActiveAcpTurnController | undefined {
    return this.activeTurn;
  }

  setActiveTurn(turn: ActiveAcpTurnController | undefined): void {
    this.activeTurn = turn;
  }

  getParkedContinuation():
    { sessionId: string; callIds: Set<string>; settledPromise?: Promise<void> } | undefined {
    return this.parkedContinuation;
  }

  setParkedContinuation(
    continuation:
      { sessionId: string; callIds: Set<string>; settledPromise?: Promise<void> } | undefined,
  ): void {
    this.parkedContinuation = continuation;
  }

  getAccountHash(): string | undefined {
    return this.accountHash;
  }

  setAccountHash(accountHash: string | undefined): void {
    this.accountHash = accountHash;
  }

  getCheckpoints(): readonly AcpTurnCheckpoint[] {
    return this.checkpoints;
  }

  setCheckpoints(checkpoints: readonly AcpTurnCheckpoint[]): void {
    this.checkpoints = [...checkpoints];
  }

  persistSessionState(firstMessageKey?: string): void {
    if (!this.sessionId || !this.sessionCwd) return;
    this.onSessionIdChanged?.(
      this.sessionId,
      this.sessionCwd,
      firstMessageKey ?? this.syncedFirstMessageKey,
      this.checkpoints.length > 0 ? this.checkpoints : undefined,
      this.accountHash,
    );
  }

  recordMetrics(snapshot: AcpTurnMetricsSnapshot): void {
    this.lastMetrics = snapshot;
    if (this.debugLogging) {
      console.info("pi-antigravity", snapshot);
    }
  }

  getLastMetrics(): AcpTurnMetricsSnapshot | undefined {
    return this.lastMetrics;
  }

  get isDebugEnabled(): boolean {
    return this.debugLogging;
  }

  setDebugEnabled(enabled: boolean): void {
    this.debugLogging = enabled;
  }

  toggleDebug(): boolean {
    this.debugLogging = !this.debugLogging;
    return this.debugLogging;
  }

  incrementRebuilds(): void {
    this.rebuilds += 1;
  }

  incrementForks(): void {
    this.forks += 1;
  }

  cancelActiveTurn(reason?: string): void {
    const turn = this.activeTurn;
    if (turn) {
      turn.clearParkTimer?.();
      if (turn.settledPromise) {
        const p: Promise<void> = turn.settledPromise
          .catch(() => {})
          .finally(() => {
            if (this.pendingCancellation === p) {
              this.pendingCancellation = undefined;
            }
          });
        this.pendingCancellation = p;
      }
      // The provider installs the bridge handler together with the active turn, so the
      // handler present here belongs to `turn`. Clear it before releasing ownership:
      // the turn's own cleanup is ownership-guarded and skips it once activeTurn is unset.
      this.mcpBridge.setToolCallHandler(undefined);
      this.activeTurn = undefined;
      turn.cancel(reason);
    }
    this.mcpBridge.rejectAllPending(new Error(reason || "Antigravity ACP turn cancelled"));
  }

  async waitForCancellation(timeoutMs = 4_000): Promise<void> {
    const pending = this.pendingCancellation;
    if (!pending) return;
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  get lastContextUsed(): number | undefined {
    return this.lastKnownContextUsed;
  }

  setLastContextUsed(used: number | undefined): void {
    this.lastKnownContextUsed = used;
  }

  get isAutoApprove(): boolean {
    return this.autoApprove;
  }

  setAutoApprove(enabled: boolean): void {
    this.autoApprove = enabled;
    this.updateStatusBadge();
  }

  get currentMode(): AcpMode {
    return this.mode;
  }

  get syncedTurnCount(): number {
    return this.syncedUserTurns;
  }

  get syncedFirstMessage(): string | undefined {
    return this.syncedFirstMessageKey;
  }

  markFirstMessageSent(firstMessageKey: string | undefined): void {
    this.syncedFirstMessageKey = firstMessageKey;
  }

  markTurnSynced(userTurnCount: number, firstMessageKey?: string): void {
    this.syncedUserTurns = userTurnCount;
    this.syncedFirstMessageKey = firstMessageKey;
  }

  getHostStats(): AcpHostStats | undefined {
    return (this.activeHost ?? this.externalHost ?? this.ownedHost)?.getStats();
  }

  getSnapshot(): AcpSessionSnapshot {
    const hostStats = this.getHostStats();
    const client = this.backend?.client;
    return {
      alive: client?.isAlive ?? hostStats?.running ?? false,
      binaryPath: client?.binaryPath ?? hostStats?.binaryPath,
      agentVersion: client?.agentInfo?.version ?? hostStats?.agentVersion,
      sessionId: this.sessionId,
      cwd: this.sessionCwd,
      mode: this.mode,
      autoApprove: this.autoApprove,
      modelId: this.currentModelId,
      thoughtLevel: this.currentThoughtLevel,
      tierName: this.tierName,
      availableModels: [...this.availableModels],
      availableCommands: [...this.availableCommands],
      piToolsBridged: this.mcpBridge.currentTools.length,
      bridgeServerName: this.mcpBridge.name,
      profile: getActiveAgyProfile(),
      rebuilds: this.rebuilds,
      forks: this.forks,
      debug: this.debugLogging,
      hostStats,
      lastMetrics: this.lastMetrics,
    };
  }

  onSessionUpdate(handler: AcpSessionUpdateHandler): () => void {
    this.externalUpdateListeners.add(handler);
    return () => {
      this.externalUpdateListeners.delete(handler);
    };
  }

  /**
   * Proactively start and sign in the workspace `agy acp` process ahead of the first prompt.
   */
  async warm(cwd?: string, signal?: AbortSignal): Promise<void> {
    const effectiveCwd = cwd || this.ui.context?.cwd || process.cwd();
    const host = this.resolveHost(effectiveCwd);
    await host.warm(signal);
  }

  /**
   * Gracefully retire the active `agy acp` process so running turns finish while
   * the next session launches on a fresh process.
   */
  async recycle(cwd?: string): Promise<void> {
    const host = this.activeHost ?? this.externalHost ?? this.ownedHost;
    if (host) {
      await host.recycle();
    } else if (cwd) {
      await this.resolveHost(cwd).recycle();
    }
    this.detachListener();
    this.backend = undefined;
    this.sessionId = undefined;
    this.initialToolsSignature = undefined;
    this.bridgedToolsSignature = "";
    this.forwardedRulesSignature = "";
    this.updateStatusBadge();
  }

  /**
   * Actively verify ACP initialization and authenticated loopback MCP bridge ping.
   */
  async checkHealth(
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<{
    agentVersion?: string;
    binaryPath?: string;
    startupMs: number;
    mcpPingOk: boolean;
  }> {
    const effectiveCwd = cwd || this.ui.context?.cwd || process.cwd();
    const host = this.resolveHost(effectiveCwd);
    const backend = await host.get(signal);
    let mcpPingOk = true;
    if (this.enablePiToolsBridge) {
      await this.mcpBridge.check();
      mcpPingOk = true;
    }
    const stats = host.getStats();
    return {
      agentVersion: backend.client.agentInfo?.version ?? stats.agentVersion,
      binaryPath: backend.client.binaryPath ?? stats.binaryPath,
      startupMs: stats.startupMs,
      mcpPingOk,
    };
  }

  async ensureSession(options: {
    cwd?: string;
    resumeSessionId?: string;
    forkFrom?: { sessionId: string; messageId: string };
    firstMessageKey?: string;
    piTools?: readonly Tool[];
    rulesAppend?: string;
    signal?: AbortSignal;
    reset?: boolean;
  }): Promise<{ client: AcpClient; sessionId: string; isFresh: boolean; source: AcpTurnSource }> {
    const expectedGen = this.shutdownGeneration;
    if (options.reset) {
      await this.resetSession();
      this.assertShutdownGeneration(expectedGen);
    }

    const cwd = options.cwd || this.ui.context?.cwd || process.cwd();
    const piTools = this.enablePiToolsBridge
      ? filterPiToolsForAcpBridge(options.piTools ?? [])
      : [];
    const toolsSignature = piTools
      .map((t) => t.name)
      .sort()
      .join(",");
    const rulesSignature = computeRulesSignature(options.rulesAppend);

    if (piTools.length > 0) {
      if (this.initialToolsSignature === undefined) {
        this.initialToolsSignature = toolsSignature;
      }
      const targetServerName = computeBridgeServerName(
        this.mcpBridge.baseName,
        toolsSignature,
        this.initialToolsSignature,
      );
      if (this.mcpBridge.name !== targetServerName) {
        this.mcpBridge.setServerName(targetServerName);
      }
      this.mcpBridge.setTools(piTools);
      await this.mcpBridge.start();
      if (this.shutdownGeneration !== expectedGen && !this.backend) {
        await this.mcpBridge.stop();
      }
      this.assertShutdownGeneration(expectedGen);
    }

    const backend = await this.ensureBackend(cwd, expectedGen, options.signal);
    const client = backend.client;
    this.assertShutdownGeneration(expectedGen);

    // If an active session already matches cwd, toolset, and rules (and no fork/different resume is requested), reuse it.
    if (
      this.sessionId &&
      !backend.retired &&
      this.sessionCwd === cwd &&
      (this.bridgedToolsSignature === toolsSignature || piTools.length === 0) &&
      this.forwardedRulesSignature === rulesSignature &&
      !options.forkFrom
    ) {
      if (!options.resumeSessionId || options.resumeSessionId === this.sessionId) {
        return { client, sessionId: this.sessionId, isFresh: false, source: "active" };
      }
    }

    const mcpServers = convertPiMcpServersToAcp(this.getMcpServersFn?.());
    if (piTools.length > 0) {
      const piServer = this.mcpBridge.toAcpMcpServer();
      if (piServer) {
        mcpServers.unshift(piServer);
      }
    }

    const toolsAppend = buildPiToolsSystemPromptAppend(piTools, this.mcpBridge.name);
    const systemAppend = [toolsAppend, options.rulesAppend].filter(Boolean).join("\n\n");
    const baseMeta: Record<string, unknown> = systemAppend
      ? { antigravity: { systemPrompt: { append: systemAppend } } }
      : {};
    const metaPayload = Object.keys(baseMeta).length > 0 ? { _meta: baseMeta } : {};

    // 1. Try native ACP `session/fork` when branching from a shared completed turn.
    if (options.forkFrom && client.supportsSessionFork) {
      try {
        const forkMeta: Record<string, unknown> = {
          ...baseMeta,
          jetbrains: { air: { fork: { messageId: options.forkFrom.messageId } } },
        };
        const forked = await client.forkSession(
          {
            sessionId: options.forkFrom.sessionId,
            cwd,
            mcpServers,
            _meta: forkMeta,
          },
          options.signal,
        );
        this.assertShutdownGeneration(expectedGen);
        this.detachListener();
        this.sessionId = forked.sessionId;
        this.sessionCwd = cwd;
        this.bridgedToolsSignature = toolsSignature;
        this.forwardedRulesSignature = rulesSignature;
        this.attachListener(backend, this.sessionId);
        this.ingestSessionMeta(forked.models, forked.configOptions, forked._meta);
        if (forked.modes?.currentModeId) {
          this.absorbServerMode(forked.modes.currentModeId);
        }
        await this.applyModeToSession(client, this.sessionId, this.mode, options.signal);
        this.assertShutdownGeneration(expectedGen);
        this.incrementForks();
        this.onSessionIdChanged?.(
          this.sessionId,
          cwd,
          options.firstMessageKey,
          this.checkpoints.length > 0 ? this.checkpoints : undefined,
          this.accountHash,
        );
        this.updateStatusBadge();
        return { client, sessionId: this.sessionId, isFresh: false, source: "fork" };
      } catch (error) {
        this.assertShutdownGeneration(expectedGen);
        if (isFatalResumeError(error)) {
          if (!(error instanceof AcpRpcError)) {
            void this.activeHost?.recycle(backend);
          }
          throw error;
        }
        // Conversation no longer forkable — fall through to fresh session + handoff.
      }
    }

    // 2. Try resuming an existing persisted ACP session (preferring `session/resume`, falling back to `session/load`).
    if (options.resumeSessionId && !options.forkFrom) {
      try {
        const useResume = client.supportsSessionResume;
        const loaded = useResume
          ? await client.resumeSession(
              { sessionId: options.resumeSessionId, cwd, mcpServers, ...metaPayload },
              options.signal,
            )
          : await client.loadSession(
              { sessionId: options.resumeSessionId, cwd, mcpServers, ...metaPayload },
              options.signal,
            );
        this.assertShutdownGeneration(expectedGen);
        this.detachListener();
        this.sessionId = loaded.sessionId || options.resumeSessionId;
        this.sessionCwd = cwd;
        this.bridgedToolsSignature = toolsSignature;
        this.forwardedRulesSignature = rulesSignature;
        this.attachListener(backend, this.sessionId);
        this.ingestSessionMeta(loaded.models, loaded.configOptions, loaded._meta);
        if (loaded.modes?.currentModeId) {
          this.absorbServerMode(loaded.modes.currentModeId);
        }
        await this.applyModeToSession(client, this.sessionId, this.mode, options.signal);
        this.assertShutdownGeneration(expectedGen);
        this.updateStatusBadge();
        return {
          client,
          sessionId: this.sessionId,
          isFresh: false,
          source: useResume ? "resume" : "load",
        };
      } catch (error) {
        this.assertShutdownGeneration(expectedGen);
        if (isFatalResumeError(error)) {
          if (!(error instanceof AcpRpcError)) {
            void this.activeHost?.recycle(backend);
          }
          throw error;
        }
        // Session missing or expired — fall through and create a fresh session.
        this.incrementRebuilds();
      }
    }

    // 3. Create a fresh session.
    const created = await client
      .newSession(
        {
          cwd,
          mcpServers,
          ...metaPayload,
        },
        options.signal,
      )
      .catch((error: unknown) => {
        this.assertShutdownGeneration(expectedGen);
        if (!(error instanceof AcpRpcError)) {
          void this.activeHost?.recycle(backend);
        }
        throw error;
      });
    this.assertShutdownGeneration(expectedGen);
    this.detachListener();
    this.sessionId = created.sessionId;
    this.sessionCwd = cwd;
    this.bridgedToolsSignature = toolsSignature;
    this.forwardedRulesSignature = rulesSignature;
    this.syncedUserTurns = 0;
    this.syncedFirstMessageKey = undefined;
    this.checkpoints = [];
    this.attachListener(backend, this.sessionId);
    this.ingestSessionMeta(created.models, created.configOptions, created._meta);
    await this.applyModeToSession(client, this.sessionId, this.mode, options.signal);
    this.assertShutdownGeneration(expectedGen);
    this.onSessionIdChanged?.(
      this.sessionId,
      cwd,
      options.firstMessageKey,
      undefined,
      this.accountHash,
    );
    this.updateStatusBadge();
    return { client, sessionId: this.sessionId, isFresh: true, source: "new" };
  }

  async syncModelAndThinking(options: {
    modelId: string;
    thinkingLevel?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const client = this.backend?.client;
    if (!client?.isAlive || !this.sessionId) {
      return options.modelId;
    }

    const modelOption = this.configOptions.find(
      (opt) => opt.id === "model" || opt.category === "model",
    );
    const thoughtOption = this.configOptions.find(
      (opt) => opt.id === "thought_level" || opt.category === "thought_level",
    );

    const baseId = stripThinkingSuffix(options.modelId);
    const modelChoices = (modelOption?.options ?? []).map((o) => o.value);

    // Prefer ACP's structured `model` + `thought_level` config options when available.
    if (modelOption && modelChoices.length > 0) {
      const targetModelValue = modelChoices.includes(options.modelId)
        ? options.modelId
        : modelChoices.includes(baseId)
          ? baseId
          : undefined;

      if (targetModelValue && targetModelValue !== this.currentModelId) {
        const res = await client.setConfigOption(
          this.sessionId,
          modelOption.id,
          targetModelValue,
          options.signal,
        );
        if (res.configOptions?.length) this.ingestConfigOptions(res.configOptions);
        this.currentModelId = targetModelValue;
      }

      const refreshedThought = this.configOptions.find(
        (opt) => opt.id === "thought_level" || opt.category === "thought_level",
      );
      const thoughtValues = (refreshedThought?.options ?? thoughtOption?.options ?? []).map(
        (o) => o.value,
      );
      const mappedThought = mapThinkingLevelToAcp(options.thinkingLevel, thoughtValues);
      if (refreshedThought && mappedThought && mappedThought !== this.currentThoughtLevel) {
        const res = await client.setConfigOption(
          this.sessionId,
          refreshedThought.id,
          mappedThought,
          options.signal,
        );
        if (res.configOptions?.length) this.ingestConfigOptions(res.configOptions);
        this.currentThoughtLevel = mappedThought;
      }

      return this.currentThoughtLevel
        ? `${this.currentModelId ?? targetModelValue ?? options.modelId} (${this.currentThoughtLevel})`
        : (this.currentModelId ?? targetModelValue ?? options.modelId);
    }

    // Fallback to `session/set_model` with the runtime variant ID.
    let targetRuntime = options.modelId;
    if (options.thinkingLevel) {
      try {
        targetRuntime = getAntigravityRequestModelId(options.modelId, options.thinkingLevel);
      } catch {
        targetRuntime = options.modelId;
      }
    }
    const availableIds = new Set(this.availableModels.map((m) => m.modelId));
    if (availableIds.size > 0 && !availableIds.has(targetRuntime)) {
      const matched = this.availableModels.find(
        (m) => m.modelId === options.modelId || m.modelId.startsWith(`${baseId}-`),
      );
      if (matched) targetRuntime = matched.modelId;
    }

    if (targetRuntime !== this.currentModelId) {
      try {
        await client.setModel(this.sessionId, targetRuntime, options.signal);
        this.currentModelId = targetRuntime;
      } catch {
        // Ignore if the server already has the requested model or rejects unknown aliases.
      }
    }
    return this.currentModelId ?? targetRuntime;
  }

  async setMode(mode: AcpMode, signal?: AbortSignal): Promise<void> {
    this.mode = mode;
    const client = this.backend?.client;
    if (client?.isAlive && this.sessionId) {
      await this.applyModeToSession(client, this.sessionId, mode, signal);
    }
    this.updateStatusBadge();
  }

  async resetSession(): Promise<void> {
    this.cancelActiveTurn("Antigravity ACP session reset");
    await this.waitForCancellation(2_000);
    this.parkedContinuation = undefined;
    const oldSessionId = this.sessionId;
    const client = this.backend?.client;
    this.detachListener();
    this.sessionId = undefined;
    this.sessionCwd = undefined;
    this.bridgedToolsSignature = "";
    this.forwardedRulesSignature = "";
    this.syncedUserTurns = 0;
    this.syncedFirstMessageKey = undefined;
    this.checkpoints = [];
    this.lastKnownContextUsed = undefined;
    this.currentModelId = undefined;
    this.currentThoughtLevel = undefined;
    this.onSessionReset?.();
    if (oldSessionId && client?.isAlive) {
      await client.closeSession(oldSessionId);
    }
    this.activeHost?.touch();
    this.updateStatusBadge();
  }

  async shutdown(): Promise<void> {
    this.shutdownGeneration++;
    this.cancelActiveTurn("Antigravity ACP shutdown");
    this.parkedContinuation = undefined;
    this.ui.clearTurn();
    this.ui.setStatus(undefined);
    const oldSessionId = this.sessionId;
    const client = this.backend?.client;
    this.detachListener();
    this.sessionId = undefined;
    this.sessionCwd = undefined;
    this.initialToolsSignature = undefined;
    this.bridgedToolsSignature = "";
    this.forwardedRulesSignature = "";
    this.syncedUserTurns = 0;
    this.syncedFirstMessageKey = undefined;
    this.checkpoints = [];
    this.lastKnownContextUsed = undefined;
    this.currentModelId = undefined;
    this.currentThoughtLevel = undefined;
    this.backend = undefined;

    const ownedHost = this.ownedHost;
    this.ownedHost = undefined;
    this.activeHost = undefined;
    try {
      if (oldSessionId && client?.isAlive) {
        await client.closeSession(oldSessionId);
      }
      if (ownedHost) {
        const results = await ownedHost.stop();
        if (results.includes("unconfirmed")) {
          const message = "Antigravity ACP child process did not confirm exit after SIGKILL";
          const context = this.ui.context;
          if (context?.hasUI) {
            context.ui.notify(message, "warning");
          } else {
            console.error(message);
          }
        }
      }
    } finally {
      await this.mcpBridge.stop();
    }
  }

  private assertShutdownGeneration(expectedGen: number): void {
    if (this.shutdownGeneration !== expectedGen) {
      throw new Error("Antigravity ACP request aborted: shutdown");
    }
  }

  private resolveHost(cwd: string): AcpHost {
    if (this.externalHost) {
      this.activeHost = this.externalHost;
      return this.externalHost;
    }
    if (this.useSharedHost) {
      const shared = getSharedAcpHost({
        cwd,
        profile: getActiveAgyProfile(),
        binary: this.clientOptions.binary,
        dangerouslySkipPermissions:
          this.clientOptions.dangerouslySkipPermissions ?? this.autoApprove,
      });
      if (this.activeHost && this.activeHost !== shared) {
        this.detachListener();
        this.backend = undefined;
        this.sessionId = undefined;
        this.initialToolsSignature = undefined;
      }
      this.activeHost = shared;
      return shared;
    }
    if (!this.ownedHost) {
      this.ownedHost = new AcpHost({
        cwd,
        clientOptions: {
          ...this.clientOptions,
          cwd: this.clientOptions.cwd ?? cwd,
          dangerouslySkipPermissions:
            this.clientOptions.dangerouslySkipPermissions ?? this.autoApprove,
        },
        clientFactory: this.clientFactory,
      });
    }
    this.activeHost = this.ownedHost;
    return this.ownedHost;
  }

  private detachListener(): void {
    if (this.backend && this.listenerSessionId) {
      this.backend.listeners.delete(this.listenerSessionId);
    }
    this.listenerSessionId = undefined;
  }

  private attachListener(backend: AcpHostBackend, sessionId: string): void {
    this.detachListener();
    const listener: AcpHostListener = {
      busy: () => Boolean(this.activeTurn),
      onUpdate: (notification) => {
        this.handleNotification(notification);
      },
      onPermission: async (params) => {
        return this.handlePermissionRequest(params);
      },
      onClosed: () => {
        if (this.backend === backend) {
          this.cancelActiveTurn("Antigravity ACP process exited");
          this.parkedContinuation = undefined;
          this.backend = undefined;
          this.listenerSessionId = undefined;
          this.sessionId = undefined;
          this.initialToolsSignature = undefined;
          this.syncedUserTurns = 0;
          this.syncedFirstMessageKey = undefined;
          this.updateStatusBadge();
        }
      },
    };
    backend.listeners.set(sessionId, listener);
    this.listenerSessionId = sessionId;
  }

  private async handlePermissionRequest(
    params: AcpRequestPermissionParams,
  ): Promise<AcpRequestPermissionResult> {
    if (isInternalPiMcpToolCall(params.toolCall, this.mcpBridge.name)) {
      return pickAllowPermission(params);
    }
    const awaitsInteractiveUi = Boolean(this.ui.context?.hasUI && !this.autoApprove);
    if (awaitsInteractiveUi) {
      this.activeTurn?.pauseWatchdog?.();
    }
    let decision: AcpRequestPermissionResult;
    try {
      decision = await this.ui.requestPermission(params, {
        autoApprove: this.autoApprove,
        signal: this.activeTurnAbortSignal,
      });
    } finally {
      if (awaitsInteractiveUi) {
        this.activeTurn?.resumeWatchdog?.();
      }
    }
    if (!this.ui.context?.hasUI && !this.autoApprove && decision.outcome.outcome === "cancelled") {
      const nativeName =
        params.toolCall?.name || params.toolCall?.title || params.toolCall?.kind || "native_tool";
      this.activeTurn?.recordHeadlessDeniedNativeTool?.({
        name: nativeName,
        kind: params.toolCall?.kind,
        title: params.toolCall?.title,
      });
    }
    return decision;
  }

  private async ensureBackend(
    cwd: string,
    expectedGen: number,
    signal?: AbortSignal,
  ): Promise<AcpHostBackend> {
    this.assertShutdownGeneration(expectedGen);
    const host = this.resolveHost(cwd);
    if (this.backend && !this.backend.retired && this.backend.client.isAlive) {
      host.touch();
      return this.backend;
    }

    this.detachListener();
    this.sessionId = undefined;
    this.initialToolsSignature = undefined;
    this.syncedUserTurns = 0;
    this.syncedFirstMessageKey = undefined;

    let backend: AcpHostBackend;
    try {
      backend = await host.get(signal);
    } finally {
      if (this.shutdownGeneration !== expectedGen) {
        if (this.ownedHost) {
          await this.ownedHost.stop().catch(() => {});
        }
        this.assertShutdownGeneration(expectedGen);
      }
    }
    this.backend = backend;
    this.updateStatusBadge();
    return backend;
  }

  private handleNotification(notification: AcpSessionUpdateNotification): void {
    const update = notification.update;
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.ingestConfigOptions(update.configOptions as AcpConfigOption[]);
    } else if (
      update.sessionUpdate === "current_mode_update" &&
      typeof update.currentModeId === "string"
    ) {
      this.absorbServerMode(update.currentModeId);
      this.updateStatusBadge();
    } else if (
      update.sessionUpdate === "available_commands_update" &&
      Array.isArray(update.availableCommands)
    ) {
      this.availableCommands = update.availableCommands
        .filter((c): c is Record<string, unknown> => isRecord(c) && typeof c.name === "string")
        .map((c) => ({
          name: c.name as string,
          description: typeof c.description === "string" ? c.description : undefined,
        }));
    }

    for (const listener of this.externalUpdateListeners) {
      listener(notification);
    }
  }

  private ingestSessionMeta(
    models?: { availableModels?: AcpModelInfo[]; currentModelId?: string },
    configOptions?: AcpConfigOption[],
    meta?: Record<string, unknown>,
  ): void {
    if (models?.availableModels && models.availableModels.length > 0) {
      this.availableModels = models.availableModels;
    }
    if (models?.currentModelId && !this.currentModelId) {
      this.currentModelId = models.currentModelId;
    }
    if (configOptions) {
      this.ingestConfigOptions(configOptions);
    }
    const tier = extractTierName(meta);
    if (tier) this.tierName = tier;
  }

  private ingestConfigOptions(options: AcpConfigOption[]): void {
    this.configOptions = options;
    const modelOpt = options.find((o) => o.id === "model" || o.category === "model");
    if (modelOpt?.currentValue) this.currentModelId = modelOpt.currentValue;
    const thoughtOpt = options.find(
      (o) => o.id === "thought_level" || o.category === "thought_level",
    );
    if (thoughtOpt?.currentValue) this.currentThoughtLevel = thoughtOpt.currentValue;
    const modeOpt = options.find((o) => o.id === "mode" || o.category === "mode");
    if (modeOpt?.currentValue) this.absorbServerMode(modeOpt.currentValue);
  }

  private absorbServerMode(modeId: string): void {
    if (
      modeId === "default" ||
      modeId === "accept-edits" ||
      modeId === "auto" ||
      modeId === "plan"
    ) {
      this.mode = modeId;
    }
  }

  private async applyModeToSession(
    client: AcpClient,
    sessionId: string,
    mode: AcpMode,
    signal?: AbortSignal,
  ): Promise<void> {
    const modeOpt = this.configOptions.find((o) => o.id === "mode" || o.category === "mode");
    if (modeOpt && modeOpt.currentValue === mode) return;
    try {
      if (modeOpt) {
        const res = await client.setConfigOption(sessionId, modeOpt.id, mode, signal);
        if (res.configOptions?.length) this.ingestConfigOptions(res.configOptions);
      } else if (mode !== "default") {
        await client.setMode(sessionId, mode, signal);
      }
    } catch {
      // Best-effort; some servers/versions may not expose all modes.
    }
  }

  private updateStatusBadge(): void {
    if (!this.backend?.client.isAlive) {
      this.ui.setStatus(undefined);
      return;
    }
    const suffix = this.autoApprove
      ? ":auto-approve"
      : this.mode !== "default"
        ? `:${this.mode}`
        : "";
    this.ui.setStatus(`agy-acp${suffix}`);
  }
}
